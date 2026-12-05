import { randomBytes } from "node:crypto";
import * as oidc from "openid-client";
import { Router, type IRouter, type NextFunction, type Request, type Response } from "express";
import {
  clearSessionCookie,
  isMicrosoft,
  readSession,
  setSessionCookie,
  type SessionUser,
} from "./session.js";
import { isDbConfigured } from "../db.js";
import { sessionTtlMs, sessionTtlNow } from "./session-policy.js";
import { noteVisit, whileAway } from "../visits.js";
import { VIEW_AS_COOKIE, formatViewAs } from "./view-as.js";
import { allowList, isAllowed, matchesList, parseEmailList } from "./allow.js";
import { isSuperEmail } from "../dutch-miller/users.js";
import { canUseApp } from "./apps.js";
export { isAllowed } from "./allow.js";

/** Entry count, for the boot log — never the addresses themselves. */
export function allowListSize(): number {
  return allowList().length;
}

/**
 * Microsoft SSO via Entra ID (OpenID Connect + PKCE), matching how
 * ninja-live-status authenticates — same app registration variables, same
 * tenant-scoped issuer, same authorization-code-with-PKCE flow.
 */

const tenantId = () => (process.env.AZURE_TENANT_ID ?? "").trim();
const clientId = () => (process.env.AZURE_CLIENT_ID ?? "").trim();
const clientSecret = () => (process.env.AZURE_CLIENT_SECRET ?? "").trim();

/** Sign-in is available only once the Entra app registration is configured. */
export function isAuthConfigured(): boolean {
  return Boolean(tenantId() && clientId() && clientSecret());
}


/**
 * Who may change settings that affect everyone.
 *
 * `AUTH_ADMINS` takes the same forgiving format as `AUTH_ALLOWED`. Leaving it
 * unset makes every signed-in user an admin, which is the right default for a
 * tool whose sign-in is already restricted to a named finance group — a second
 * list that starts out empty would otherwise lock the first person out of the
 * settings they need in order to set the list.
 */
function adminList(): string[] {
  return parseEmailList(process.env.AUTH_ADMINS);
}

export function isAdmin(email: string): boolean {
  return matchesList(email, adminList());
}

/**
 * The same question, asked of a session rather than an address.
 *
 * Use this wherever a request is being judged. `AUTH_ADMINS` is a list of
 * addresses, and an address stopped being proof of anything the moment an
 * administrator could invite an outside one: somebody invited as an
 * address on that list would otherwise arrive holding Emburse admin.
 * Admin here means the Microsoft door, always.
 */
export function isAdminUser(user: SessionUser | undefined | null): boolean {
  return Boolean(user) && isMicrosoft(user!) && isAdmin(user!.email);
}

export function adminListSize(): number {
  return adminList().length;
}

/** 403 unless the caller may change shared settings. */
export function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  // The REAL person, not the one being viewed.
  //
  // `req.user` is the viewed person inside a view, so judging on it meant an
  // admin looking at the app as a non-admin lost every admin surface — which
  // is the opposite of what the view is for. "I need to be able to monitor
  // imports, automation, and errors on his end" cannot be done from a page
  // that answers 403 to the admin asking it.
  //
  // Not a hole, because the view-as middleware has already refused every
  // non-GET before this runs — bar `view-as` and `export-run`, which do this
  // same real-user check themselves. So this widens what an admin may SEE
  // through a view and nothing at all about what anybody may change.
  const real = req.viewingAs?.real ?? req.user;
  if (!isAuthConfigured() || isAdminUser(real)) {
    next();
    return;
  }
  res.status(403).json({ error: "Only an administrator can change this." });
}

let configPromise: Promise<oidc.Configuration> | null = null;

function getOidcConfig(): Promise<oidc.Configuration> {
  // Tenant-scoped issuer: only accounts in this Entra tenant can sign in.
  configPromise ??= oidc.discovery(
    new URL(`https://login.microsoftonline.com/${tenantId()}/v2.0`),
    clientId(),
    clientSecret(),
  );
  return configPromise;
}

function origin(req: Request): string {
  const proto = req.headers["x-forwarded-proto"] ?? "https";
  const host = req.headers["x-forwarded-host"] ?? req.headers["host"] ?? "localhost";
  return `${proto}://${host}`;
}

/** Only same-site paths — never an absolute or protocol-relative URL. */
function safeReturnTo(value: unknown): string {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//")
    ? value
    : "/";
}

const TRANSIENT_TTL_MS = 10 * 60 * 1000;

function setTransient(res: Response, name: string, value: string): void {
  res.cookie(name, value, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: TRANSIENT_TTL_MS,
  });
}

const TRANSIENT = ["code_verifier", "nonce", "state", "return_to"] as const;

function clearTransient(res: Response): void {
  for (const name of TRANSIENT) res.clearCookie(name, { path: "/" });
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: SessionUser;
    }
  }
}

/**
 * Revocation, for sessions minted at the link door.
 *
 * A signed cookie cannot be withdrawn — that is the trade for not keeping
 * sessions in a table — so each link session carries the counter its
 * account had when it was issued, and an account that has since been
 * disabled or revoked has a higher one. Checked here, cached for ten
 * seconds so it costs one query per person per ten seconds rather than one
 * per request.
 *
 * Not applied to Microsoft sessions: those are already bounded by Entra,
 * where disabling the account is the real control.
 */
const epochCache = new Map<string, { value: number; until: number }>();

async function currentEpoch(email: string): Promise<number> {
  const hit = epochCache.get(email);
  if (hit && hit.until > Date.now()) return hit.value;
  const { getDmUser } = await import("../dutch-miller/users.js");
  const row = await getDmUser(email).catch(() => null);
  // No row, or it was deleted: nothing can match, so every session ends.
  const value = row && row.status === "active" ? row.sessionEpoch : -1;
  epochCache.set(email, { value, until: Date.now() + 10_000 });
  return value;
}

/** Forget a cached counter, so a revocation bites immediately. */
export function forgetEpoch(email: string): void {
  epochCache.delete(email.trim().toLowerCase());
}

/** Populates `req.user` from the session cookie. Never rejects. */
export function authMiddleware(req: Request, res: Response, next: NextFunction): void {
  const user = readSession(req);
  if (!user) { next(); return; }

  if ((user.via ?? "microsoft") === "link") {
    void currentEpoch(user.email).then((epoch) => {
      if (epoch < 0 || epoch !== (user.epoch ?? 0)) {
        // Disabled, revoked, or removed since this cookie was issued.
        // Usually ordinary — somebody was switched off — but a cookie
        // being presented after that is also what a stolen one looks
        // like, so it goes on the sign-in log either way.
        void import("../dutch-miller/audit.js").then(({ audit, requestMeta }) => audit({
          action: "session.rejected",
          subject: user.email,
          detail: epoch < 0 ? "account is no longer active" : "session was revoked",
          ...requestMeta(req as never),
        })).catch(() => {});
        clearSessionCookie(res);
        next();
        return;
      }
      req.user = user;
      next();
    }).catch(() => next());
    return;
  }

  req.user = user;

  /*
   * AN IDLE TIMEOUT, NOT A SESSION LENGTH.
   *
   * The cookie is re-issued while somebody is working, so the
   * configured number means "log out after this long without
   * touching it" — which is what people mean by automatic
   * sign-out. Without this, an eight-hour session ended eight
   * hours after sign-in whether or not you were mid-sentence.
   *
   * Only in the last third of the window, so an active page is
   * not re-signing a cookie on every poll — and only for the
   * Microsoft door: a link session's life is the invitation's,
   * and sliding it would quietly extend an access somebody
   * granted once.
   */
  const ttl = sessionTtlNow();
  const left = user.exp - Date.now();
  if (left > 0 && left < ttl / 3) {
    const slid = { ...user, exp: Date.now() + ttl };
    setSessionCookie(res, slid, ttl);
    req.user = slid;
  }

  // "Still here", for the while-you-were-away count. Not awaited: it is a
  // note in the margin, throttled to once a minute per person, and no page
  // should wait on it or fail because of it.
  if (isDbConfigured() && user.email) void noteVisit(user.email);
  // Keeps the cached timeout warm for the branch above, which
  // cannot await. Not awaited for the same reason.
  void sessionTtlMs();
  next();
}

/**
 * Guards a route. When sign-in is not configured the guard is open — a fresh
 * import is explorable — but `routes.ts` refuses to serve real Emburse data in
 * that state, so open never means exposed.
 */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (!isAuthConfigured() || req.user) {
    next();
    return;
  }
  res.status(401).json({ error: "Not signed in", loginUrl: "/api/login" });
}

export const authRouter: IRouter = Router();

authRouter.get("/auth/user", (req: Request, res: Response) => {
  res.json({
    user: req.user ? { ...req.user, isAdmin: isAdminUser(req.user) } : null,
    authConfigured: isAuthConfigured(),
    /*
     * With sign-in off there is no identity, so the UI should not hide
     * admin affordances behind a check the server is not making either.
     *
     * Judged on the VIEWED person. A view exists to answer "what can
     * they see?", and an administrator's own controls appearing under
     * somebody else's name is the view lying about the one thing it is
     * for. Safe because every write is refused while viewing, so a
     * control shown can never become an action taken — and the way out
     * does not depend on this: Stop viewing is driven by `viewingAs`.
     */
    isAdmin: !isAuthConfigured() || isAdminUser(req.user),
    /*
     * The account owner, pinned in configuration.
     *
     * A narrower thing than isAdmin, for the few controls that are one
     * person's rather than any administrator's. Judged on the viewed
     * person for the same reason isAdmin is. Microsoft door only.
     */
    isOwner: Boolean(req.user && isMicrosoft(req.user) && isSuperEmail(req.user.email)),
    // Who is really here, when that is not who the page is showing. The UI
    // needs it for the banner, and for keeping the exit visible: the one
    // control that must not disappear is the one that gets you back.
    viewingAs: req.viewingAs
      ? { real: req.viewingAs.real.email, viewed: req.viewingAs.viewed }
      : null,
    // MAY THEY USE THIS APP. Judged on the real person, like isAdmin
    // above: a view changes whose data is on screen, never whether the
    // product itself is theirs.
    //
    // With sign-in off there is nobody to assign, so everything is on —
    // the same answer isAdmin gives, for the same reason.
    hasAccess: realHasAccess(req),
  });
});

/**
 * May this request's identity use MOJO Partners at all?
 *
 * The VIEWED person inside a view: somebody not assigned should be
 * seen as not assigned, and that is one of the most useful things a
 * view can show. The exit does not depend on it — Stop viewing is
 * driven by `viewingAs`, and the nothing-assigned screen carries it
 * too.
 */
function realHasAccess(req: Request): boolean {
  if (!isAuthConfigured()) return true;
  return Boolean(req.user) && canUseApp(req.user!.email, req.user!.via ?? "microsoft");
}

/**
 * Refuse a request from somebody not assigned to MOJO Partners.
 *
 * Once a second product's shell and this one shared a sign-in, so this
 * guarded one route group against the other's. The second product is
 * gone, but the shape is kept: the routes are on the same origin and a
 * signed-in account reaching for them is still worth refusing by rule
 * rather than by the page simply not linking here.
 */
export function requireApp() {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!isAuthConfigured()) { next(); return; }
    // The viewed person, so a view cannot read access they do not
    // hold. Writes are refused while viewing regardless.
    const real = req.user;
    if (real && canUseApp(real.email, real.via ?? "microsoft")) { next(); return; }
    // A signed-in account reaching for the app anyway. Ordinary when
    // it is a stale tab; a pattern when it is not, which is why it goes
    // on the record rather than only into a 403.
    void import("../dutch-miller/audit.js").then(({ audit, requestMeta }) => audit({
      action: "access.denied",
      app: "dutch-miller",
      subject: real?.email ?? "",
      actor: req.user?.email ?? "",
      actorReal: real?.email ?? "",
      detail: "app dutch-miller",
      ...requestMeta(req as never),
    })).catch(() => {});
    res.status(403).json({ error: "You do not have access to MOJO Partners." });
  };
}

/**
 * Write one event, without making the caller wait or care.
 *
 * A dynamic import because `auth` is below `dutch-miller` in the
 * dependency order and must stay there — the sign-in path cannot come
 * to depend on the second product's modules loading. Fire and forget:
 * an audit write that can fail a sign-in turns a logging problem into
 * an outage.
 */
function logEvent(
  req: Request,
  action: "signin.ok" | "session.ended" | "viewas.started" | "viewas.ended",
  e: { subject?: string; actor?: string; detail?: string; sid?: string },
): void {
  void import("../dutch-miller/audit.js").then(({ audit, requestMeta }) => audit({
    action,
    app: "dutch-miller",
    subject: e.subject,
    actor: e.actor ?? e.subject,
    actorReal: req.viewingAs?.real.email ?? req.user?.email ?? "",
    // The view-as session id, for the pair of events that bracket one
    // view. Empty for everything else.
    resource: e.sid ?? "",
    detail: e.detail,
    ...requestMeta(req as never),
  })).catch(() => {});
}

/**
 * Start or stop viewing as somebody.
 *
 * Judged on the REAL user, never the viewed one, or a view could hop from
 * person to person without an admin behind it. Sending no email stops.
 */
authRouter.post("/auth/view-as", (req: Request, res: Response) => {
  const real = req.viewingAs?.real ?? req.user;
  // A Dutch Miller account admin may view as well — same reason, and their
  // people's views differ page by page. Pinned by configuration, so no
  // database read. Microsoft door only, like every other authority here.
  const allowed = isAdminUser(real)
    || (real !== undefined && isMicrosoft(real) && isSuperEmail(real.email));
  if (isAuthConfigured() && !allowed) {
    res.status(403).json({ error: "Only an administrator can view as somebody else." });
    return;
  }
  const email = String((req.body as { email?: unknown })?.email ?? "").trim().toLowerCase();
  const stopping = !email || (real !== undefined
    && email === real.email.trim().toLowerCase());
  if (stopping) {
    if (req.viewingAs) {
      // The SAME session id the start carried, so the two pair up
      // without anybody having to guess which end belongs to which
      // start when one person is viewed twice in an afternoon.
      void logEvent(req, "viewas.ended", {
        subject: req.viewingAs.viewed,
        actor: real?.email,
        sid: req.viewingAs.sid,
        detail: `${real?.email ?? "somebody"} stopped viewing as ${req.viewingAs.viewed}`,
      });
    }
    res.clearCookie(VIEW_AS_COOKIE, { path: "/" });
    res.json({ viewingAs: null });
    return;
  }
  // Session-length, not remembered: coming back tomorrow as somebody else by
  // accident is a worse failure than having to press the button again.
  const sid = randomBytes(12).toString("hex");
  res.cookie(VIEW_AS_COOKIE, formatViewAs(email, sid), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
  });
  // Both identities, on one line. An action taken during a view belongs
  // to the viewed account AND to the administrator who chose to wear it,
  // and a trail recording only one cannot answer either question later.
  void logEvent(req, "viewas.started", {
    subject: email,
    actor: real?.email,
    sid,
    detail: `${real?.email ?? "an administrator"} started viewing as ${email}`,
  });
  res.json({ viewingAs: { real: real?.email ?? null, viewed: email } });
});

/**
 * What the automation did while they were away.
 *
 * Its own endpoint rather than part of `/auth/user` because it reads two
 * tables and `/auth/user` is fetched before anything else on the page; a
 * count nobody has looked at yet must not be what makes the app slow to
 * come up.
 */
authRouter.get("/auth/while-away", async (req: Request, res: Response) => {
  if (!req.user?.email || !isDbConfigured()) {
    res.json({ from: null, to: null, approved: 0, mine: 0 });
    return;
  }
  try {
    res.json(await whileAway(req.user.email));
  } catch {
    // Nothing here is worth an error on the page. A count that cannot be
    // read is a count not shown.
    res.json({ from: null, to: null, approved: 0, mine: 0 });
  }
});

authRouter.get("/login", async (req: Request, res: Response) => {
  if (!isAuthConfigured()) {
    res.status(503).json({
      error: "Microsoft sign-in is not configured.",
      missing: ["AZURE_TENANT_ID", "AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET"].filter(
        (k) => !(process.env[k] ?? "").trim(),
      ),
    });
    return;
  }

  try {
    const config = await getOidcConfig();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const codeVerifier = oidc.randomPKCECodeVerifier();
    const codeChallenge = await oidc.calculatePKCECodeChallenge(codeVerifier);

    const redirectTo = oidc.buildAuthorizationUrl(config, {
      redirect_uri: `${origin(req)}/api/callback`,
      scope: "openid email profile",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      response_type: "code",
      state,
      nonce,
    });

    setTransient(res, "code_verifier", codeVerifier);
    setTransient(res, "nonce", nonce);
    setTransient(res, "state", state);
    setTransient(res, "return_to", safeReturnTo(req.query.returnTo));

    res.redirect(redirectTo.href);
  } catch (err) {
    console.error("OIDC login error:", err);
    res.status(502).json({ error: "Could not reach Microsoft sign-in." });
  }
});

authRouter.get("/callback", async (req: Request, res: Response) => {
  const cookies = (req.cookies ?? {}) as Record<string, string | undefined>;
  const { code_verifier: codeVerifier, nonce, state: expectedState } = cookies;
  const returnTo = safeReturnTo(cookies.return_to);

  if (!codeVerifier || !expectedState) {
    res.redirect("/api/login");
    return;
  }

  try {
    const config = await getOidcConfig();
    const callbackUrl = `${origin(req)}/api/callback`;
    const currentUrl = new URL(
      `${callbackUrl}?${new URL(req.url, `http://${req.headers.host}`).searchParams}`,
    );

    const tokens = await oidc.authorizationCodeGrant(config, currentUrl, {
      pkceCodeVerifier: codeVerifier,
      expectedNonce: nonce,
      expectedState,
      idTokenExpected: true,
    });

    const claims = tokens.claims();
    if (!claims?.sub) {
      clearTransient(res);
      res.redirect("/api/login");
      return;
    }

    const email = String(claims.email ?? claims.preferred_username ?? "");
    clearTransient(res);

    /*
     * May they use ANYTHING here?
     *
     * Not `isAllowed` alone, which is the EMBURSE list and was the
     * only product when this gate was written. A second product
     * arrived with its own list, and somebody on that one and not on
     * AUTH_ALLOWED — Paul, assigned to Dutch Miller — was refused at
     * the front door of the app he had been given, told to ask an
     * administrator about a list that was never going to mention him.
     *
     * The door is the deployment's, so the question it asks has to be
     * the deployment's: do they hold any app at all. Each product's
     * own guard still decides the rest, and `requireApp` refuses the
     * one they do not hold exactly as before — this widens the front
     * door to people who already had a room behind it.
     */
    const holds = canUseApp(email, "microsoft");
    if (!holds) {
      // Authenticated in the tenant, assigned to nothing. Worth
      // recording: it is a real account somebody signed into,
      // reaching for an app they have not been given.
      void import("../dutch-miller/audit.js").then(({ audit, requestMeta }) => audit({
        action: "signin.denied",
        // The whole deployment refused them, not one product, so this
        // belongs in both logs.
        app: "",
        subject: email,
        detail: "signed in to the tenant but assigned to no app",
        ...requestMeta(req as never),
      })).catch(() => {});
      res.status(403).type("html").send(deniedPage(email));
      return;
    }

    const user: SessionUser = {
      id: String(claims.oid ?? claims.sub),
      email,
      name: String(claims.name ?? email),
      exp: Date.now() + await sessionTtlMs(),
      // Which door. Everything that asks "is this one of ours" reads it;
      // an address alone stopped being an answer once outside people
      // could be invited by email.
      via: "microsoft",
    };

    setSessionCookie(res, user);
    // A SUCCESSFUL sign-in, recorded like a refused one. Keeping only
    // the failures made the log unreadable in the one case it is for:
    // an investigator asking whether an attempt eventually worked had
    // nothing to read. It is kept out of the triage feed, not out of
    // the record.
    void logEvent(req, "signin.ok", { subject: email, detail: "Microsoft SSO" });
    res.redirect(returnTo);
  } catch (err) {
    console.error("OIDC callback error:", err);
    clearTransient(res);
    res.status(401).type("html").send(errorPage());
  }
});

authRouter.get("/logout", (req: Request, res: Response) => {
  if (req.user?.email) {
    void logEvent(req, "session.ended", {
      subject: req.user.email,
      detail: `signed out of the ${req.user.via ?? "microsoft"} session`,
    });
  }
  clearSessionCookie(res);
  // Local sign-out only — deliberately not a tenant-wide Entra sign-out, which
  // would also sign the user out of Outlook, Teams and every other M365 app.
  res.redirect("/");
});

const shell = (title: string, body: string): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · MOJO Partners</title>
<style>
  body{font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
       display:grid;place-items:center;min-height:100vh;margin:0;background:#fafafa;color:#18181b}
  .card{max-width:26rem;padding:2rem;border:1px solid #e4e4e7;border-radius:.75rem;background:#fff;text-align:center}
  h1{font-size:1.1rem;margin:0 0 .5rem}
  p{color:#52525b;font-size:.9rem;line-height:1.5;margin:0 0 1.25rem}
  a{display:inline-block;background:#18181b;color:#fff;text-decoration:none;
    padding:.55rem 1.1rem;border-radius:.5rem;font-size:.875rem;font-weight:600}
</style></head><body><div class="card">${body}</div></body></html>`;

/** Signed in, not assigned to MOJO Partners. */
const deniedPage = (email: string): string =>
  shell(
    "Access denied",
    `<h1>Access denied</h1>
     <p>${escapeHtml(email)} signed in, but is not assigned to MOJO Partners yet.</p>
     <p>Ask an administrator to add you to <code>DUTCH_MILLER_ALLOWED</code>.</p>
     <a href="/api/logout">Sign out</a>`,
  );

const errorPage = (): string =>
  shell(
    "Sign-in failed",
    `<h1>Sign-in failed</h1><p>The Microsoft sign-in could not be completed. This is usually a
     stale link or an expired attempt — starting again normally fixes it.</p>
     <a href="/api/login">Try again</a>`,
  );

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}
