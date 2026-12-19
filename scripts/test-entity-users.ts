/**
 * An entity's Users list is that entity's people only, and an entity admin can act only on people who hold nothing beyond it. Over HTTP.
 *
 *   pnpm exec tsx scripts/test-entity-users.ts
 */
import express from "express";
import cookieParser from "cookie-parser";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";

process.env.SESSION_SECRET ||= "test-secret-at-least-32-characters-long";
process.env.DM_SUPER_ADMINS = "owner@mojocarwash.com";
process.env.DUTCH_MILLER_ALLOWED = "owner@mojocarwash.com, eadmin@mojocarwash.com";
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
const EADMIN = "eadmin@mojocarwash.com";
const P = { direct: "eu-direct@example.test", group: "eu-group@example.test", other: "eu-other@example.test", both: "eu-both@example.test", mark: "eu-mark@example.test" };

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
  method: "GET" | "POST" | "DELETE", path: string, email: string,
  opts: { slug?: string; body?: unknown; scope?: boolean } = {},
): Promise<Answer> => {
  const headers: Record<string, string> = { cookie: cookie(email) };
  if (opts.slug) headers["x-partner-account"] = opts.slug;
  if (opts.scope) headers["x-users-scope"] = "partner";
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(base + path, {
    method, headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  let body: Record<string, unknown> = {};
  try { body = (await res.json()) as Record<string, unknown>; } catch { /* not json */ }
  return { status: res.status, body };
};

const { createAccount, setAssignedAccounts, assignedAccounts, forgetAccountAccess } = await import("../server/dutch-miller/accounts.js");
const { saveDmUser, getDmUser } = await import("../server/dutch-miller/users.js");
const { ADMIN_ROLE, DEFAULT_ROLE } = await import("../server/dutch-miller/roles.js");
const ids: string[] = [];
const emails = [...Object.values(P), EADMIN];
try {
  const g = await createAccount({ name: "EU Group", slug: "eu-group" }, OWNER);
  if (!g.ok) throw new Error("group");
  const e1 = await createAccount({ name: "EU Entity One", slug: "eu-one", parentId: g.account.id }, OWNER);
  const e2 = await createAccount({ name: "EU Entity Two", slug: "eu-two", parentId: g.account.id }, OWNER);
  if (!e1.ok || !e2.ok) throw new Error("entities");
  ids.push(g.account.id, e1.account.id, e2.account.id);
  const owner = { email: OWNER, role: "super" } as never;
  const mk = (email: string, role: string, extra: Record<string, unknown> = {}) =>
    saveDmUser({ email, roleKey: role, by: OWNER, byRole: "super" as never, authMethod: "link", status: "active", ...extra } as never);

  // The entity administrator is a staff member assigned to entity one only.
  await saveDmUser({ email: EADMIN, roleKey: ADMIN_ROLE, by: OWNER, byRole: "super" as never });
  await setAssignedAccounts(EADMIN, [e1.account.id], OWNER);
  await mk(P.direct, DEFAULT_ROLE);  await setAssignedAccounts(P.direct, [e1.account.id], OWNER);
  await mk(P.group, DEFAULT_ROLE);   await setAssignedAccounts(P.group, [g.account.id], OWNER);
  await mk(P.other, DEFAULT_ROLE);   await setAssignedAccounts(P.other, [e2.account.id], OWNER);
  await mk(P.both, DEFAULT_ROLE);    await setAssignedAccounts(P.both, [e1.account.id, e2.account.id], OWNER);
  await saveDmUser({ email: P.mark, roleKey: DEFAULT_ROLE, by: OWNER, byRole: "super" as never, allAccounts: true });
  void owner;

  const listed = async (who: string, slug?: string, scope = false) => {
    const r = await call("GET", "/api/dutch-miller/people", who, slug ? { slug, scope } : {});
    const people = (r.body.people ?? []) as { email: string }[];
    return { status: r.status, set: new Set(people.map((p) => p.email)), body: r.body };
  };

  console.log("1. Inside entity one, only people who hold entity one");
  const one = await listed(EADMIN, "eu-one");
  check("the request succeeds", one.status === 200, String(one.status));
  check("the person assigned to it is listed", one.set.has(P.direct));
  check("somebody who holds the GROUP is listed (they work here)", one.set.has(P.group));
  check("somebody who holds it and another entity is listed", one.set.has(P.both));
  check("somebody with the All Accounts mark is listed", one.set.has(P.mark));
  check("somebody who holds only the OTHER entity is not", !one.set.has(P.other));
  check("the pinned account administrator is not listed", !one.set.has(OWNER));

  console.log("2. Inside entity two it is the mirror");
  const two = await listed(OWNER, "eu-two", true);
  check("entity two lists its own", two.set.has(P.other) && two.set.has(P.both) && two.set.has(P.group));
  check("…and not entity one's", !two.set.has(P.direct));

  console.log("3. An entity administrator reads nothing of other partners");
  const accts = (one.body.accounts ?? []) as { id: string }[];
  check("the partner list is narrowed to this entity and its group",
    accts.every((a) => a.id === e1.account.id || a.id === g.account.id) && accts.length > 0,
    JSON.stringify(accts.map((a) => a.id)));
  const rows = (one.body.people ?? []) as { email: string; accounts: string[] }[];
  const both = rows.find((r) => r.email === P.both);
  check("a person's row does not name the OTHER entity", !!both && !both.accounts.includes(e2.account.id));

  console.log("4. The account administrator gets the platform list, even inside a partner, unless the partner page asks");
  const all = await listed(OWNER, "eu-one");
  check("everybody is there", all.set.has(P.direct) && all.set.has(P.other) && all.set.has(P.mark), JSON.stringify([...all.set]) + " " + all.status);

  console.log("5. What an entity administrator may act on");
  const act = (path: string, who: string, body: unknown = {}) =>
    call("POST", `/api/dutch-miller/users/${encodeURIComponent(who)}${path}`, EADMIN, { slug: "eu-one", body });
  const offDirect = await act("/enabled", P.direct, { enabled: false });
  check("somebody who holds only this entity can be switched off", offDirect.status === 200, JSON.stringify(offDirect.body));
  await act("/enabled", P.direct, { enabled: true });
  const offBoth = await act("/enabled", P.both, { enabled: false });
  check("somebody who also works in another entity cannot", offBoth.status === 403, String(offBoth.status));
  const offGroup = await act("/revoke", P.group);
  check("a group-wide person cannot be signed out by an entity admin", offGroup.status === 403, String(offGroup.status));
  const offMark = await act("/password/clear", P.mark);
  check("an All Accounts person cannot be made to reset", offMark.status === 403, String(offMark.status));
  const offOther = await act("/enabled", P.other, { enabled: false });
  check("somebody who is not here answers as if they did not exist", offOther.status === 404, String(offOther.status));
  const stillOn = await getDmUser(P.other);
  check("…and nothing changed for them", stillOn?.status !== "disabled");
  const del = await call("DELETE", `/api/dutch-miller/users/${encodeURIComponent(P.both)}`, EADMIN, { slug: "eu-one" });
  check("an entity admin cannot remove somebody who works elsewhere too", del.status === 403, String(del.status));
  check("a shared person is still on file after the refused delete", (await getDmUser(P.both)) !== null);
  const roleChange = await call("POST", "/api/dutch-miller/users", EADMIN,
    { slug: "eu-one", body: { email: P.both, roleKey: ADMIN_ROLE } });
  check("their role cannot be changed from inside one entity", roleChange.status === 403, String(roleChange.status));
  const byOwner = await call("POST", `/api/dutch-miller/users/${encodeURIComponent(P.both)}/revoke`, OWNER, { slug: "eu-one" });
  check("the account administrator may, anywhere", byOwner.status === 200, String(byOwner.status));

  console.log("\n6. Group settings are the account administrator's alone");
  const gs = `/api/dutch-miller/accounts/${g.account.id}/group-settings`;
  const gsAdmin = await call("GET", gs, EADMIN, { slug: "eu-one" });
  check("an entity admin cannot read a group's settings", gsAdmin.status === 403, String(gsAdmin.status));
  const gsAdminSet = await call("POST", gs, EADMIN, { slug: "eu-one", body: { placement: "outside" } });
  check("…or change them", gsAdminSet.status === 403, String(gsAdminSet.status));
  const gsEntity = await call("GET", `/api/dutch-miller/accounts/${e1.account.id}/group-settings`, OWNER);
  check("an entity is not a group: no settings there", gsEntity.status === 404, String(gsEntity.status));
  const gsBad = await call("POST", gs, OWNER, { body: { placement: "sideways" } });
  check("a bad placement is refused", gsBad.status === 400, String(gsBad.status));
  const gsNoWhy = await call("POST", gs, OWNER, { body: { access: { active: false, reason: "" } } });
  check("pausing without a reason is refused", gsNoWhy.status === 400, String(gsNoWhy.status));
  const gsSet = await call("POST", gs, OWNER, { body: { placement: "outside" } });
  check("the owner can set it", gsSet.status === 200 && (gsSet.body.placement as { set: boolean }).set === true, String(gsSet.status));
  const { getPlacement } = await import("../server/dutch-miller/settings.js");
  const followed = await getPlacement(e1.account.id);
  check("an entity with no value of its own follows the group", followed.placement === "outside" && followed.source === "group");
  const gsClear = await call("POST", gs, OWNER, { body: { placement: null } });
  check("clearing returns it to the default", gsClear.status === 200 && (gsClear.body.placement as { set: boolean }).set === false);
  check("…and the entity follows that", (await getPlacement(e1.account.id)).source === "default");
} finally {
  for (const m of emails) {
    await forgetAccountAccess(m).catch(() => undefined);
    await db().query("DELETE FROM dm_users WHERE email = $1", [m]).catch(() => undefined);
  }
  await db().query("DELETE FROM dm_settings WHERE account_id = ANY($1)", [ids]).catch(() => undefined);
  await db().query("DELETE FROM dm_audit WHERE account_id = ANY($1)", [ids]).catch(() => undefined);
  await db().query("DELETE FROM dm_accounts WHERE id = ANY($1)", [ids]).catch(() => undefined);
  server.close();
  console.log(failures === 0 ? "\nPASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}
