/**
 * How the built app is SERVED: compression, caching, and the housekeeping
 * that keeps the sign-in tables from growing for ever.
 *
 *   pnpm run build && pnpm exec tsx scripts/test-serving.ts
 *
 * Needs a build and DATABASE_URL. The failures here are quiet ones: the app
 * works either way, only slower or fatter, so nobody notices until a phone
 * on a bad connection does.
 */
import { spawn } from "node:child_process";
import express from "express";
import compression from "compression";
import type { AddressInfo } from "node:net";

process.env.SESSION_SECRET ||= "test-secret-at-least-32-characters-long";

let failures = 0;
const check = (what: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail ? ` — ${detail}` : ""}`);
};

const port = 5732;
const base = `http://127.0.0.1:${port}`;
const srv = spawn("node", ["dist/server.js"], {
  env: { ...process.env, NODE_ENV: "production", PORT: String(port) },
  stdio: ["ignore", "pipe", "pipe"],
});
try {
  for (let i = 0; i < 60; i++) {
    try { await fetch(`${base}/api/auth/user`); break; } catch { await new Promise((r) => setTimeout(r, 500)); }
  }

  console.log("1. The page and its files");
  const idx = await fetch(`${base}/`, { headers: { "accept-encoding": "gzip" } });
  const html = await idx.text();
  check("index.html is never cached", idx.headers.get("cache-control") === "no-cache", String(idx.headers.get("cache-control")));
  const asset = html.match(/\/assets\/[A-Za-z0-9._-]+\.js/)?.[0] ?? "";
  check("it points at a built script", asset !== "");
  const js = await fetch(`${base}${asset}`, { headers: { "accept-encoding": "gzip" } });
  await js.arrayBuffer();
  check("the script is compressed", js.headers.get("content-encoding") === "gzip", String(js.headers.get("content-encoding")));
  const cc = js.headers.get("cache-control") ?? "";
  check("…and kept for a year, immutable", /max-age=31536000/.test(cc) && /immutable/.test(cc), cc);
  const css = html.match(/\/assets\/[A-Za-z0-9._-]+\.css/)?.[0] ?? "";
  const cssRes = await fetch(`${base}${css}`, { headers: { "accept-encoding": "gzip" } });
  check("the stylesheet is compressed", cssRes.headers.get("content-encoding") === "gzip");
  const plain = await fetch(`${base}${asset}`, { headers: { "accept-encoding": "identity" } });
  check("a client that cannot decode gets it plain", plain.headers.get("content-encoding") === null);

  console.log("\n2. The sign-in page no longer pays for the signed-in app");
  const entry = (await plain.arrayBuffer()).byteLength;
  check("the first script is under 300 KB uncompressed", entry < 300_000, `${Math.round(entry / 1024)} KB`);

  console.log("\n3. The live-update stream is never buffered by compression");
  const app = express();
  app.use(compression());
  app.get("/sse", (_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform" });
    res.write("retry: 3000\n\n");
    setTimeout(() => res.end(), 50);
  });
  const s2 = app.listen(0);
  await new Promise<void>((d) => s2.once("listening", () => d()));
  const r2 = await fetch(`http://127.0.0.1:${(s2.address() as AddressInfo).port}/sse`, { headers: { "accept-encoding": "gzip" } });
  check("an event stream is not compressed", r2.headers.get("content-encoding") === null);
  await r2.text();
  s2.close();

  console.log("\n4. Housekeeping");
  if (process.env.DATABASE_URL) {
    const { db } = await import("../server/db.js");
    const { purgeOldTokens, issueToken } = await import("../server/dutch-miller/invites.js");
    const who = "serving-test";
    try {
      await issueToken({ email: who, kind: "invite", bindBrowser: false });
      await db().query(
        `INSERT INTO dm_login_tokens (id, token_hash, email, kind, expires_at)
         VALUES (gen_random_uuid(), 'serving-old', $1, 'login', now() - interval '60 days')`, [who]);
      const n = await purgeOldTokens();
      check("sweeping removes links expired long ago", n >= 1, String(n));
      const left = await db().query<{ n: string }>(
        "SELECT count(*) AS n FROM dm_login_tokens WHERE email = $1", [who]);
      check("…and leaves a live one alone", left.rows[0]?.n === "1", left.rows[0]?.n);
    } finally {
      await db().query("DELETE FROM dm_login_tokens WHERE email = $1", [who]).catch(() => {});
      await db().end().catch(() => {});
    }
  } else {
    console.log("  skip: no DATABASE_URL");
  }
} finally {
  srv.kill();
}
console.log(failures === 0 ? "\nPASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
