/**
 * Groups are only parents, and a changed path keeps the old one working. Over HTTP.
 *
 *   pnpm exec tsx scripts/test-group-routes.ts
 */
import express from "express";
import cookieParser from "cookie-parser";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";

process.env.SESSION_SECRET ||= "test-secret-at-least-32-characters-long";
process.env.DM_SUPER_ADMINS = "owner@mojocarwash.com";
process.env.DUTCH_MILLER_ALLOWED = "owner@mojocarwash.com, scoped@mojocarwash.com";
process.env.AUTH_ALLOWED ||= "mojocarwash.com";

const { authMiddleware, requireApp } = await import("../server/auth/index.js");
const { viewAsMiddleware } = await import("../server/auth/view-as.js");
const { dutchMillerRouter } = await import("../server/dutch-miller/routes.js");
const { db } = await import("../server/db.js");

let failures = 0;
const check = (what: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail ? ` — ${detail}` : ""}`);
};

const OWNER = "owner@mojocarwash.com";
const SCOPED = "scoped@mojocarwash.com";

/** A session cookie, signed the way `session.ts` signs one. */
const cookie = (email: string): string => {
  const u = { id: email, email, name: email, exp: Date.now() + 3_600_000, via: "microsoft" };
  const payload = Buffer.from(JSON.stringify(u)).toString("base64url");
  const mac = crypto.createHmac("sha256", process.env.SESSION_SECRET!)
    .update(payload).digest("base64url");
  return `mojo_sid=${payload}.${mac}`;
};

const app = express();
app.use((req, res, next) => (req.path === "/api/dutch-miller/rfid/upload"
  || req.path === "/api/dutch-miller/signups/bulk/check"
  ? next()
  : express.json({ limit: "1mb" })(req, res, next)));
app.use(cookieParser());
app.use(authMiddleware);
app.use(viewAsMiddleware);
app.use("/api/dutch-miller", requireApp(), dutchMillerRouter);

const server = app.listen(0);
await new Promise<void>((done) => server.once("listening", () => done()));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

type Answer = { status: number; body: Record<string, unknown> };
const call = async (
  method: "GET" | "POST", path: string, email: string,
  opts: { slug?: string; body?: unknown } = {},
): Promise<Answer> => {
  const headers: Record<string, string> = { cookie: cookie(email) };
  if (opts.slug) headers["x-partner-account"] = opts.slug;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(base + path, {
    method, headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  let body: Record<string, unknown> = {};
  try { body = (await res.json()) as Record<string, unknown>; } catch { /* not json */ }
  return { status: res.status, body };
};

const { createAccount } = await import("../server/dutch-miller/accounts.js");
const ids: string[] = [];
try {
  const g = await createAccount({ name: "Route Test Group", slug: "route-test-group" }, OWNER);
  if (!g.ok) throw new Error("group");
  const e = await createAccount({ name: "Route Test Entity", slug: "route-test-entity", parentId: g.account.id }, OWNER);
  if (!e.ok) throw new Error("entity");
  ids.push(g.account.id, e.account.id);

  console.log("1. A group is refused as a workplace, on the server");
  const asGroup = await call("GET", "/api/dutch-miller/me", OWNER, { slug: "route-test-group" });
  check("naming the group is refused", asGroup.status === 403 && asGroup.body.isGroup === true, String(asGroup.status));
  check("…and the answer names its entity", String(asGroup.body.error).includes("Route Test Entity"));
  const members = await call("GET", "/api/dutch-miller/signups", OWNER, { slug: "route-test-group" });
  check("its member list is refused too", members.status === 403, String(members.status));
  const asEntity = await call("GET", "/api/dutch-miller/me", OWNER, { slug: "route-test-entity" });
  check("its entity opens", asEntity.status === 200);

  console.log("2. Deactivating a group is refused while an entity works");
  const stop = await call("POST", `/api/dutch-miller/accounts/${g.account.id}/status`, OWNER,
    { body: { active: false, reason: "should be refused" } });
  check("refused with a sentence", stop.status === 400 && /entities first/i.test(String(stop.body.error)),
    JSON.stringify(stop.body));

  console.log("3. Changing a path");
  const denied = await call("POST", `/api/dutch-miller/accounts/${e.account.id}/slug`, SCOPED,
    { body: { slug: "route-test-sneaky" } });
  check("somebody who is not the account administrator is refused", denied.status === 403, String(denied.status));
  const ok = await call("POST", `/api/dutch-miller/accounts/${e.account.id}/slug`, OWNER,
    { body: { slug: "route-test-renamed" } });
  check("the account administrator may", ok.status === 200, JSON.stringify(ok.body));
  const viaOld = await call("GET", "/api/dutch-miller/me", OWNER, { slug: "route-test-entity" });
  const acct = viaOld.body.account as { slug?: string } | null;
  check("the OLD path still opens it", viaOld.status === 200, String(viaOld.status));
  check("…and the answer carries the new path, so the shell can forward", acct?.slug === "route-test-renamed", acct?.slug);
  const viaNew = await call("GET", "/api/dutch-miller/me", OWNER, { slug: "route-test-renamed" });
  check("the new path opens it", viaNew.status === 200);
  const viaScoped = await call("GET", "/api/dutch-miller/me", SCOPED, { slug: "route-test-entity" });
  check("an old path is no way into an account somebody does not hold", viaScoped.status === 403, String(viaScoped.status));
  const clash = await call("POST", `/api/dutch-miller/accounts/${e.account.id}/slug`, OWNER,
    { body: { slug: "dutchmiller" } });
  check("a path another partner holds is refused", clash.status === 400, JSON.stringify(clash.body));
} finally {
  await db().query("DELETE FROM dm_account_aliases WHERE account_id = ANY($1)", [ids]).catch(() => undefined);
  await db().query("DELETE FROM dm_audit WHERE account_id = ANY($1)", [ids]).catch(() => undefined);
  await db().query("DELETE FROM dm_accounts WHERE id = ANY($1)", [ids]).catch(() => undefined);
  server.close();
  console.log(failures === 0 ? "\nPASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}
