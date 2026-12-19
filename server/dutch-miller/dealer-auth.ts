import { createHmac, timingSafeEqual } from "node:crypto";
import { accountsFor } from "./accounts.js";
import { Router, type IRouter, type Request, type Response } from "express";
import { env } from "../env.js";
import { publicOrigin } from "../origin.js";
import { SESSION_TTL_MS, setSessionCookie, type SessionUser } from "../auth/session.js";
import { sessionTtlMs } from "../auth/session-policy.js";
import { forgetEpoch } from "../auth/index.js";
import { button, isMailConfigured, layout, sendMail } from "../mail.js";
import { LOCKOUT, audit, lockState, minutesLeft, requestMeta } from "./audit.js";
import {
  CODE_TTL_MINUTES, codeSentRecently, issueCode, issueToken, peekToken, redeemToken,
  verifyCode,
} from "./invites.js";
import { dummyHash, hashPassword, passwordProblem, verifyPassword } from "./password.js";
import { getAccountState } from "./settings.js";
import {
  activateDmUser, getDmUser, getPasswordHash, isSuperEmail, markInvited, setPassword,
} from "./users.js";

/**
 * The second door: dealer staff, signing in with a six-digit emailed code.
 *
 *   SIGN-IN IS A PASSWORD AND AN EMAILED CODE, EVERY TIME (owner,
 *   2026-12-19; code-only on 2026-12-18 was one factor and he asked for
 *   two). Password first; only a right one sends the 6-digit code
 *   (15 minutes, five guesses), and only the code signs anybody in. There
 *   is no trusted-browser skip. The one-time LINK survives only for
 *   first-time setup, where the person also chooses a password.
 *   "Forgot password" mails a reset code to the invited address.
 *
 * Mounted OUTSIDE the app guards, because nobody using it is signed in
 * yet. That makes it the most exposed surface in the product, so the rules
 * here are deliberately blunt:
 *
 *   THERE IS NO SELF-SIGNUP. An address only exists here because an
 *   administrator invited it. `/login` and `/forgot` take any address and
 *   send nothing to one they do not know.
 *
 *   EVERY ANSWER IS THE SAME. Known, unknown, invited, disabled — the reply
 *   is always "if that address has access, check your email". Anything
 *   else turns this endpoint into a way to find out who has an account.
 *
 *   FAILURES ARE COUNTED AND THEN REFUSED. See `audit.ts`: the lockout is
 *   derived from the trail, per address, over a rolling window.
 */

export const dealerAuthRouter: IRouter = Router();

/** A half-finished sign-in: asked for a code, still owes it. */
const PENDING_COOKIE = "dm_pending";
const PENDING_TTL_MS = 20 * 60 * 1000;

/**
 * Where a request came from, for the security log.
 *
 * Everything here goes through one helper so a route added later
 * cannot quietly record less than the others.
 */
/*
 * Every event from this file is Dutch Miller's.
 *
 * The emailed-link door exists only for this product — a dealer
 * account can never hold the other one — so a refused link is a
 * Dutch Miller matter and nothing else's.
 */
const from = (req: Request) => ({ app: "dutch-miller", ...requestMeta(req as never) });

const origin = (req: Request): string => publicOrigin(req);

const secure = () => process.env.NODE_ENV === "production";

/* ------------------------------------------------------------------ *
 * The half-finished sign-in
 * ------------------------------------------------------------------ */

type Pending = {
  email: string;
  kind: "invite" | "login" | "reset";
  /**
   * The link itself, still unspent, until the person confirms.
   *
   * Safe to park here: the cookie is httpOnly and signed, so it never
   * reaches page scripts and cannot be forged. It is dropped the moment
   * the token is spent.
   */
  token?: string;
  exp: number;
};

const sign = (payload: string): string =>
  createHmac("sha256", env.sessionSecret || "mojo-expense").update(payload).digest("base64url");

function setPending(res: Response, p: Pending): void {
  const payload = Buffer.from(JSON.stringify(p)).toString("base64url");
  res.cookie(PENDING_COOKIE, `${payload}.${sign(payload)}`, {
    httpOnly: true, secure: secure(), sameSite: "lax", path: "/", maxAge: PENDING_TTL_MS,
  });
}

function readPending(req: Request): Pending | null {
  const raw = (req.cookies as Record<string, unknown> | undefined)?.[PENDING_COOKIE];
  if (typeof raw !== "string" || !raw.includes(".")) return null;
  const i = raw.lastIndexOf(".");
  const payload = raw.slice(0, i);
  const mac = Buffer.from(raw.slice(i + 1));
  const want = Buffer.from(sign(payload));
  if (mac.length !== want.length || !timingSafeEqual(mac, want)) return null;
  try {
    const p = JSON.parse(Buffer.from(payload, "base64url").toString()) as Pending;
    return p.exp > Date.now() ? p : null;
  } catch { return null; }
}

const clearPending = (res: Response) => res.clearCookie(PENDING_COOKIE, { path: "/" });

/* ------------------------------------------------------------------ *
 * Minting a session
 * ------------------------------------------------------------------ */

/**
 * Sign somebody in through the link door.
 *
 * `via: "link"` is the load-bearing part. Everything that asks "is this
 * MOJO staff" reads it, so an invited account can never be mistaken for
 * one of ours however its address is spelled. The epoch is copied from the
 * row, so revoking later invalidates this cookie without waiting for it to
 * expire.
 */
async function signIn(res: Response, email: string): Promise<SessionUser | null> {
  /*
   * The partner account, before the person.
   *
   * Switched off means no new dealer session at all — refusing at the
   * door rather than issuing a cookie that every later request turns
   * down. Across accounts now: somebody is refused only when there is
   * nothing open for them to sign in TO. One partner being paused must
   * not lock out a dealer who also works for another, and the
   * per-request guard still shuts the paused one.
   */
  const row = await getDmUser(email);
  if (!row || row.status !== "active") return null;
  const mine = await accountsFor({
    email, isAccountAdmin: false, allAccounts: row.allAccounts,
  });
  const open = await Promise.all(
    mine.filter((a) => a.status === "active")
      .map(async (a) => (await getAccountState(a.id)).active));
  if (!open.some(Boolean)) return null;
  const name = [row.firstName, row.lastName].filter(Boolean).join(" ") || row.email;
  const user: SessionUser = {
    id: row.email,
    email: row.email,
    name,
    /*
     * THE SETTING CAN ONLY SHORTEN THIS, never lengthen it.
     *
     * A link session belongs to somebody an admin invited from
     * outside, and the configured sign-out goes up to thirty
     * days — which is a reasonable thing to want for staff on
     * their own machines and not a decision anybody made about
     * dealer access. So shortening reaches everyone, and the
     * eight-hour default stays the ceiling here. The middleware
     * does not slide these either.
     */
    exp: Date.now() + Math.min(await sessionTtlMs(), SESSION_TTL_MS),
    via: "link",
    epoch: row.sessionEpoch,
  };
  setSessionCookie(res, user);
  clearPending(res);
  return user;
}

/* ------------------------------------------------------------------ *
 * Mail
 * ------------------------------------------------------------------ */

async function sendInvite(req: Request, email: string, token: string): Promise<void> {
  const url = `${origin(req)}/api/dm-auth/redeem?token=${encodeURIComponent(token)}`;
  await sendMail(email, "Your Dutch Miller access", layout(
    "You have been given access",
    `<p style="margin:0 0 18px;font-size:15px;line-height:1.55">
       A MOJO administrator has set up an account for this address on the Dutch Miller
       portal. Use the button below to finish setting it up. It takes a minute, and you
       will choose a password. After that you sign in with that password and a code
       we email you each time.</p>
     ${button(url, "Set up my account")}
     <p style="margin:0;font-size:13px;color:#71717a">This link works once, and expires in 3 days. Ask your MOJO contact for another if it runs out.</p>`,
    "If you were not expecting this, ignore it — nothing happens until the link is used.",
  ));
}

async function sendSignInCode(email: string, code: string): Promise<void> {
  await sendMail(email, "Your Dutch Miller sign-in code", layout(
    "Your sign-in code",
    `<p style="margin:0 0 10px;font-size:15px">Enter this code to finish signing in to Dutch Miller:</p>
     <p style="margin:0 0 18px;font-size:30px;font-weight:700;letter-spacing:.18em">${code}</p>
     <p style="margin:0;font-size:13px;color:#71717a">
       It works once and expires in ${CODE_TTL_MINUTES} minutes.</p>`,
    "If you did not try to sign in, ignore this. Nobody can sign in without this email.",
  ));
}

async function sendResetCode(email: string, code: string): Promise<void> {
  await sendMail(email, "Reset your Dutch Miller password", layout(
    "Reset your password",
    `<p style="margin:0 0 10px;font-size:15px">Enter this code to choose a new password:</p>
     <p style="margin:0 0 18px;font-size:30px;font-weight:700;letter-spacing:.18em">${code}</p>
     <p style="margin:0;font-size:13px;color:#71717a">
       It works once and expires in ${CODE_TTL_MINUTES} minutes.</p>`,
    "If you did not ask for this, ignore it. Your password has not changed.",
  ));
}

/* ------------------------------------------------------------------ *
 * Routes
 * ------------------------------------------------------------------ */

/** Whether the dealer door is open at all — the sign-in page asks. */
dealerAuthRouter.get("/config", (_req: Request, res: Response) => {
  res.json({ enabled: isMailConfigured() });
});

/** Seconds before another code may be mailed to the same address. */
const RESEND_COOLDOWN_SECONDS = 30;

/** An address that may sign in here: invited, set up, not disabled, not staff. */
async function dealerAccount(email: string) {
  const row = await getDmUser(email);
  if (!row || row.authMethod !== "link" || isSuperEmail(email)) return null;
  return row;
}

/**
 * Mail the sign-in code. ONLY called once the password has been accepted
 * (or for a resend of a sign-in that already passed it), so a code never
 * goes to somebody who has not proved the first factor. Skips silently
 * inside the cooldown: a resend button is otherwise a way to mail somebody's
 * inbox in a loop.
 */
async function sendLoginCode(req: Request, email: string): Promise<void> {
  if (await codeSentRecently(email, RESEND_COOLDOWN_SECONDS, "login")) return;
  await sendSignInCode(email, await issueCode(email, "login"));
  await audit({ action: "code.sent", subject: email, ...from(req), detail: "sign-in" });
}

/**
 * Step one: the password.
 *
 * ONE failure message for every way this can go wrong, because separating
 * them is how somebody learns which addresses have accounts: an address
 * nobody invited, one that never chose a password, a disabled one, and a
 * wrong password all read the same and all cost the same time (an
 * address with nothing to compare against is compared against a throwaway
 * hash). Only a right password sends the code and parks the sign-in in
 * the pending cookie, so `/verify` cannot be reached any other way.
 */
dealerAuthRouter.post("/login", async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { email?: unknown; password?: unknown };
  const email = String(body.email ?? "").trim().toLowerCase();
  const password = String(body.password ?? "");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || password === "") {
    res.status(400).json({ error: "Enter your email and password." });
    return;
  }
  const lock = await lockState(email);
  if (lock.locked) {
    await audit({ action: "locked.out", subject: email, ...from(req), detail: "password" });
    res.status(429).json({ error: `Too many attempts. Try again in ${minutesLeft(lock.until)} minutes.` });
    return;
  }

  const row = await dealerAccount(email);
  const stored = row && row.status === "active" ? await getPasswordHash(email) : null;
  const ok = await verifyPassword(password.slice(0, 1024), stored ?? await dummyHash());
  if (!row || !stored || !ok) {
    const why = !row ? "unknown" : row.status !== "active" ? row.status
      : !stored ? "no password" : "wrong password";
    await audit({ action: !row ? "login.unknown" : "login.rejected", subject: email, ...from(req), detail: why });
    res.status(401).json({
      error: "That email or password is not right. If you have not chosen a password yet, use Forgot password.",
    });
    return;
  }

  try {
    await sendLoginCode(req, email);
  } catch (err) {
    console.error("dealer login mail failed:", err);
    res.status(500).json({ error: "We could not send the email. Tell your MOJO contact." });
    return;
  }
  setPending(res, { email, kind: "login", exp: Date.now() + CODE_TTL_MINUTES * 60_000 });
  res.json({ sent: true });
});

/**
 * Forgot password, and also how an account that predates passwords gets one.
 *
 * Answers `{sent:true}` and parks a pending reset for EVERY well-formed
 * address, so the next screen is the same for everybody. An active invited
 * account gets a reset code; one still waiting on its invite gets the invite
 * again; anybody else gets nothing.
 */
dealerAuthRouter.post("/forgot", async (req: Request, res: Response) => {
  const email = String((req.body as { email?: unknown })?.email ?? "").trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    res.status(400).json({ error: "Enter your email address." });
    return;
  }
  const lock = await lockState(email);
  if (lock.locked) {
    await audit({ action: "locked.out", subject: email, ...from(req), detail: "reset request" });
    res.status(429).json({ error: `Too many attempts. Try again in ${minutesLeft(lock.until)} minutes.` });
    return;
  }
  await audit({ action: "login.requested", subject: email, ...from(req) });

  try {
    const row = await dealerAccount(email);
    if (!row) {
      await audit({ action: "login.unknown", subject: email, ...from(req), detail: "reset" });
    } else if (row.status === "invited") {
      const t = await issueToken({ email, kind: "invite", ...from(req), bindBrowser: false });
      await sendInvite(req, email, t.token);
      await audit({ action: "invite.resent", subject: email, ...from(req) });
    } else if (row.status === "active") {
      if (!(await codeSentRecently(email, RESEND_COOLDOWN_SECONDS, "reset"))) {
        await sendResetCode(email, await issueCode(email, "reset"));
        await audit({ action: "code.sent", subject: email, ...from(req), detail: "reset" });
      }
    }
  } catch (err) {
    console.error("dealer reset mail failed:", err);
    res.status(500).json({ error: "We could not send the email. Tell your MOJO contact." });
    return;
  }
  setPending(res, { email, kind: "reset", exp: Date.now() + CODE_TTL_MINUTES * 60_000 });
  res.json({ sent: true });
});

/**
 * Finish a reset: the emailed code and the new password.
 *
 * The password is judged BEFORE the code is spent, so a too-short one costs
 * nobody a guess. Setting it signs out every session this person already
 * has, and signs nobody in: the next step is the ordinary two-step sign-in.
 */
dealerAuthRouter.post("/reset", async (req: Request, res: Response) => {
  const p = readPending(req);
  if (!p || p.kind !== "reset") {
    res.status(400).json({ error: "That has expired. Start again from Forgot password." });
    return;
  }
  const body = (req.body ?? {}) as { code?: unknown; password?: unknown };
  const problem = passwordProblem(String(body.password ?? ""), p.email);
  if (problem) { res.status(400).json({ error: problem, field: "password" }); return; }

  const lock = await lockState(p.email);
  if (lock.locked) {
    res.status(429).json({ error: `Too many attempts. Try again in ${minutesLeft(lock.until)} minutes.` });
    return;
  }
  const check = await verifyCode(p.email, String(body.code ?? ""), "reset");
  if (!check.ok) {
    await audit({ action: "code.failed", subject: p.email, ...from(req), detail: `reset ${check.reason}` });
    res.status(400).json({ error: codeMessage(check.reason, check.attemptsLeft), field: "code" });
    return;
  }
  const row = await dealerAccount(p.email);
  if (!row || row.status !== "active") {
    res.status(403).json({ error: "That account is not active." });
    return;
  }
  await setPassword(p.email, await hashPassword(String(body.password)), p.email);
  forgetEpoch(p.email);
  clearPending(res);
  await audit({ action: "password.reset", subject: p.email, ...from(req) });
  res.json({ ok: true });
});

/**
 * Open a link — WITHOUT spending it.
 *
 * Mail providers scan incoming messages by fetching the URLs inside
 * them. A GET that redeemed the token therefore burned the invite on
 * delivery and emailed a confirmation code to somebody who had not done
 * anything yet; both were reported from the real world within a day of
 * shipping. Nothing here changes a row or sends an email.
 *
 * The link is parked in the signed, httpOnly pending cookie and spent by
 * `POST /continue` below, which a scanner does not issue.
 */
dealerAuthRouter.get("/redeem", async (req: Request, res: Response) => {
  const token = String(req.query.token ?? "");
  const out = await peekToken(token);

  if (!out.ok) {
    await audit({ action: "login.rejected", ...from(req), detail: `link ${out.reason}` });
    res.redirect(`/#/signin?link=${out.reason}`);
    return;
  }
  // Sign-in LINKS are retired: a login is a code now. One emailed before
  // the change opens nothing, and says to ask for a code instead.
  if (out.kind !== "invite") {
    await audit({ action: "login.rejected", subject: out.email, ...from(req), detail: "link retired" });
    res.redirect("/#/signin?link=expired");
    return;
  }
  setPending(res, {
    email: out.email, kind: out.kind, token, exp: Date.now() + PENDING_TTL_MS,
  });
  res.redirect("/#/welcome");
});

/**
 * Spend it, now that a person has asked.
 *
 * The claim is still a single conditional UPDATE, so two clicks or a
 * double submission cannot both succeed — all that moved is WHEN it
 * happens, from the fetch to the press.
 */
dealerAuthRouter.post("/continue", async (req: Request, res: Response) => {
  const p = readPending(req);
  if (!p?.token || p.kind !== "invite") {
    res.status(400).json({ error: "That link has expired. Ask for a new one.", reason: "expired" });
    return;
  }
  const out = await redeemToken(p.token, undefined);
  if (!out.ok) {
    clearPending(res);
    await audit({ action: "login.rejected", subject: p.email, ...from(req), detail: `link ${out.reason}` });
    res.status(400).json({ error: linkMessage(out.reason), reason: out.reason });
    return;
  }

  // Spent. Keep the pending cookie for the step that follows, without the
  // token in it.
  setPending(res, { email: out.email, kind: out.kind, exp: Date.now() + PENDING_TTL_MS });

  await audit({ action: "invite.redeemed", subject: out.email, ...from(req) });
  res.json({ kind: "invite", email: out.email });
});

function linkMessage(reason: string): string {
  if (reason === "used") return "That link has already been used. Ask for a new one.";
  if (reason === "expired") return "That link has expired. Ask for a new one.";
  return "That link is not valid. Ask for a new one.";
}

/** What the half-finished sign-in is waiting for. Drives the two screens. */
dealerAuthRouter.get("/pending", (req: Request, res: Response) => {
  const p = readPending(req);
  res.json(p ? { email: p.email, kind: p.kind } : { email: null, kind: null });
});

/** Finish a cross-device sign-in with the code from the email. */
dealerAuthRouter.post("/verify", async (req: Request, res: Response) => {
  const p = readPending(req);
  if (!p || p.kind !== "login") {
    res.status(400).json({ error: "That sign-in has expired. Start again." });
    return;
  }
  const lock = await lockState(p.email);
  if (lock.locked) {
    res.status(429).json({ error: `Too many attempts. Try again in ${minutesLeft(lock.until)} minutes.` });
    return;
  }
  const check = await verifyCode(p.email, String((req.body as { code?: unknown })?.code ?? ""));
  if (!check.ok) {
    await audit({ action: "code.failed", subject: p.email, ...from(req), detail: check.reason });
    res.status(400).json({ error: codeMessage(check.reason, check.attemptsLeft) });
    return;
  }
  const user = await signIn(res, p.email);
  if (!user) {
    res.status(403).json({ error: "That account is not active." });
    return;
  }
  await audit({ action: "code.verified", subject: p.email, ...from(req) });
  await audit({ action: "login.ok", subject: p.email, ...from(req), detail: "password and emailed code" });
  res.json({ ok: true });
});

/** The details somebody enters about themselves, checked the same way twice. */
function detailErrors(body: Record<string, unknown>): Record<string, string> {
  const t = (k: string) => String(body[k] ?? "").trim();
  const errors: Record<string, string> = {};
  if (t("firstName") === "") errors.firstName = "First name is required.";
  if (t("lastName") === "") errors.lastName = "Last name is required.";
  if (t("business") === "") errors.business = "Business affiliation is required.";
  // Ten digits somewhere in there — formatting is the person's business.
  if ((t("phone").match(/\d/g) ?? []).length < 10) {
    errors.phone = "Enter a contact number with at least 10 digits.";
  }
  return errors;
}

/**
 * Finish setting up an invited account.
 *
 * NO CONFIRMATION CODE. Opening a one-time link that was emailed to this
 * address already proves whoever is here can read that inbox, and a code
 * sent to the same inbox proves exactly the same thing a second time. It
 * was in an earlier version of this flow and it was theatre — two
 * secrets, one mailbox, one real check.
 *
 * What covers the gap a code would have covered is the link itself being
 * single use and short lived: see `INVITE_TTL_MINUTES`. A code still
 * earns its place on SIGN-IN, where it answers a different question —
 * whether the link was opened on the machine that asked for it.
 *
 * Role and page access are not in the payload and are not read from it.
 * An onboarding form that could grant its own permissions would make the
 * invite email the entire security boundary.
 */
dealerAuthRouter.post("/onboard", async (req: Request, res: Response) => {
  const p = readPending(req);
  if (!p || p.kind !== "invite") {
    res.status(400).json({ error: "That invite has expired. Ask your MOJO contact for a new one." });
    return;
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const t = (k: string) => String(body[k] ?? "").trim();

  const errors = detailErrors(body);
  const pw = String(body.password ?? "");
  const pwProblem = passwordProblem(pw, p.email);
  if (pwProblem) errors.password = pwProblem;
  else if (pw !== String(body.confirm ?? "")) errors.confirm = "The two passwords do not match.";
  if (Object.keys(errors).length > 0) { res.status(400).json({ errors }); return; }

  const row = await activateDmUser({
    email: p.email,
    firstName: t("firstName"),
    lastName: t("lastName"),
    business: t("business"),
    phone: t("phone"),
  });
  if (!row) {
    res.status(409).json({ error: "This account has already been set up. Ask your MOJO contact." });
    return;
  }
  await setPassword(p.email, await hashPassword(pw), p.email);
  await audit({ action: "account.activated", subject: p.email, ...from(req), detail: t("business") });
  await audit({ action: "password.set", subject: p.email, ...from(req) });
  // The invite link proved the inbox moments ago, so setting up signs in
  // without a code. Every sign-in after this one takes password AND code.
  await signIn(res, p.email);
  res.json({ ok: true });
});

/** Ask for a fresh code on the sign-in step that needs one. */
dealerAuthRouter.post("/resend-code", async (req: Request, res: Response) => {
  const p = readPending(req);
  if (!p || p.kind !== "login") {
    res.status(400).json({ error: "That has expired. Start again." });
    return;
  }
  const lock = await lockState(p.email);
  if (lock.locked) {
    res.status(429).json({ error: `Too many attempts. Try again in ${minutesLeft(lock.until)} minutes.` });
    return;
  }
  try {
    await sendLoginCode(req, p.email);
  } catch {
    res.status(500).json({ error: "We could not send the email. Tell your MOJO contact." });
    return;
  }
  res.json({ ok: true });
});

/**
 * ONE message for every way a code can fail.
 *
 * Wrong, expired, spent, burned by too many guesses and never issued all
 * read the same, because they are not the same to the server: an address
 * nobody invited has no code at all, and a message that says "no code is
 * waiting" for it and "that is not right, 3 tries left" for a real one is
 * a way to find out who has an account. The reason still goes to the
 * audit trail, where it belongs.
 */
export function codeMessage(_reason: string, _left: number): string {
  return "That code is not right or has expired. Ask for a new one.";
}

/** Everything an admin needs to send an invite, used by the Users page. */
export async function inviteUser(req: Request, email: string, by: string): Promise<void> {
  const t = await issueToken({ email, kind: "invite", by, ...from(req), bindBrowser: false });
  await sendInvite(req, email, t.token);
  await markInvited(email, by);
  await audit({ action: "invite.sent", subject: email, actor: by, ...from(req) });
}

export { LOCKOUT };
