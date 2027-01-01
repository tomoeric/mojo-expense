/**
 * Documents: each site's own files. Over HTTP, against a real server.
 *
 *   pnpm exec tsx scripts/test-documents.ts
 *
 * The failures worth a test are the quiet ones: another site's file
 * readable by its id, a "delete" that really deletes, an upload that can
 * run as a page, a person who may upload also able to archive.
 */
import express from "express";
import cookieParser from "cookie-parser";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";

process.env.SESSION_SECRET ||= "test-secret-at-least-32-characters-long";
process.env.DM_SUPER_ADMINS = "owner@mojocarwash.com";
process.env.DUTCH_MILLER_ALLOWED =
  "owner@mojocarwash.com, docadmin@mojocarwash.com, docuser@mojocarwash.com, nodocs@mojocarwash.com";
process.env.AUTH_ALLOWED ||= "mojocarwash.com";

const { authMiddleware, requireApp } = await import("../server/auth/index.js");
const { viewAsMiddleware } = await import("../server/auth/view-as.js");
const { dutchMillerRouter } = await import("../server/dutch-miller/routes.js");
const { db } = await import("../server/db.js");
const { createAccount, setAssignedAccounts } = await import("../server/dutch-miller/accounts.js");
const { saveDmUser } = await import("../server/dutch-miller/users.js");
const { ADMIN_ROLE, listRoles } = await import("../server/dutch-miller/roles.js");
const { navFor } = await import("../server/dutch-miller/nav.js");

let failures = 0;
const check = (what: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail ? ` — ${detail}` : ""}`);
};

const OWNER = "owner@mojocarwash.com";
const ADMIN = "docadmin@mojocarwash.com";
const USER = "docuser@mojocarwash.com";
const NODOCS = "nodocs@mojocarwash.com";

const cookie = (email: string): string => {
  const u = { id: email, email, name: email, exp: Date.now() + 3_600_000, via: "microsoft" };
  const payload = Buffer.from(JSON.stringify(u)).toString("base64url");
  const mac = crypto.createHmac("sha256", process.env.SESSION_SECRET!)
    .update(payload).digest("base64url");
  return `mojo_sid=${payload}.${mac}`;
};

const app = express();
app.use((req, res, next) => (req.method === "POST" && req.path === "/api/dutch-miller/documents"
  ? next() : express.json({ limit: "1mb" })(req, res, next)));
app.use(cookieParser());
app.use(authMiddleware);
app.use(viewAsMiddleware);
app.use("/api/dutch-miller", requireApp(), dutchMillerRouter);
const server = app.listen(0);
await new Promise<void>((done) => server.once("listening", () => done()));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

type Answer = { status: number; body: Record<string, any>; headers: Headers; raw: Buffer };
const call = async (
  method: "GET" | "POST", path: string, email: string, slug: string,
  opts: { json?: unknown; file?: { name: string; title?: string; bytes: Buffer } } = {},
): Promise<Answer> => {
  const headers: Record<string, string> = { cookie: cookie(email), "x-partner-account": slug };
  let body: BodyInit | undefined;
  if (opts.json !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(opts.json); }
  if (opts.file) {
    headers["content-type"] = "application/octet-stream";
    headers["x-filename"] = encodeURIComponent(opts.file.name);
    headers["x-title"] = encodeURIComponent(opts.file.title ?? "");
    body = new Uint8Array(opts.file.bytes);
  }
  const res = await fetch(base + path, { method, headers, body });
  const raw = Buffer.from(await res.arrayBuffer());
  let parsed: Record<string, any> = {};
  try { parsed = JSON.parse(raw.toString("utf8")); } catch { /* a file */ }
  return { status: res.status, body: parsed, headers: res.headers, raw };
};

const ids: string[] = [];
const emails = [ADMIN, USER, NODOCS];
try {
  // Let the boot backfill run FIRST; it is once-only, and a role inserted
  // before it would be widened by it.
  await listRoles();
  await db().query(
    `INSERT INTO dm_roles (key, name, pages, administers, builtin, created_by)
     VALUES ('doc-uploader', 'Doc uploader', '["documents"]', false, false, 'test'),
            ('doc-nothing', 'No documents', '["rfid-instructions"]', false, false, 'test')
     ON CONFLICT (key) DO UPDATE SET pages = EXCLUDED.pages`).catch(async () => {
    // an older dm_roles without a created_by default: retry minimal
    await db().query(
      `INSERT INTO dm_roles (key, name, pages, administers) VALUES
       ('doc-uploader','Doc uploader','["documents"]',false),
       ('doc-nothing','No documents','["rfid-instructions"]',false)
       ON CONFLICT (key) DO UPDATE SET pages = EXCLUDED.pages`);
  });
  const a = await createAccount({ name: "Docs Site A", slug: "docs-site-a" }, OWNER);
  const b = await createAccount({ name: "Docs Site B", slug: "docs-site-b" }, OWNER);
  if (!a.ok || !b.ok) throw new Error("accounts");
  ids.push(a.account.id, b.account.id);
  const mk = (email: string, role: string) =>
    saveDmUser({ email, roleKey: role, by: OWNER, byRole: "super" as never } as never);
  await mk(ADMIN, ADMIN_ROLE); await setAssignedAccounts(ADMIN, [a.account.id], OWNER);
  await mk(USER, "doc-uploader"); await setAssignedAccounts(USER, [a.account.id], OWNER);
  await mk(NODOCS, "doc-nothing"); await setAssignedAccounts(NODOCS, [a.account.id], OWNER);

  const pdf = Buffer.from("%PDF-1.4 contract body");

  console.log("1. A site's people upload, name the file, and download it");
  const up = await call("POST", "/api/dutch-miller/documents", USER, "docs-site-a",
    { file: { name: "scan 0042.pdf", title: "Contract", bytes: pdf } });
  check("upload answers 200", up.status === 200, JSON.stringify(up.body));
  const docId = String(up.body.document?.id);
  check("the typed name is what is stored", up.body.document?.title === "Contract");
  const unnamed = await call("POST", "/api/dutch-miller/documents", USER, "docs-site-a",
    { file: { name: "Insurance cert.docx", bytes: Buffer.from("PK word") } });
  check("a blank name falls back to the filename without its extension",
    unnamed.body.document?.title === "Insurance cert", JSON.stringify(unnamed.body));
  const list = await call("GET", "/api/dutch-miller/documents", USER, "docs-site-a");
  check("both are listed", (list.body.documents ?? []).length === 2);
  check("the list carries no bytes", !JSON.stringify(list.body).includes("contract body"));
  check("an uploader is not offered archive", list.body.canArchive === false);
  const dl = await call("GET", `/api/dutch-miller/documents/${docId}/file`, USER, "docs-site-a");
  check("download returns the exact bytes", dl.status === 200 && dl.raw.equals(pdf));
  check("…as an attachment, never inline",
    /^attachment/.test(dl.headers.get("content-disposition") ?? ""));
  check("…with nosniff and our own content type",
    dl.headers.get("x-content-type-options") === "nosniff"
    && dl.headers.get("content-type") === "application/pdf");

  console.log("2. What may be uploaded");
  for (const [name, why] of [
    ["run.exe", "an executable"], ["page.html", "a page"], ["pic.svg", "an svg"],
    ["script.js", "a script"], ["noextension", "no extension"],
  ] as const) {
    const r = await call("POST", "/api/dutch-miller/documents", USER, "docs-site-a",
      { file: { name, bytes: Buffer.from("x") } });
    check(`${why} is refused`, r.status === 400, String(r.status));
  }
  const empty = await call("POST", "/api/dutch-miller/documents", USER, "docs-site-a",
    { file: { name: "empty.pdf", bytes: Buffer.alloc(0) } });
  check("an empty file is refused", empty.status === 400);
  const big = await call("POST", "/api/dutch-miller/documents", USER, "docs-site-a",
    { file: { name: "big.pdf", bytes: Buffer.alloc(20 * 1024 * 1024 + 1, 1) } });
  check("over 20 MB is refused", big.status === 400 || big.status === 413, String(big.status));
  const sneaky = await call("POST", "/api/dutch-miller/documents", USER, "docs-site-a",
    { file: { name: "..\\..\\etc\\x.pdf", bytes: pdf } });
  check("a path in the filename is stripped",
    sneaky.status === 200 && sneaky.body.document?.filename === "x.pdf", JSON.stringify(sneaky.body));

  console.log("3. One site never reads another's");
  const otherList = await call("GET", "/api/dutch-miller/documents", OWNER, "docs-site-b");
  check("site B's list is empty", (otherList.body.documents ?? []).length === 0);
  const cross = await call("GET", `/api/dutch-miller/documents/${docId}/file`, OWNER, "docs-site-b");
  const never = await call("GET", "/api/dutch-miller/documents/999999999/file", OWNER, "docs-site-b");
  check("A's id on site B answers 404", cross.status === 404, String(cross.status));
  check("…exactly as an id that never existed",
    cross.status === never.status && JSON.stringify(cross.body) === JSON.stringify(never.body));
  const crossArchive = await call("POST", `/api/dutch-miller/documents/${docId}/archive`, OWNER,
    "docs-site-b", { json: { note: "not yours to archive" } });
  check("A's file cannot be archived through site B", crossArchive.status === 404, String(crossArchive.status));
  const stillThere = await call("GET", `/api/dutch-miller/documents/${docId}/file`, USER, "docs-site-a");
  check("…and is untouched", stillThere.status === 200);
  const wrongSite = await call("GET", "/api/dutch-miller/documents", USER, "docs-site-b");
  check("somebody assigned to A only is refused site B", wrongSite.status === 403, String(wrongSite.status));

  console.log("4. The grant decides who opens the page");
  const noGrant = await call("GET", "/api/dutch-miller/documents", NODOCS, "docs-site-a");
  check("a role without Documents is refused the list", noGrant.status === 403, String(noGrant.status));
  const noUp = await call("POST", "/api/dutch-miller/documents", NODOCS, "docs-site-a",
    { file: { name: "a.pdf", bytes: pdf } });
  check("…and the upload", noUp.status === 403, String(noUp.status));

  console.log("5. Archive is admin only, and never a delete");
  const userArch = await call("POST", `/api/dutch-miller/documents/${docId}/archive`, USER,
    "docs-site-a", { json: { note: "trying anyway" } });
  check("an uploader cannot archive", userArch.status === 403, String(userArch.status));
  const userSeesArch = await call("GET", "/api/dutch-miller/documents?archived=1", USER, "docs-site-a");
  check("an uploader cannot ask for the archive", userSeesArch.status === 403);
  const noNote = await call("POST", `/api/dutch-miller/documents/${docId}/archive`, ADMIN,
    "docs-site-a", { json: { note: "no" } });
  check("a reason is required, in the model", noNote.status === 400, String(noNote.status));
  const arch = await call("POST", `/api/dutch-miller/documents/${docId}/archive`, ADMIN,
    "docs-site-a", { json: { note: "Superseded by the new contract" } });
  check("an administrator archives", arch.status === 200, JSON.stringify(arch.body));
  const row = await db().query(
    "SELECT archived_at, archived_by, archive_note, length(bytes) AS n FROM dm_documents WHERE id = $1", [docId]);
  check("the row and its bytes are still there",
    row.rows.length === 1 && Number(row.rows[0].n) === pdf.length);
  check("who, when and why are kept",
    row.rows[0].archived_by !== "" && row.rows[0].archived_at && /Superseded/.test(row.rows[0].archive_note));
  const again = await call("POST", `/api/dutch-miller/documents/${docId}/archive`, ADMIN,
    "docs-site-a", { json: { note: "second time around" } });
  check("archiving twice does not overwrite the first record", again.status === 404);
  const gone = await call("GET", "/api/dutch-miller/documents", USER, "docs-site-a");
  check("it leaves the uploader's list", !(gone.body.documents ?? []).some((d: any) => d.id === docId));
  const goneFile = await call("GET", `/api/dutch-miller/documents/${docId}/file`, USER, "docs-site-a");
  check("an uploader cannot download it by id", goneFile.status === 404, String(goneFile.status));
  const adminArch = await call("GET", "/api/dutch-miller/documents?archived=1", ADMIN, "docs-site-a");
  check("an administrator sees it under Archived",
    (adminArch.body.documents ?? []).some((d: any) => d.id === docId) && adminArch.body.archivedCount === 1);
  const adminFile = await call("GET", `/api/dutch-miller/documents/${docId}/file`, ADMIN, "docs-site-a");
  check("…and can still download it", adminFile.status === 200 && adminFile.raw.equals(pdf));
  const userRestore = await call("POST", `/api/dutch-miller/documents/${docId}/restore`, USER,
    "docs-site-a", {});
  check("an uploader cannot restore", userRestore.status === 403);
  const rest = await call("POST", `/api/dutch-miller/documents/${docId}/restore`, ADMIN, "docs-site-a", {});
  check("an administrator restores it", rest.status === 200);
  const back = await call("GET", `/api/dutch-miller/documents/${docId}/file`, USER, "docs-site-a");
  check("it is downloadable again", back.status === 200);

  console.log("6. Every audit line is there, and no route deletes");
  const trail = await db().query(
    "SELECT DISTINCT action FROM dm_audit WHERE action LIKE 'document.%' AND resource = ANY($1)", [ids]);
  const actions = trail.rows.map((r: any) => r.action);
  check("uploaded, opened, archived, restored are recorded",
    ["document.uploaded", "document.opened", "document.archived", "document.restored"]
      .every((x) => actions.includes(x)), actions.join(","));
  const src = (await import("node:fs")).readFileSync("server/dutch-miller/documents.ts", "utf8");
  check("documents.ts issues no DELETE", !/\bDELETE\s+FROM\b/i.test(src.replace(/\/\*[\s\S]*?\*\//g, "")));

  console.log("7. The shared template carries it, so a new site has it");
  const fresh = await createAccount({ name: "Docs Fresh Site", slug: "docs-fresh-site" }, OWNER);
  if (!fresh.ok) throw new Error("fresh");
  ids.push(fresh.account.id);
  const rail = await navFor(fresh.account.id);
  check("a site created now has Documents in its rail, with nothing copied",
    JSON.stringify(rail).includes('"documents"'));
  const own = await db().query("SELECT 1 FROM dm_account_nav WHERE account_id = $1", [fresh.account.id]);
  check("…and it got there by the base, not by a row of its own", own.rowCount === 0);
} finally {
  await db().query("DELETE FROM dm_documents WHERE account_id = ANY($1)", [ids]).catch(() => undefined);
  for (const m of emails) await db().query("DELETE FROM dm_users WHERE email = $1", [m]).catch(() => undefined);
  await db().query("DELETE FROM dm_roles WHERE key IN ('doc-uploader','doc-nothing')").catch(() => undefined);
  await db().query("DELETE FROM dm_account_access WHERE account_id = ANY($1)", [ids]).catch(() => undefined);
  await db().query("DELETE FROM dm_audit WHERE account_id = ANY($1) OR resource = ANY($1)", [ids]).catch(() => undefined);
  await db().query("DELETE FROM dm_accounts WHERE id = ANY($1)", [ids]).catch(() => undefined);
  server.close();
  console.log(failures === 0 ? "\nALL PASSED" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}
