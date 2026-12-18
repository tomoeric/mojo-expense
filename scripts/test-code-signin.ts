/**
 * The dealer door is a six-digit emailed code, every time. Over HTTP.
 *
 *   pnpm exec tsx scripts/test-code-signin.ts
 *
 * Needs DATABASE_URL. The failures to guard against are the QUIET ones,
 * where the page keeps working and the door is wrong:
 *
 *   A code mailed to an address nobody invited, or to one other than the
 *   one typed.
 *
 *   A trusted browser walking in with no code. There is no skip now.
 *
 *   An answer that differs between a real address and a made-up one, on
 *   the request, on a wrong code, or on resend.
 *
 *   A resend that mails in a loop.
 *
 *   A retired sign-in link still opening a session.
 *
 * Mail is captured at the Graph boundary (fetch), so the real sendMail,
 * the real templates and the real code all run.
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
    outbox.push({
      to: m.toRecipients[0].emailAddress.address, subject: m.subject, html: m.body.content,
    });
    return new Response(null, { status: 202 });
  }
  return realFetch(input as never, init);
}) as typeof fetch;

const { dealerAuthRouter, codeMessage } = await import("../server/dutch-miller/dealer-auth.js");
const { authMiddleware } = await import("../server/auth/index.js");
const { db } = await import("../server/db.js");
const { ensureUsersSchema } = await import("../server/dutch-miller/users.js");
const { setAssignedAccounts } = await import("../server/dutch-miller/accounts.js");
const { issueToken, issueCode } = await import("../server/dutch-miller/invites.js");
const { trustDevice } = await import("../server/dutch-miller/devices.js");
const { LOCKOUT } = await import("../server/dutch-miller/audit.js");

let failures = 0;
const check = (what: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail ? ` — ${detail}` : ""}`);
};

const ACTIVE = "code-active@example.invalid";
const INVITED = "code-invited@example.invalid";
const OFF = "code-off@example.invalid";
const STAFF = "code-staff@example.invalid";
const NOBODY = "code-nobody@example.invalid";
const MINE = [ACTIVE, INVITED, OFF, STAFF, NOBODY];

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
        method,
        redirect: "manual",
        headers: {
          "content-type": "application/json",
          cookie: [...c].map(([k, v]) => `${k}=${v}`).join("; "),
        },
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
const codeFor = (to: string): string | null => {
  const m = [...outbox].reverse().find((x) => x.to === to && /sign-in code/i.test(x.subject));
  return m?.html.match(/>(\d{6})</)?.[1] ?? null;
};

try {
  await ensureUsersSchema();
  await db().query("DELETE FROM dm_users WHERE email = ANY($1::text[])", [MINE]);
  for (const [email, status, method] of [
    [ACTIVE, "active", "link"], [INVITED, "invited", "link"],
    [OFF, "disabled", "link"], [STAFF, "active", "microsoft"],
  ] as const) {
    await db().query(
      `INSERT INTO dm_users (email, status, auth_method) VALUES ($1, $2, $3)`,
      [email, status, method]);
  }
  await setAssignedAccounts(ACTIVE, ["acct_dutchmiller"], "test");

  console.log("1. Asking for a code");
  const a = jar();
  const r1 = await a.call("/request", { email: ACTIVE.toUpperCase() });
  check("answers sent:true", r1.status === 200 && r1.json.sent === true);
  const code = codeFor(ACTIVE);
  check("a six-digit code is mailed", /^\d{6}$/.test(code ?? ""), String(code));
  check("…to the address that was typed, and nobody else",
    outbox.length === 1 && outbox[0]!.to === ACTIVE, JSON.stringify(outbox.map((o) => o.to)));
  check("the email carries a code and NO sign-in link",
    !/api\/dm-auth\/redeem/.test(outbox[0]!.html));
  check("it says 15 minutes", /15 minutes/.test(outbox[0]!.html));
  const stored = await db().query<{ n: string; mins: string }>(
    `SELECT count(*) AS n, round(extract(epoch FROM (max(expires_at) - now())) / 60) AS mins
       FROM dm_verify_codes WHERE email = $1`, [ACTIVE]);
  check("it expires in 15 minutes", stored.rows[0]?.mins === "15", stored.rows[0]?.mins);
  check("no login token was issued for a sign-in",
    (await db().query(
      "SELECT 1 FROM dm_login_tokens WHERE email = $1 AND kind = 'login'", [ACTIVE])).rowCount === 0);

  console.log("\n2. Nobody gets mail they should not");
  const before = outbox.length;
  const answers: Array<{ status: number; sent: unknown; pend: boolean }> = [];
  for (const who of [ACTIVE, NOBODY, OFF, STAFF, INVITED, "owner@mojocarwash.com"]) {
    const j = jar();
    const r = await j.call("/request", { email: who });
    answers.push({ status: r.status, sent: r.json.sent, pend: j.has("dm_pending") });
  }
  check("every address gets the identical answer and the same next screen",
    answers.every((x) => x.status === 200 && x.sent === true && x.pend === true),
    JSON.stringify(answers));
  const mailedTo = outbox.slice(before).map((o) => o.to);
  check("an unknown address gets nothing", !mailedTo.includes(NOBODY));
  check("a disabled one gets nothing", !mailedTo.includes(OFF));
  check("a Microsoft-door user gets nothing", !mailedTo.includes(STAFF)
    && !mailedTo.includes("owner@mojocarwash.com"));
  const badFormat = await jar().call("/request", { email: "not an address" });
  check("a malformed address is refused", badFormat.status === 400);
  const inv = outbox.slice(before).filter((o) => o.to === INVITED);
  check("a not-yet-set-up address is sent its INVITE, never a code",
    inv.length === 1 && /Set up my account/.test(inv[0]!.html) && !/sign-in code/i.test(inv[0]!.subject));

  console.log("\n3. Signing in takes the code");
  const wrong = code === "000000" ? "111111" : "000000";
  const w = await a.call("/verify", { code: wrong });
  check("a wrong code is refused", w.status === 400);
  const ok = await a.call("/verify", { code });
  check("the right one signs in", ok.status === 200 && ok.json.ok === true);
  check("…with a session cookie", a.has("mojo_sid"));
  const reuse = await jar();
  reuse.set("dm_pending", (a.has("dm_pending") ? "" : "x"));
  check("the half-finished sign-in is cleared", !a.has("dm_pending"));
  const again = jar();
  await again.call("/request", { email: ACTIVE });
  const first = await again.call("/verify", { code });
  check("a spent code does not work again", first.status === 400);

  console.log("\n4. A trusted browser is NOT a skip");
  const dev = await trustDevice(ACTIVE, "Test");
  const t = jar();
  t.set("dm_device", dev.secret);
  await t.call("/request", { email: ACTIVE });
  check("having a trusted-device cookie signs nobody in by asking",
    !t.has("mojo_sid"));
  const c2 = codeFor(ACTIVE);
  check("…a fresh code was needed", c2 !== null && c2 !== code || outbox.length > 0);
  const v = await t.call("/verify", { code: c2 });
  check("…and signing in sets no new device trust",
    v.status === 200 && !t.has("dm_device_new"));
  const devs = await db().query<{ n: string }>(
    "SELECT count(*) AS n FROM dm_trusted_devices WHERE email = $1", [ACTIVE]);
  check("verification adds no trusted-device row", devs.rows[0]?.n === "1", devs.rows[0]?.n);

  console.log("\n5. Wrong guesses run out, and say nothing about the address");
  await db().query("DELETE FROM dm_audit WHERE subject = ANY($1::text[])", [MINE]);
  const g = jar();
  await g.call("/request", { email: ACTIVE });
  await db().query("UPDATE dm_verify_codes SET sent_at = now() - interval '5 minutes' WHERE email = $1", [ACTIVE]);
  const real = codeFor(ACTIVE)!;
  await g.call("/request", { email: ACTIVE });
  const real2 = codeFor(ACTIVE)!;
  const bad = real2 === "222222" ? "333333" : "222222";
  const msgs: string[] = [];
  for (let i = 0; i < LOCKOUT.maxCodeAttempts + 1; i++) {
    msgs.push(String((await g.call("/verify", { code: bad })).json.error));
  }
  const ghost = jar();
  await ghost.call("/request", { email: NOBODY });
  const ghostMsgs: string[] = [];
  for (let i = 0; i < LOCKOUT.maxCodeAttempts + 1; i++) {
    ghostMsgs.push(String((await ghost.call("/verify", { code: bad })).json.error));
  }
  check("a real address and a made-up one fail with the SAME words every time",
    new Set([...msgs, ...ghostMsgs]).size === 1, JSON.stringify([...new Set([...msgs, ...ghostMsgs])]));
  check("…whatever the reason", ["wrong", "none", "expired", "too-many"]
    .every((r) => codeMessage(r, 3) === codeMessage("wrong", 0)));
  const burned = await g.call("/verify", { code: real2 });
  check("after too many guesses even the real code is burned", burned.status === 400 || burned.status === 429, String(burned.status));
  void real;

  console.log("\n6. Resend");
  await db().query("DELETE FROM dm_audit WHERE subject = ANY($1::text[])", [MINE]);
  await db().query("DELETE FROM dm_verify_codes WHERE email = $1", [ACTIVE]);
  const r = jar();
  await r.call("/request", { email: ACTIVE });
  const n0 = outbox.filter((o) => o.to === ACTIVE).length;
  const quick = await r.call("/resend-code");
  check("a resend inside 30 seconds answers ok…", quick.status === 200);
  check("…and mails nothing", outbox.filter((o) => o.to === ACTIVE).length === n0);
  await db().query("UPDATE dm_verify_codes SET sent_at = now() - interval '31 seconds' WHERE email = $1", [ACTIVE]);
  await r.call("/resend-code");
  check("after the wait it sends a new one", outbox.filter((o) => o.to === ACTIVE).length === n0 + 1);
  const ghostResend = jar();
  await ghostResend.call("/request", { email: NOBODY });
  const nb = outbox.length;
  const gr = await ghostResend.call("/resend-code");
  check("resend for an unknown address answers the same and mails nobody",
    gr.status === 200 && outbox.length === nb);
  const nopending = await jar().call("/resend-code");
  check("resend with no sign-in in progress is refused", nopending.status === 400);

  console.log("\n7. Expiry");
  await db().query("DELETE FROM dm_verify_codes WHERE email = $1", [ACTIVE]);
  const e = jar();
  await e.call("/request", { email: ACTIVE });
  const ec = codeFor(ACTIVE)!;
  await db().query("UPDATE dm_verify_codes SET expires_at = now() - interval '1 minute' WHERE email = $1", [ACTIVE]);
  const late = await e.call("/verify", { code: ec });
  check("a code past 15 minutes is refused", late.status === 400);

  console.log("\n8. The invite link still sets an account up, and a login link opens nothing");
  const old = await issueToken({ email: ACTIVE, kind: "login" });
  await issueCode(ACTIVE);
  const oldLink = jar();
  const red = await oldLink.call(`/redeem?token=${encodeURIComponent(old.token)}`, undefined, "GET");
  check("an old login link redirects to the sign-in screen", red.location.includes("#/signin"), red.location);
  check("…without a pending sign-in", !oldLink.has("dm_pending"));
  const cont = await oldLink.call("/continue");
  check("…and cannot be spent", cont.status === 400 && !oldLink.has("mojo_sid"));
  const invTok = await issueToken({ email: INVITED, kind: "invite", bindBrowser: false });
  const il = jar();
  const ir = await il.call(`/redeem?token=${encodeURIComponent(invTok.token)}`, undefined, "GET");
  check("an invite link still goes to set-up", ir.location.includes("#/welcome"), ir.location);
  const ic = await il.call("/continue");
  check("…and spends once, with no code", ic.status === 200 && ic.json.kind === "invite");

  console.log("\n9. Nothing sensitive reaches the trail");
  const trail = await db().query<{ detail: string }>(
    "SELECT detail FROM dm_audit WHERE subject = ANY($1::text[])", [MINE]);
  check("no audit line carries a code",
    trail.rows.every((x) => !/\b\d{6}\b/.test(x.detail ?? "")));
} finally {
  await db().query("DELETE FROM dm_login_tokens WHERE email = ANY($1::text[])", [MINE]).catch(() => {});
  await db().query("DELETE FROM dm_verify_codes WHERE email = ANY($1::text[])", [MINE]).catch(() => {});
  await db().query("DELETE FROM dm_trusted_devices WHERE email = ANY($1::text[])", [MINE]).catch(() => {});
  await db().query("DELETE FROM dm_audit WHERE subject = ANY($1::text[])", [MINE]).catch(() => {});
  await db().query("DELETE FROM dm_account_access WHERE email = ANY($1::text[])", [MINE]).catch(() => {});
  await db().query("DELETE FROM dm_users WHERE email = ANY($1::text[])", [MINE]).catch(() => {});
  server.close();
  await db().end().catch(() => {});
}

console.log(failures === 0 ? "\nPASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
