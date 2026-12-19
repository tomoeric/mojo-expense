/**
 * The partner Users page and the group settings, in a browser.
 *
 *   pnpm run build
 *   pnpm exec tsx scripts/test-users-ui.ts      (needs DATABASE_URL)
 *
 * Claims about the SCREEN that the HTTP suites cannot see:
 *
 *   the rail's Users & Access page (#/admin/partner-users) lists only that
 *   partner's people and says whose it is;
 *
 *   the Manage menu on the LAST row of a long list opens fully inside the
 *   window (it used to be clipped inside the list's own scroll box);
 *
 *   a group can have its sticker placement and partner access set from
 *   Partner Accounts > Manage, and clearing puts it back;
 *
 *   and none of it logs a console error.
 */
import { chromium } from "playwright";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

process.env.SESSION_SECRET ||= "test-secret-at-least-32-characters-long";
process.env.DM_SUPER_ADMINS = "owner@mojocarwash.com";
process.env.DUTCH_MILLER_ALLOWED = "owner@mojocarwash.com";
process.env.AUTH_ALLOWED ||= "mojocarwash.com";

let failures = 0;
const check = (what: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail ? ` — ${detail}` : ""}`);
};

const OWNER = "owner@mojocarwash.com";
const PORT = 5613;
const payload = Buffer.from(JSON.stringify({
  id: OWNER, email: OWNER, name: OWNER, exp: Date.now() + 3_600_000, via: "microsoft",
})).toString("base64url");
const mac = crypto.createHmac("sha256", process.env.SESSION_SECRET!)
  .update(payload).digest("base64url");

const { createAccount, setAssignedAccounts, forgetAccountAccess } =
  await import("../server/dutch-miller/accounts.js");
const { saveDmUser } = await import("../server/dutch-miller/users.js");
const { DEFAULT_ROLE } = await import("../server/dutch-miller/roles.js");
const { db } = await import("../server/db.js");

const ids: string[] = [];
const emails: string[] = [];
let server: ReturnType<typeof spawn> | null = null;
const browser = await chromium.launch();

try {
  const g = await createAccount({ name: "UI Group Test", slug: "ui-grp" }, OWNER);
  if (!g.ok) throw new Error("group");
  const e = await createAccount(
    { name: "UI Entity Test", slug: "ui-ent", parentId: g.account.id }, OWNER);
  if (!e.ok) throw new Error("entity");
  ids.push(g.account.id, e.account.id);
  for (let i = 1; i <= 14; i++) {
    const email = `ui-user-${String(i).padStart(2, "0")}@example.test`;
    emails.push(email);
    await saveDmUser({
      email, roleKey: DEFAULT_ROLE, by: OWNER, byRole: "super" as never,
      authMethod: "link", status: "active",
    } as never);
    await setAssignedAccounts(email, [e.account.id], OWNER);
  }

  server = spawn("node", ["dist/server.js"], {
    env: { ...process.env, PORT: String(PORT), NODE_ENV: "production" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.on("data", () => undefined);
  server.stderr?.on("data", (d) => process.stderr.write(`  [server] ${d}`));
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    try { up = (await fetch(`http://127.0.0.1:${PORT}/api/me`)).status < 500; } catch { /* wait */ }
    if (!up) await new Promise((r) => setTimeout(r, 500));
  }
  check("the server comes up", up);

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 640 } });
  await ctx.addCookies([
    { name: "mojo_sid", value: `${payload}.${mac}`, domain: "127.0.0.1", path: "/",
      httpOnly: true, secure: false, sameSite: "Lax" },
    { name: "mojo_app", value: "dutch-miller", domain: "127.0.0.1", path: "/",
      httpOnly: false, secure: false, sameSite: "Lax" },
  ]);
  const page = await ctx.newPage();
  const errors: string[] = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (err) => errors.push(err.message));

  console.log("\n1. The partner's own Users & Access page");
  await page.goto(`http://127.0.0.1:${PORT}/ui-ent#/admin/partner-users`,
    { waitUntil: "networkidle" });
  await page.waitForTimeout(1500);
  const body = await page.locator("body").innerText();
  check("it names the partner", body.includes("UI Entity Test"));
  check("it lists the partner's people", body.includes("ui-user-01@example.test"));
  check("…all fourteen of them",
    await page.getByRole("button", { name: /^Manage/ }).count() >= 14,
    String(await page.getByRole("button", { name: /^Manage/ }).count()));

  console.log("\n2. The Manage menu on the last row opens inside the window");
  const manage = page.getByRole("button", { name: /^Manage/ });
  const last = manage.last();
  await last.scrollIntoViewIfNeeded();
  await last.click();
  await page.waitForTimeout(400);
  const menu = page.getByRole("menu");
  check("the menu opens", await menu.count() === 1);
  const mb = await menu.boundingBox();
  const vh = page.viewportSize()!.height;
  check("it sits inside the window, top",
    Boolean(mb && mb.y >= 0), String(mb?.y));
  check("it sits inside the window, bottom",
    Boolean(mb && mb.y + mb.height <= vh + 1), `${mb && Math.round(mb.y + mb.height)} of ${vh}`);
  const items = await menu.locator("button").count();
  check("it has its items", items >= 2, String(items));
  await page.keyboard.press("Escape");
  await page.mouse.click(5, 5);

  console.log("\n3. Group settings, from Partner Accounts");
  await page.goto(`http://127.0.0.1:${PORT}/#/partners`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  const row = page.locator("div.rounded-lg").filter({ hasText: "UI Group Test" })
    .filter({ has: page.getByRole("button", { name: "Manage" }) }).last();
  check("the group row is listed", await row.count() > 0);
  await row.getByRole("button", { name: "Manage" }).click();
  await page.waitForTimeout(800);
  const gs = page.getByTestId("group-settings");
  check("a group's Manage shows Group settings", await gs.count() === 1);

  const outside = gs.getByRole("button", { name: "Outside the glass" });
  await outside.click();
  await page.waitForTimeout(800);
  check("Outside the glass is now set", await outside.getAttribute("aria-pressed") === "true");
  const api = (p: string, slug?: string) => page.evaluate(async ([u, sl]) => { const r = await fetch(u!, { headers: sl ? { "x-partner-account": sl } : {} }); try { return await r.json(); } catch { return {}; } }, [p, slug ?? ""] as [string, string]);
  const after = await api(`/api/dutch-miller/accounts/${g.account.id}/group-settings`);
  check("the server holds it", after.placement?.set === true && after.placement?.value === "outside",
    JSON.stringify(after.placement));
  const entBody = await api("/api/dutch-miller/settings/placement", "ui-ent");
  check("the entity follows it (source group)",
    entBody.placement === "outside" && entBody.source === "group", JSON.stringify(entBody));

  await gs.getByRole("textbox", { name: "Why partner access is paused" }).fill("Test pause");
  await gs.getByRole("button", { name: "Pause" }).click();
  await page.waitForTimeout(800);
  const paused = await api(`/api/dutch-miller/accounts/${g.account.id}/group-settings`);
  check("pausing partner access is held", paused.access?.set === true && paused.access?.active === false,
    JSON.stringify(paused.access));

  for (const btn of await gs.getByRole("button", { name: "Clear" }).all()) {
    await btn.click();
    await page.waitForTimeout(500);
  }
  const cleared = await api(`/api/dutch-miller/accounts/${g.account.id}/group-settings`);
  check("Clear puts both back on the default",
    cleared.placement?.set === false && cleared.access?.set === false, JSON.stringify(cleared));

  console.log("\n4. No console errors");
  check("none", errors.length === 0, errors.slice(0, 3).join(" | "));
} finally {
  await browser.close().catch(() => undefined);
  server?.kill();
  for (const m of emails) {
    await forgetAccountAccess(m).catch(() => undefined);
    await db().query("DELETE FROM dm_account_access WHERE email = $1", [m]).catch(() => undefined);
    await db().query("DELETE FROM dm_users WHERE email = $1", [m]).catch(() => undefined);
  }
  await db().query("DELETE FROM dm_settings WHERE account_id = ANY($1)", [ids]).catch(() => undefined);
  await db().query("DELETE FROM dm_audit WHERE account_id = ANY($1)", [ids]).catch(() => undefined);
  await db().query("DELETE FROM dm_accounts WHERE id = ANY($1)", [ids]).catch(() => undefined);
  console.log(failures === 0 ? "\nPASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}
