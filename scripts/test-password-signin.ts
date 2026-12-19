/**
 * The dealer door is a PASSWORD and an emailed 6-digit code, every time. Over HTTP.
 *
 *   pnpm exec tsx scripts/test-password-signin.ts
 *
 * Needs DATABASE_URL. The failures worth guarding are the QUIET ones, where
 * the page keeps working and the door is wrong:
 *
 *   A password alone signing somebody in (the second factor skipped).
 *
 *   A code mailed to somebody who has not got the password right.
 *
 *   A wrong password that says why: unknown address, no password yet,
 *   disabled and wrong password must read, and cost, the same.
 *
 *   A reset code finishing a sign-in, or a sign-in code resetting a password.
 *
 *   A weak password spending the reset code, or a reset leaving old sessions
 *   alive, or a password or code landing in the audit trail.
 *
 * Mail is captured at the Graph boundary (fetch), so the real sendMail, the
 * real templates and the real codes all run.
 */
import express from "express";
import cookieParser from "cookie-parser";
import type { AddressInfo } from "node:net";

process.env.SESSION_SECRET ||= "test-secret-at-least-32-characters-long";
process.env.AZURE_TENANT_ID = "t";
process.env.AZURE_CLIENT_ID = "c";
process.env.AZURE_CLIENT_SECRET = "s";
process.env.MAIL_FROM = "noreply@example.invalid";
process.env.DM_SUPER_ADMINS = "owner@mojocarwash.com";

type Sent = { to: string; subject: string; html: string };
const outbox: Sent[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  if (url.includes("login.microsoftonline.com")) {
    return new Response(JSON.stringify({ access_token: "x", expires_in: 3600 }), { status: 200 });
  }
  if (url.includes("/sendMail")) {
    const m = JSON.parse(String(init?.body)).message;
    outbox.push({ to: m.toRecipients[0].emailAddress.address, subject: m.subject, html: m.body.content });
    return new Response(null, { status: 202 });
  }
  return realFetch(input as never, init);
}) as typeof fetch;

const { dealerAuthRouter } = await import("../server/dutch-miller/dealer-auth.js");
const { authMiddleware } = await import("../server/auth/index.js");
const { db } = await import("../server/db.js");
const { ensureUsersSchema, getPasswordHash, clearPassword, setPassword } =
  await import("../server/dutch-miller/users.js");
const { setAssignedAccounts } = await import("../server/dutch-miller/accounts.js");
const { issueToken, issueCode } = await import("../server/dutch-miller/invites.js");
const { hashPassword, verifyPassword, passwordProblem } = await import("../server/dutch-miller/password.js");
const { LOCKOUT } = await import("../server/dutch-miller/audit.js");

let failures = 0;
const check = (what: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail ? ` — ${detail}` : ""}`);
};

const PW = "correct horse battery staple";
const ACTIVE = "pw-active@example.invalid";
const NOPW = "pw-none@example.invalid";
const INVITED = "pw-invited@example.invalid";
const OFF = "pw-off@example.invalid";
const STAFF = "pw-staff@example.invalid";
const NOBODY = "pw-nobody@example.invalid";
const LOCKME = "pw-lock@example.invalid";
const NEWBIE = "pw-newbie@example.invalid";
const MINE = [ACTIVE, NOPW, INVITED, OFF, STAFF, NOBODY, LOCKME, NEWBIE];

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use(authMiddleware);
app.use("/api/dm-auth", dealerAuthRouter);
const server = app.listen(0);
await new Promise<void>((d) => server.once("listening", () => d()));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

/** A tiny cookie jar, so each "browser" keeps its own. */
const jar = () => {
  const c = new Map<string, string>();
  return {
    async call(path: string, body?: unknown, method = "POST") {
      const res = await realFetch(`${base}/api/dm-auth${path}`, {
        method, redirect: "manual",
        headers: { "content-type": "application/json", cookie: [...c].map(([k, v]) => `${k}=${v}`).join("; ") },
        body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
      });
      for (const raw of res.headers.getSetCookie()) {
        const [pair] = raw.split(";");
        const i = pair!.indexOf("=");
        const k = pair!.slice(0, i), v = pair!.slice(i + 1);
        if (v === "" || /expires=thu, 01 jan 1970/i.test(raw)) c.delete(k); else c.set(k, v);
      }
      let json: Record<string, unknown> = {};
      try { json = (await res.json()) as Record<string, unknown>; } catch { /* redirect */ }
      return { status: res.status, json, location: res.headers.get("location") ?? "" };
    },
    has: (k: string) => c.has(k),
    set: (k: string, v: string) => { c.set(k, v); },
  };
};
const codeFor = (to: string, subject: RegExp): string | null => {
  const m = [...outbox].reverse().find((x) => x.to === to && subject.test(x.subject));
  return m?.html.match(/>(\d{6})</)?.[1] ?? null;
};
const SIGNIN = /sign-in code/i, RESET = /reset your/i;
const mailTo = (who: string) => outbox.filter((o) => o.to === who).length;
const clearAudit = () => db().query("DELETE FROM dm_audit WHERE subject = ANY($1::text[])", [MINE]);

try {
  await ensureUsersSchema();
  await db().query("DELETE FROM dm_users WHERE email = ANY($1::text[])", [MINE]);
  for (const [email, status, method] of [
    [ACTIVE, "active", "link"], [NOPW, "active", "link"], [INVITED, "invited", "link"],
    [OFF, "disabled", "link"], [STAFF, "active", "microsoft"], [LOCKME, "active", "link"],
  ] as const) {
    await db().query(`INSERT INTO dm_users (email, status, auth_method) VALUES ($1, $2, $3)`, [email, status, method]);
  }
  const hash = await hashPassword(PW);
  for (const who of [ACTIVE, OFF, STAFF, LOCKME]) await setPassword(who, hash, "test");
  await setAssignedAccounts(ACTIVE, ["acct_dutchmiller"], "test");
  await setAssignedAccounts(NOPW, ["acct_dutchmiller"], "test");
  await setAssignedAccounts(LOCKME, ["acct_dutchmiller"], "test");

  console.log("1. Passwords are stored and judged properly");
  const stored = await getPasswordHash(ACTIVE);
  check("stored as a salted scrypt hash, not the password", !!stored && stored.startsWith("scrypt$") && !stored.includes(PW));
  check("two hashes of one password differ (salted)", (await hashPassword(PW)) !== (await hashPassword(PW)));
  check("the right password verifies, a wrong one does not",
    (await verifyPassword(PW, stored!)) && !(await verifyPassword(PW + "x", stored!)));
  check("garbage in the column verifies nothing", !(await verifyPassword(PW, "not-a-hash")));
  check("short, common, repeated and address-built passwords are refused",
    !!passwordProblem("short1") && !!passwordProblem("password123") && !!passwordProblem("aaaaaaaaaaaaaaa")
    && !!passwordProblem("pw-active-2026!!", ACTIVE) && passwordProblem(PW, ACTIVE) === null);

  console.log("\n2. The right password sends a code and signs NOBODY in yet");
  const a = jar();
  const r1 = await a.call("/login", { email: ACTIVE.toUpperCase(), password: PW });
  check("answers sent:true", r1.status === 200 && r1.json.sent === true);
  const code = codeFor(ACTIVE, SIGNIN);
  check("a six-digit code is mailed to that address", /^\d{6}$/.test(code ?? ""), String(code));
  check("…with no link in it and a 15-minute expiry",
    !/redeem/.test(outbox.at(-1)!.html) && /15 minutes/.test(outbox.at(-1)!.html));
  check("the password alone did NOT sign anybody in", !a.has("mojo_sid"));
  const v0 = await a.call("/verify", { code: code === "000000" ? "111111" : "000000" });
  check("a wrong code is refused", v0.status === 400);
  const v1 = await a.call("/verify", { code });
  check("the right code signs in", v1.status === 200 && a.has("mojo_sid"));
  const reuse = jar();
  await reuse.call("/login", { email: ACTIVE, password: PW });
  check("a spent code does not work again", (await reuse.call("/verify", { code })).status === 400);

  console.log("\n3. Nothing but a right password gets a code, and every failure reads the same");
  const before = outbox.length;
  const fails: Array<{ s: number; e: unknown; pend: boolean }> = [];
  for (const [who, pw] of [
    [ACTIVE, "wrong password here"], [NOPW, PW], [INVITED, PW], [OFF, PW], [STAFF, PW],
    [NOBODY, PW], ["owner@mojocarwash.com", PW],
  ] as const) {
    const j = jar();
    const r = await j.call("/login", { email: who, password: pw });
    fails.push({ s: r.status, e: r.json.error, pend: j.has("dm_pending") });
  }
  check("wrong, no-password, invited, disabled, staff, unknown and the owner all fail identically",
    fails.every((f) => f.s === 401 && f.e === fails[0]!.e && f.pend === false), JSON.stringify(fails[0]));
  check("and not one of them was mailed anything", outbox.length === before);
  const noPend = jar();
  check("verify with no password step behind it is refused", (await noPend.call("/verify", { code: "123456" })).status === 400);
  check("a malformed request is a 400", (await jar().call("/login", { email: "x", password: "" })).status === 400);

  console.log("\n4. A wrong guess run is locked out, even for the right password");
  await clearAudit();
  const lk = jar();
  let last = 0;
  for (let i = 0; i < LOCKOUT.maxFailures + 1; i++) {
    last = (await lk.call("/login", { email: LOCKME, password: "wrong " + i })).status;
  }
  check("after the limit the answer is 429", last === 429, String(last));
  const lockedRight = await jar().call("/login", { email: LOCKME, password: PW });
  check("…and the right password is refused too", lockedRight.status === 429);
  await clearAudit();

  console.log("\n5. The code is bound to the sign-in that passed the password");
  const b = jar();
  await b.call("/login", { email: ACTIVE, password: PW });
  const c1 = codeFor(ACTIVE, SIGNIN)!;
  await db().query("UPDATE dm_verify_codes SET attempts = 0 WHERE email = $1", [ACTIVE]);
  const wrongs: string[] = [];
  for (let i = 0; i < LOCKOUT.maxCodeAttempts + 1; i++) {
    wrongs.push(String((await b.call("/verify", { code: c1 === "222222" ? "333333" : "222222" })).json.error));
  }
  check("every wrong or burned code reads as one sentence", new Set(wrongs).size === 1, JSON.stringify([...new Set(wrongs)]));
  check("after too many guesses even the real code is burned", (await b.call("/verify", { code: c1 })).status !== 200);
  await clearAudit();

  console.log("\n6. Forgot password");
  const f = jar();
  const fr = await f.call("/forgot", { email: ACTIVE });
  check("answers sent:true and parks a reset", fr.status === 200 && fr.json.sent === true && f.has("dm_pending"));
  const resetCode = codeFor(ACTIVE, RESET);
  check("a reset code is mailed (not a sign-in code)", /^\d{6}$/.test(resetCode ?? ""));
  const n0 = outbox.length;
  const answers: Array<{ s: number; sent: unknown; pend: boolean }> = [];
  for (const who of [NOBODY, OFF, STAFF, "owner@mojocarwash.com"]) {
    const j = jar();
    const r = await j.call("/forgot", { email: who });
    answers.push({ s: r.status, sent: r.json.sent, pend: j.has("dm_pending") });
  }
  check("unknown, disabled, staff and the owner get the identical answer",
    answers.every((x) => x.s === 200 && x.sent === true && x.pend), JSON.stringify(answers));
  check("…and no mail", outbox.length === n0);
  const inv = jar();
  await inv.call("/forgot", { email: INVITED });
  check("an invited-but-not-set-up address is sent its invite again",
    outbox.slice(n0).some((o) => o.to === INVITED && /Set up my account/.test(o.html)));
  const sc = jar();
  await sc.call("/login", { email: ACTIVE, password: PW });
  const loginCode = codeFor(ACTIVE, SIGNIN)!;
  const mixed = jar();
  await mixed.call("/forgot", { email: ACTIVE });
  check("a SIGN-IN code cannot reset a password",
    (await mixed.call("/reset", { code: loginCode, password: "a brand new long phrase" })).status === 400);
  await db().query("DELETE FROM dm_verify_codes WHERE email = $1", [ACTIVE]);
  await sc.call("/login", { email: ACTIVE, password: PW });
  const lc2 = codeFor(ACTIVE, SIGNIN)!;
  const f2 = jar();
  await f2.call("/forgot", { email: ACTIVE });
  const rc2 = codeFor(ACTIVE, RESET)!;
  const wrongPurpose = jar();
  await wrongPurpose.call("/login", { email: ACTIVE, password: PW });
  check("…and a RESET code cannot sign anybody in", (await wrongPurpose.call("/verify", { code: rc2 })).status === 400);
  void lc2;

  console.log("\n7. Resetting");
  await db().query("DELETE FROM dm_verify_codes WHERE email = $1", [ACTIVE]);
  await clearAudit();
  const r = jar();
  await r.call("/forgot", { email: ACTIVE });
  const rc = codeFor(ACTIVE, RESET)!;
  const weak = await r.call("/reset", { code: rc, password: "short" });
  check("a weak password is refused", weak.status === 400);
  const still = await db().query("SELECT attempts FROM dm_verify_codes WHERE email = $1", [ACTIVE]);
  check("…without spending a guess of the code", still.rows[0]?.attempts === 0, String(still.rows[0]?.attempts));
  const live = jar();
  await live.call("/login", { email: ACTIVE, password: PW });
  await db().query("UPDATE dm_verify_codes SET purpose = 'login' WHERE email = $1", [ACTIVE]);
  const lcode = codeFor(ACTIVE, SIGNIN)!;
  await live.call("/verify", { code: lcode });
  check("(a session exists before the reset)", live.has("mojo_sid"));
  const epochBefore = (await db().query("SELECT session_epoch FROM dm_users WHERE email = $1", [ACTIVE])).rows[0]!.session_epoch;
  await db().query("DELETE FROM dm_verify_codes WHERE email = $1", [ACTIVE]);
  const r2 = jar();
  await r2.call("/forgot", { email: ACTIVE });
  const rc3 = codeFor(ACTIVE, RESET)!;
  const mismatchBad = await r2.call("/reset", { code: rc3 === "444444" ? "555555" : "444444", password: "a brand new long phrase" });
  check("a wrong reset code is refused with the one sentence", mismatchBad.status === 400 && /not right or has expired/.test(String(mismatchBad.json.error)));
  const done = await r2.call("/reset", { code: rc3, password: "a brand new long phrase" });
  check("the right code and a good password set it", done.status === 200 && done.json.ok === true);
  check("…and sign nobody in", !r2.has("mojo_sid"));
  const epochAfter = (await db().query("SELECT session_epoch FROM dm_users WHERE email = $1", [ACTIVE])).rows[0]!.session_epoch;
  check("…and every old session is revoked", epochAfter > epochBefore, `${epochBefore} to ${epochAfter}`);
  check("the old password no longer works", (await jar().call("/login", { email: ACTIVE, password: PW })).status === 401);
  const again = jar();
  check("the new one does", (await again.call("/login", { email: ACTIVE, password: "a brand new long phrase" })).status === 200);

  console.log("\n8. An account from before passwords can choose one");
  const n = jar();
  await n.call("/forgot", { email: NOPW });
  const nc = codeFor(NOPW, RESET)!;
  check("reset works for an active account with no password yet",
    (await n.call("/reset", { code: nc, password: "first password ever chosen" })).status === 200);
  check("…and it can then sign in", (await jar().call("/login", { email: NOPW, password: "first password ever chosen" })).status === 200);

  console.log("\n9. Setting up from an invite chooses a password");
  await db().query(`INSERT INTO dm_users (email, status, auth_method) VALUES ($1, 'invited', 'link')`, [NEWBIE]);
  await setAssignedAccounts(NEWBIE, ["acct_dutchmiller"], "test");
  const tok = await issueToken({ email: NEWBIE, kind: "invite", bindBrowser: false });
  const o = jar();
  await o.call(`/redeem?token=${encodeURIComponent(tok.token)}`, undefined, "GET");
  await o.call("/continue");
  const details = { firstName: "Nia", lastName: "Newbie", business: "Test Motors", phone: "555-123-4567" };
  const noPw = await o.call("/onboard", details);
  check("no password is refused", noPw.status === 400 && !!(noPw.json.errors as Record<string, string>)?.password);
  const weakPw = await o.call("/onboard", { ...details, password: "short", confirm: "short" });
  check("a weak one is refused", weakPw.status === 400);
  const mism = await o.call("/onboard", { ...details, password: "a perfectly long passphrase", confirm: "different long passphrase" });
  check("two different ones are refused", mism.status === 400 && !!(mism.json.errors as Record<string, string>)?.confirm);
  const good = await o.call("/onboard", { ...details, password: "a perfectly long passphrase", confirm: "a perfectly long passphrase" });
  check("a good one finishes setup and signs in (the invite link proved the inbox)", good.status === 200 && o.has("mojo_sid"), JSON.stringify(good.json) + good.status);
  check("it is stored hashed", ((await getPasswordHash(NEWBIE)) ?? "").startsWith("scrypt$"));
  check("every sign-in after that takes the password and a code",
    (await jar().call("/login", { email: NEWBIE, password: "a perfectly long passphrase" })).status === 200
    && codeFor(NEWBIE, SIGNIN) !== null);

  console.log("\n10. An administrator can require a new password");
  const lock0 = (await db().query("SELECT session_epoch FROM dm_users WHERE email = $1", [NEWBIE])).rows[0]!.session_epoch;
  await clearPassword(NEWBIE, "admin");
  check("it clears the password", (await getPasswordHash(NEWBIE)) === null);
  check("…and signs them out everywhere",
    (await db().query("SELECT session_epoch FROM dm_users WHERE email = $1", [NEWBIE])).rows[0]!.session_epoch > lock0);
  check("…so the old password fails", (await jar().call("/login", { email: NEWBIE, password: "a perfectly long passphrase" })).status === 401);

  console.log("\n11. Resend");
  await db().query("DELETE FROM dm_verify_codes WHERE email = $1", [ACTIVE]);
  const rs = jar();
  await rs.call("/login", { email: ACTIVE, password: "a brand new long phrase" });
  const m0 = mailTo(ACTIVE);
  await rs.call("/resend-code");
  check("a resend inside 30 seconds mails nothing", mailTo(ACTIVE) === m0);
  await db().query("UPDATE dm_verify_codes SET sent_at = now() - interval '31 seconds' WHERE email = $1", [ACTIVE]);
  await rs.call("/resend-code");
  check("after the wait it sends a new one", mailTo(ACTIVE) === m0 + 1);
  check("resend with no sign-in in progress is refused", (await jar().call("/resend-code")).status === 400);

  console.log("\n12. Nothing sensitive reaches the trail");
  await issueCode(ACTIVE);
  const trail = await db().query<{ detail: string }>("SELECT detail FROM dm_audit WHERE subject = ANY($1::text[])", [MINE]);
  check("no audit line carries a password or a code",
    trail.rows.every((x) => !/\b\d{6}\b/.test(x.detail ?? "") && !/phrase|passphrase|horse battery/.test(x.detail ?? "")));
} finally {
  for (const t of ["dm_login_tokens", "dm_verify_codes", "dm_trusted_devices"]) {
    await db().query(`DELETE FROM ${t} WHERE email = ANY($1::text[])`, [MINE]).catch(() => {});
  }
  await db().query("DELETE FROM dm_audit WHERE subject = ANY($1::text[])", [MINE]).catch(() => {});
  await db().query("DELETE FROM dm_account_access WHERE email = ANY($1::text[])", [MINE]).catch(() => {});
  await db().query("DELETE FROM dm_users WHERE email = ANY($1::text[])", [MINE]).catch(() => {});
  server.close();
  await db().end().catch(() => {});
}

console.log(failures === 0 ? "\nPASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
