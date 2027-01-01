/**
 * The Documents page in a browser.
 *
 *   pnpm run build
 *   pnpm exec tsx scripts/test-documents-ui.ts      (needs DATABASE_URL)
 *
 * Claims about the SCREEN the HTTP suite cannot see: the rail offers
 * Documents, a file DROPPED on the zone (not only picked) is uploaded
 * under the name that was typed, it is listed, Archive asks for a reason
 * and moves it to Archived, Restore brings it back, and nothing logs a
 * console error.
 */
import { chromium } from "playwright";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

const OWNER = "owner@example.test";
process.env.SESSION_SECRET ||= "test-secret-at-least-32-characters-long";
process.env.STAFF_DOMAINS = "example.test";
process.env.DM_SUPER_ADMINS = OWNER;
process.env.DUTCH_MILLER_ALLOWED = OWNER;
process.env.AUTH_ALLOWED = "example.test";

let failures = 0;
const check = (what: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail ? ` — ${detail}` : ""}`);
};

const PORT = 5614;
const payload = Buffer.from(JSON.stringify({
  id: OWNER, email: OWNER, name: OWNER, exp: Date.now() + 3_600_000, via: "microsoft",
})).toString("base64url");
const mac = crypto.createHmac("sha256", process.env.SESSION_SECRET!)
  .update(payload).digest("base64url");

const { createAccount } = await import("../server/dutch-miller/accounts.js");
const { db } = await import("../server/db.js");

const ids: string[] = [];
let server: ReturnType<typeof spawn> | null = null;
const browser = await chromium.launch();

try {
  const a = await createAccount({ name: "Docs UI Site", slug: "docs-ui" }, OWNER);
  if (!a.ok) throw new Error("account");
  ids.push(a.account.id);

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

  const sec = await fetch(`http://127.0.0.1:${PORT}/.well-known/security.txt`);
  const secText = await sec.text();
  check("security.txt is served as plain text, not the app page",
    sec.status === 200 && /^text\/plain/.test(sec.headers.get("content-type") ?? "")
    && secText.includes(`Contact: mailto:${OWNER}`) && /Expires: \d{4}-/.test(secText), secText.slice(0, 80));

  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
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

  console.log("\n1. The rail offers Documents");
  await page.goto(`http://127.0.0.1:${PORT}/docs-ui#/member-signups/review`,
    { waitUntil: "networkidle" });
  await page.waitForTimeout(1200);
  const link = page.getByRole("button", { name: /^Documents$/ })
    .or(page.getByRole("link", { name: /^Documents$/ }));
  check("a Documents button is in the rail", await link.count() > 0);
  await link.first().click();
  await page.waitForTimeout(800);
  check("it opens the page", await page.getByTestId("dm-documents").count() === 1);

  console.log("\n2. Drop a file, name it, upload it");
  const dt = await page.evaluateHandle(() => {
    const d = new DataTransfer();
    d.items.add(new File(["%PDF-1.4 ui contract"], "scan0042.pdf", { type: "application/pdf" }));
    return d;
  });
  await page.getByTestId("dm-documents-drop").dispatchEvent("drop", { dataTransfer: dt });
  await page.waitForTimeout(400);
  check("the dropped file is shown before sending",
    (await page.locator("body").innerText()).includes("scan0042.pdf"));
  await page.getByLabel("Name in the system").fill("Contract");
  await page.getByRole("button", { name: /^Upload file$/ }).click();
  await page.waitForTimeout(1200);
  const rows = page.getByTestId("dm-document-row");
  check("it is listed under the typed name", await rows.count() === 1
    && (await rows.first().innerText()).includes("Contract"));
  check("…with its filename beside it", (await rows.first().innerText()).includes("scan0042.pdf"));

  console.log("\n3. Picking works too, and a blank name falls back");
  await page.getByTestId("dm-documents-input").setInputFiles({
    name: "W9 form.docx", mimeType: "application/octet-stream", buffer: Buffer.from("PK docx"),
  });
  await page.getByRole("button", { name: /^Upload file$/ }).click();
  await page.waitForTimeout(1200);
  check("two files are listed", await rows.count() === 2);
  check("the unnamed one took its filename",
    (await page.locator("body").innerText()).includes("W9 form"));

  console.log("\n4. A refused type says why");
  await page.getByTestId("dm-documents-input").setInputFiles({
    name: "run.exe", mimeType: "application/octet-stream", buffer: Buffer.from("MZ"),
  });
  await page.getByRole("button", { name: /^Upload file$/ }).click();
  await page.waitForTimeout(800);
  check("an error is shown",
    (await page.getByRole("alert").innerText()).includes("cannot be uploaded"));
  await page.getByRole("button", { name: "Clear" }).click();

  console.log("\n5. Archive asks for a reason and moves it; Restore brings it back");
  await page.getByRole("button", { name: "Archive Contract" }).click();
  const go = page.getByRole("button", { name: "Archive file" });
  check("the button waits for a reason", await go.isDisabled());
  await page.getByLabel("Reason for archiving").fill("Replaced by a new contract");
  await go.click();
  await page.waitForTimeout(1000);
  check("it leaves the list", await rows.count() === 1);
  await page.getByRole("button", { name: /^Archived \(1\)/ }).click();
  await page.waitForTimeout(800);
  check("it is under Archived with its reason",
    (await page.locator("body").innerText()).includes("Replaced by a new contract"));
  await page.getByRole("button", { name: "Restore Contract" }).click();
  await page.waitForTimeout(800);
  await page.getByRole("button", { name: /^Files$/ }).click();
  await page.waitForTimeout(800);
  check("it is back in the list", await rows.count() === 2);

  console.log("\n6. The console stayed clean");
  // Step 4 uploads a .exe on purpose; the browser logs that one 400 itself.
  const real = errors.filter((e) => !/status of 400/.test(e));
  check("no console errors besides the one refused upload",
    real.length === 0 && errors.length - real.length <= 1, errors.slice(0, 3).join(" | "));
} finally {
  server?.kill();
  await browser.close();
  await db().query("DELETE FROM dm_documents WHERE account_id = ANY($1)", [ids]).catch(() => undefined);
  await db().query("DELETE FROM dm_audit WHERE account_id = ANY($1) OR resource = ANY($1)", [ids]).catch(() => undefined);
  await db().query("DELETE FROM dm_accounts WHERE id = ANY($1)", [ids]).catch(() => undefined);
  console.log(failures === 0 ? "\nALL PASSED" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}
