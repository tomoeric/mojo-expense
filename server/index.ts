import express from "express";
import cookieParser from "cookie-parser";
import compression from "compression";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { env, databaseHost, databaseUrlSource } from "./env.js";
import { allowListSize, authMiddleware, authRouter, isAuthConfigured, requireApp } from "./auth/index.js";
import { dutchMillerAssignedSize } from "./auth/apps.js";
import { dutchMillerRouter } from "./dutch-miller/routes.js";
import { dealerAuthRouter } from "./dutch-miller/dealer-auth.js";
import { startReminders } from "./dutch-miller/reminders.js";
import { viewAsMiddleware } from "./auth/view-as.js";
import { ensureSchema, isDbConfigured } from "./db.js";
import { securityHeaders } from "./security-headers.js";
import { doorLimit } from "./door-limit.js";
import { startConcernAlerts } from "./dutch-miller/concern-alerts.js";
import { purgeOldTokens } from "./dutch-miller/invites.js";

const here = path.dirname(fileURLToPath(import.meta.url));

const app = express();
app.disable("x-powered-by");
// Browser-side defences. Production only: Vite's dev server needs inline
// script and a hot-reload socket that this policy would refuse.
if (env.isProd) app.use(securityHeaders);
// Gzip/brotli-less compression for text. The platform proxy does not do it
// for us (the 546 KB bundle went out at full size), and the dealer on a
// phone is the one who pays. The live-update stream sets `no-transform`,
// which this middleware honours, so it is never buffered.
app.use(compression());
// RFC 9116. An explicit route, because express.static ignores dot-directories
// and the catch-all below would answer this path with the app's index page.
// The expiry is computed, so the file never goes stale while the app runs.
app.get("/.well-known/security.txt", (_req, res) => {
  const expires = new Date(Date.now() + 180 * 24 * 3600 * 1000).toISOString();
  // SECURITY_CONTACT, else the first pinned account administrator. No address
  // is written into the code; with neither set there is nobody to name, so
  // the path answers 404 rather than publishing a contact nobody chose.
  const contact = (process.env.SECURITY_CONTACT
    ?? (process.env.DM_SUPER_ADMINS ?? "").split(/[,;\s]+/)[0] ?? "").trim();
  if (!contact) { res.status(404).type("text/plain").send("Not found\n"); return; }
  res.type("text/plain; charset=utf-8").send(
    `Contact: mailto:${contact}\n`
    + `Expires: ${expires}\nPreferred-Languages: en\n`);
});
// JSON parsing must not touch the two raw-body uploads: an RFID file and a
// proof-of-business document are not JSON, and the raw parser downstream
// needs the body untouched.
app.use((req, res, next) =>
  req.path === "/api/dutch-miller/rfid/upload"
  || req.path === "/api/dutch-miller/signups/bulk/check"
  || req.path === "/api/dutch-miller/business/document"
  // A Documents upload is the file itself. Only the POST to exactly this
  // path; the archive and restore calls under it are ordinary JSON.
  || (req.method === "POST" && req.path === "/api/dutch-miller/documents")
    ? next()
    : express.json({ limit: "1mb" })(req, res, next),
);
app.use(cookieParser());
// Populates req.user from the session cookie before anything reads it.
app.use(authMiddleware);
// After the identity is read and before anything uses it. Swaps req.user for
// an admin who is looking through somebody else's eyes, and refuses every
// write while they are.
app.use(viewAsMiddleware);
app.use("/api", authRouter);

// The dealer door, deliberately OUTSIDE every guard below: nobody using
// it is signed in yet. It does its own rate limiting and refuses anything
// an administrator has not already invited.
app.use("/api/dm-auth", doorLimit, dealerAuthRouter);
app.use("/api/dutch-miller", requireApp(), dutchMillerRouter);

// Anything left under /api is a genuine 404. Without this it falls through to
// the SPA catch-all below and a mistyped endpoint answers 200 with HTML, which
// surfaces on the client as an unintelligible JSON parse error.
app.use("/api", (_req, res) => {
  res.status(404).json({ error: "No such endpoint" });
});

if (env.isProd) {
  // The bundled server sits in dist/, next to the Vite output in dist/public.
  const staticDir = path.resolve(here, "public");
  // Built files carry a content hash in their name, so a given URL never
  // changes and can be kept for a year. index.html is the one file that
  // points at them and must be re-checked every time.
  app.use(express.static(staticDir, {
    setHeaders(res, file) {
      if (file.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      } else {
        res.setHeader("Cache-Control", "no-cache");
      }
    },
  }));
  app.get("*splat", (_req, res) => res.sendFile(path.join(staticDir, "index.html")));
} else {
  // One process, one port in dev: Vite runs as Express middleware so the API
  // and the client share an origin and there is no proxy to keep in sync.
  const { createServer } = await import("vite");
  const vite = await createServer({
    root: path.resolve(here, ".."),
    server: { middlewareMode: true },
    appType: "custom",
  });
  app.use(vite.middlewares);
  app.get("*splat", async (req, res, next) => {
    try {
      const template = fs.readFileSync(path.resolve(here, "..", "index.html"), "utf8");
      res.status(200).set({ "content-type": "text/html" }).end(await vite.transformIndexHtml(req.originalUrl, template));
    } catch (err) {
      next(err);
    }
  });
}

// A stray rejected promise would otherwise take the whole process down, and
// with it the in-memory live-update connections and rate-limit counters.
// Log it and carry on; nothing here is safe to continue after a genuinely
// corrupt state, which is what an uncaught EXCEPTION means, so that one
// still exits and lets the platform restart a clean process.
process.on("unhandledRejection", (reason) => {
  console.error("unhandled rejection:", reason);
});

// 0.0.0.0 so Replit's router can reach the process.
app.listen(env.port, "0.0.0.0", () => {
  console.log(`MOJO Partners listening on :${env.port} (${env.isProd ? "production" : "development"})`);
  console.log(`Microsoft sign-in: ${isAuthConfigured() ? "configured" : "NOT configured"}`);
  if (isDbConfigured()) {
    // Name the source and host so a wrong-database mix-up is visible at a
    // glance rather than showing up as mysteriously empty data.
    console.log(`Database: ${databaseHost()} (from ${databaseUrlSource()})`);
    // Create the tables on boot; the app still serves if this fails so the
    // error is visible in the UI rather than only in a crash loop.
    ensureSchema()
      .then(() => {
        // Dutch Miller's own clock: the reminder about signups nobody
        // at MOJO has finished with.
        startReminders();
        // Emails the administrators when a security concern appears,
        // because nobody watches the Security page around the clock.
        startConcernAlerts();
        // Spent and expired sign-in links were never swept, so the table
        // only ever grew. Once at boot and then daily; failures are logged
        // and never stop anything.
        const sweep = () => void purgeOldTokens().catch((e: unknown) => console.error("token sweep failed:", e));
        sweep();
        setInterval(sweep, 24 * 60 * 60 * 1000).unref();
      })
      .catch((err: unknown) => console.error("schema bootstrap failed:", err));
  } else {
    console.log("No database configured (NEON_DATABASE_URL / EXTERNAL_DATABASE_URL / DATABASE_URL) — the app has no store.");
  }
  const allowed = allowListSize();
  console.log(
    allowed > 0
      ? `AUTH_ALLOWED: ${allowed} entr${allowed === 1 ? "y" : "ies"}`
      : "AUTH_ALLOWED: not set — anyone in the tenant may sign in",
  );
  // Count only, never the addresses. The usual failure is a secret that
  // did not take effect, and a count answers that without printing a
  // staff list into a log.
  console.log(`MOJO Partners: ${dutchMillerAssignedSize()} assigned`);
});
