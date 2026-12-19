/**
 * Browser pass over the signed-out sign-in page (the Mission Control look).
 *
 * Boots dist/server.js with sign-in configured, opens "/" signed out at a
 * desktop and a phone width, and checks: the card and the MOJO Car Wash
 * Partners wording render, Mission Control's tagline is NOT there, every
 * image loads, no console errors, and "Sign in with email" actually opens the folded form
 * to the dealer code page, and the code screens behave (it used to change the URL and do nothing).
 *
 * Needs `pnpm run build` first, DATABASE_URL and SESSION_SECRET.
 */
import { spawn } from "node:child_process";
import { chromium } from "playwright";

const port = 5731;
const base = `http://127.0.0.1:${port}`;
const env: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: "production", PORT: String(port) };
// Any non-empty values make the server report sign-in as configured.
env["AZURE_TENANT_ID"] = env["AZURE_TENANT_ID"] || "test-tenant";
env["AZURE_CLIENT_ID"] = env["AZURE_CLIENT_ID"] || "test-app";
env["AZURE_CLIENT_SECRET"] = env["AZURE_CLIENT_SECRET"] || "test-secret";

const srv = spawn("node", ["dist/server.js"], { env, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
srv.stdout.on("data", (d) => (log += d));
srv.stderr.on("data", (d) => (log += d));

const fails: string[] = [];
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) fails.push(what);
};

async function main() {
  for (let i = 0; i < 60; i++) {
    try { await fetch(`${base}/api/auth/user`); break; } catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  const browser = await chromium.launch();
  try {
    for (const [w, h] of [[1568, 900], [420, 900]] as const) {
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      const errs: string[] = [];
      page.on("console", (m) => { if (m.type() === "error" && !/fonts\.g|status of 4\d\d/.test(m.text())) errs.push(m.text()); });
      page.on("pageerror", (e) => errs.push(String(e)));
      const bad: string[] = [];
      page.on("response", (r) => { // The wrong code typed on purpose is a 400, and is the point.
        if (r.url().startsWith(base) && r.status() >= 400 && !r.url().includes("/api/dm-auth/")) bad.push(`${r.status()} ${r.url()}`); });

      await page.goto(`${base}/`, { waitUntil: "networkidle" });
      await page.getByText("Sign in to your account").waitFor();
      check(await page.getByRole("heading", { name: "MOJO Car Wash Partners" }).isVisible(), `${w}px: card heading`);
      check(await page.locator("span", { hasText: /^MOJO Car Wash Partners$/ }).count() === 1, `${w}px: pill above headline`);
      check(await page.getByRole("heading", { name: /MOJO\s*FAMILY\s*OF BRANDS/ }).isVisible(), `${w}px: MOJO FAMILY OF BRANDS headline`);
      check(await page.getByText("Real-time operations").count() === 0, `${w}px: Mission Control tagline removed`);
      if (w > 640) {
        check(await page.getByText("MOJO Car Wash Partners · 155 Sites · 18 Brands").isVisible(), `${w}px: top-right corner text`);
      }
      const href = await page.getByRole("link", { name: "Sign in with Microsoft" }).getAttribute("href");
      check(!!href && href.startsWith("/api/login?returnTo="), `${w}px: Microsoft button points at /api/login`);
      check(await page.$$eval("img", (is) => is.every((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0)), `${w}px: every image loads`);
      // Folded by default, like Mission Control: only the link shows.
      check(await page.getByLabel("Email").count() === 0 && await page.getByLabel("Password").count() === 0, `${w}px: email form is folded away at first`);
      await page.screenshot({ path: `/tmp/signin-${w}.png`, fullPage: true });
      await page.getByRole("button", { name: "Sign in with email" }).click();
      await page.getByLabel("Email").waitFor();
      check(await page.getByLabel("Password").isVisible() && await page.getByRole("button", { name: "Sign in with email" }).count() === 0, `${w}px: clicking Sign in with email opens the form`);

      if (w > 640) {
        // The email door is on the SAME card as Microsoft, like Mission
        // Control's email and password fields: no separate page.
        check(await page.getByRole("link", { name: "Sign in with Microsoft" }).isVisible()
          && await page.getByLabel("Email").isVisible()
          && await page.getByLabel("Password").isVisible(), "email and password sit under the Microsoft button");
        check(await page.getByRole("link", { name: "Forgot password?" }).isVisible(), "Forgot password? is on the card");
        check(await page.getByRole("button", { name: "Sign In" }).isDisabled(), "Sign In waits for both fields");
        await page.screenshot({ path: "/tmp/signin-email.png" });

        // A wrong password: one message, and still on the card.
        await page.getByLabel("Email").fill("nobody-here@example.invalid");
        await page.getByLabel("Password").fill("not the right one at all");
        await page.getByRole("button", { name: "Sign In" }).click();
        await page.getByRole("alert").waitFor();
        check((await page.getByRole("alert").innerText()).includes("email or password is not right"),
          "a wrong password says so in one sentence");
        check(!page.url().includes("verify"), "…and does not move on");

        // Step two, the emailed code. The real server will not park a
        // sign-in for an address that failed the password (that is the
        // point), so the code screen is shown with the answers stubbed.
        await page.route("**/api/dm-auth/login", (r) => r.fulfill({ json: { sent: true } }));
        await page.route("**/api/dm-auth/pending", (r) => r.fulfill({ json: { email: "dealer@example.invalid", kind: "login" } }));
        await page.getByRole("button", { name: "Sign In" }).click();
        await page.getByText("Check your email").waitFor();
        check(page.url().endsWith("#/verify"), "a right password goes on to #/verify");
        check(await page.getByText("Didn't receive a code?").isVisible(), "standard resend wording is there");
        check(await page.getByText(/Your password was right/).isVisible()
          && await page.getByText("15 minutes").first().isVisible(), "the code screen names the 15 minutes");
        check(await page.getByRole("button", { name: /Resend code in \d+s/ }).isDisabled(),
          "resend counts down before it can be pressed");
        check(await page.getByRole("button", { name: "Sign in" }).isDisabled(), "Sign in waits for six digits");
        await page.getByLabel("6-digit code").fill("12ab3456789");
        check(await page.getByLabel("6-digit code").inputValue() === "123456", "only six digits are kept");
        await page.getByRole("button", { name: "Sign in" }).click();
        await page.getByRole("alert").waitFor();
        check(await page.getByText("Check your email").isVisible(), "a refused code stays on the code screen");
        await page.screenshot({ path: "/tmp/signin-code.png" });
        await page.unroute("**/api/dm-auth/login");
        await page.unroute("**/api/dm-auth/pending");

        // Forgot password.
        await page.context().clearCookies();
        await page.goto(`${base}/#/forgot`);
        await page.reload({ waitUntil: "networkidle" });
        await page.getByText("Forgot your password?").waitFor();
        await page.getByLabel("Email").fill("nobody-here@example.invalid");
        await page.getByRole("button", { name: "Send reset code" }).click();
        await page.getByText("Check your email").waitFor();
        check(page.url().endsWith("#/reset"), "Forgot password goes on to #/reset");
        check(await page.getByLabel("New password").isVisible() && await page.getByLabel("6-digit code").isVisible(),
          "the reset screen asks for the code and a new password");
        await page.screenshot({ path: "/tmp/signin-reset.png" });
        await page.context().clearCookies();
        await page.goto(`${base}/#/reset`);
        await page.reload({ waitUntil: "networkidle" });
        await page.getByText("That sign-in has expired").waitFor();
        check(true, "no reset in progress shows the expired screen");
        await page.goto(`${base}/#/continue`);
        await page.waitForTimeout(600);
        const fold = page.getByRole("button", { name: "Sign in with email" });
        if (await fold.count()) await fold.click();
        check(page.url().endsWith("#/signin") && await page.getByLabel("Password").isVisible(),
          "the retired link screen goes to the sign-in card");
      }
      check(errs.length === 0, `${w}px: no console errors ${errs.join(" | ")}`);
      check(bad.length === 0, `${w}px: no failed requests ${bad.join(" | ")}`);
      await page.close();
    }
  } finally {
    await browser.close();
    srv.kill();
  }
  if (fails.length) {
    console.log(log.slice(-2000));
    console.log(`\n${fails.length} failed`);
    process.exit(1);
  }
  console.log("\nsign-in UI: all checks pass");
}

main().catch((e) => { console.error(e); srv.kill(); process.exit(1); });
