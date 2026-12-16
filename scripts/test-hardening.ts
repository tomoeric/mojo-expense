/**
 * Browser-side headers, the sign-in door's per-origin limit, and the
 * emailed security concerns.
 *
 *   pnpm exec tsx scripts/test-hardening.ts
 *
 * Needs DATABASE_URL. The failure to guard against in every part is the
 * QUIET one: a header that is simply not sent, a limit that counts but
 * never refuses, an alert that is claimed and then never sent, or one
 * that arrives every ten minutes until somebody turns it off.
 */
import { CSP, securityHeaders } from "../server/security-headers.js";
import { DOOR_LIMITS, createLimiter, doorLimit, resetDoorLimits } from "../server/door-limit.js";
import { audit } from "../server/dutch-miller/audit.js";
import { concerns } from "../server/dutch-miller/detect.js";
import { SUSPICIOUS, metaFor } from "../server/dutch-miller/event-catalog.js";
import {
  MIN_SEVERITY, alertMessage, alertRecipients, claimConcern, runConcernAlerts,
} from "../server/dutch-miller/concern-alerts.js";
import { db } from "../server/db.js";

let failures = 0;
const check = (what: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail ? ` — ${detail}` : ""}`);
};

type FakeRes = {
  headers: Record<string, string>; status: number; body: unknown;
  setHeader(k: string, v: string): void; statusCode?: number;
  status_(n: number): FakeRes; json(b: unknown): void;
};
const fakeRes = (): FakeRes & { status: (n: number) => FakeRes } => {
  const r = {
    headers: {} as Record<string, string>, code: 200, body: undefined as unknown,
    setHeader(k: string, v: string) { r.headers[k.toLowerCase()] = v; },
    status(n: number) { r.code = n; return r as never; },
    json(b: unknown) { r.body = b; },
  };
  return r as never;
};
const fakeReq = (method: string, path: string, ip: string) => ({
  method, path,
  headers: { "x-forwarded-for": ip, "user-agent": "test" },
  socket: { remoteAddress: "10.0.0.1" },
}) as never;

/** Run the door middleware once; true when it let the request through. */
const door = (method: string, path: string, ip: string) => {
  const res = fakeRes() as never as ReturnType<typeof fakeRes> & { code: number; body: unknown };
  let passed = false;
  doorLimit(fakeReq(method, path, ip), res as never, () => { passed = true; });
  return { passed, code: (res as never as { code: number }).code, headers: res.headers, body: res.body };
};

const IP = "203.0.113.77";
const IPS = ["203.0.113.77", "203.0.113.78", "203.0.113.79"];

try {
  console.log("1. Security headers");
  {
    const res = fakeRes();
    let next = false;
    securityHeaders({ path: "/api/dm-auth/request" } as never, res as never, () => { next = true; });
    check("calls next", next);
    check("CSP is sent", res.headers["content-security-policy"] === CSP);
    check("scripts only from this origin, never inline",
      /script-src 'self'(;|$)/.test(CSP) && !/script-src[^;]*unsafe/.test(CSP));
    check("nobody else may frame the app", /frame-ancestors 'self'/.test(CSP));
    check("the page can only connect back to this server", /connect-src 'self'(;|$)/.test(CSP));
    check("no plug-ins at all", /object-src 'none'/.test(CSP));
    check("sniffing is off", res.headers["x-content-type-options"] === "nosniff");
    check("legacy frame header is set", res.headers["x-frame-options"] === "SAMEORIGIN");
    check("HSTS is set, without includeSubDomains or preload",
      /^max-age=\d+$/.test(res.headers["strict-transport-security"] ?? ""));
    check("referrer is limited", Boolean(res.headers["referrer-policy"]));
    check("sign-in answers are uncacheable", res.headers["cache-control"] === "no-store");

    for (const p of ["/api/dutch-miller/signups", "/api/auth/user"]) {
      const r = fakeRes();
      securityHeaders({ path: p } as never, r as never, () => {});
      check(`records and session are uncacheable: ${p}`, r.headers["cache-control"] === "no-store");
    }
    const img = fakeRes();
    securityHeaders({ path: "/api/receipt-image/abc" } as never, img as never, () => {});
    check("receipt images are left cacheable", img.headers["cache-control"] === undefined);
    const look = fakeRes();
    securityHeaders({ path: "/api/dm-authx" } as never, look as never, () => {});
    check("a look-alike prefix does not match", look.headers["cache-control"] === undefined);
  }

  console.log("2. The limiter itself");
  {
    const l = createLimiter({ windowMs: 1000, max: 3 });
    const t0 = 1_000_000;
    const a = [1, 2, 3, 4, 5].map(() => l.take("k", t0));
    check("allows exactly max", a.slice(0, 3).every((x) => x.ok));
    check("refuses after max", !a[3]!.ok && !a[4]!.ok);
    check("reports the trip exactly once", a.filter((x) => x.justTripped).length === 1);
    check("another key is unaffected", l.take("other", t0).ok);
    check("the window expires", l.take("k", t0 + 1001).ok);
    const big = createLimiter({ windowMs: 1000, max: 1 });
    for (let i = 0; i < 30000; i++) big.take(`spoof-${i}`, t0);
    check("distinct keys cannot grow it without bound", big.size() <= 20001, `${big.size()}`);
  }

  console.log("3. The sign-in door");
  {
    resetDoorLimits();
    let free = 0;
    for (let i = 0; i < 200; i++) if (door("GET", "/config", IP).passed) free++;
    check("the config probe is never limited", free === 200);

    let allowed = 0;
    for (let i = 0; i < DOOR_LIMITS.requestPerOrigin; i++) {
      if (door("POST", "/request", IP).passed) allowed++;
    }
    check(`${DOOR_LIMITS.requestPerOrigin} link requests from one origin are allowed`,
      allowed === DOOR_LIMITS.requestPerOrigin);
    const blocked = door("POST", "/request", IP);
    check("the next one is refused with 429", !blocked.passed && blocked.code === 429);
    check("and says how long to wait", Number(blocked.headers["retry-after"]) > 0);
    check("the message is plain", /Try again in \d+ minutes/.test(String((blocked.body as { error: string }).error)));
    check("another origin is unaffected", door("POST", "/request", IPS[1]!).passed);

    resetDoorLimits();
    let calls = 0;
    for (let i = 0; i < DOOR_LIMITS.perOrigin; i++) if (door("GET", "/pending", IP).passed) calls++;
    check("a normal sign-in is nowhere near the general limit", calls === DOOR_LIMITS.perOrigin);
    check("the general limit refuses a script", !door("GET", "/pending", IP).passed);

    resetDoorLimits();
    let through = 0;
    for (let i = 0; i < DOOR_LIMITS.requestPlatform + 20; i++) {
      // A rotating header: every request claims a different origin.
      if (door("POST", "/request", `198.51.100.${i % 250}.${i}`).passed) through++;
    }
    check("a rotating header is stopped by the platform-wide backstop",
      through === DOOR_LIMITS.requestPlatform, `${through} got through`);
    resetDoorLimits();
  }

  console.log("4. What gets recorded");
  {
    // Section 3 tripped the limit and its audit writes are fire-and-forget,
    // so let them land before clearing, or they arrive after the delete
    // and are counted as this section's.
    await new Promise((r) => { setTimeout(r, 1500); });
    await db().query("DELETE FROM dm_audit WHERE ip = ANY($1::text[])", [IPS]);
    resetDoorLimits();
    for (let i = 0; i < DOOR_LIMITS.requestPerOrigin + 15; i++) door("POST", "/request", IP);
    await new Promise((r) => { setTimeout(r, 400); });
    const rows = await db().query<{ n: string }>(
      "SELECT count(*) AS n FROM dm_audit WHERE action = 'ratelimit.ip' AND ip = $1", [IP]);
    check("one event per trip, not one per refused request", Number(rows.rows[0]!.n) === 1,
      `${rows.rows[0]!.n}`);

    const m = metaFor("ratelimit.ip");
    check("it is a security event", m.category === "security" && m.outcome === "blocked");
    check("it is medium severity", m.severity === "medium");
    check("it appears in the Security log feed", SUSPICIOUS.includes("ratelimit.ip"));
    check("an alert being sent is not a blocked event", !SUSPICIOUS.includes("concern.notified"));
  }

  console.log("5. The concern it raises");
  {
    const has = async (ip: string) =>
      (await concerns()).some((c) => c.key === `ratelimit:${ip}`);
    check("one trip is a busy morning, not a concern", !(await has(IP)));
    await audit({ action: "ratelimit.ip", app: "dutch-miller", ip: IP, detail: "second window" });
    check("coming back after being told to wait is", await has(IP));
    const c = (await concerns()).find((x) => x.key === `ratelimit:${IP}`)!;
    check("it states its threshold and carries a caveat", c.rule.length > 10 && c.caveat.length > 10);
    check("it never calls itself an incident", !/incident|attack|breach/i.test(`${c.title} ${c.rule} ${c.caveat}`));
  }

  console.log("6. Emailing a concern");
  {
    const key = `test:${Date.now()}`;
    check("the first claim wins", (await claimConcern(key)) === true);
    check("a second claim for the same concern is refused", (await claimConcern(key)) === false);

    const key2 = `test2:${Date.now()}`;
    const racers = await Promise.all([1, 2, 3, 4, 5, 6].map(() => claimConcern(key2)));
    check("six overlapping claims: exactly one wins", racers.filter(Boolean).length === 1,
      `${racers.filter(Boolean).length}`);

    await db().query("UPDATE dm_concern_alerts SET last_sent = now() - interval '25 hours' WHERE key = $1", [key]);
    check("it may be sent again after a day", (await claimConcern(key)) === true);
    await db().query("DELETE FROM dm_concern_alerts WHERE key = ANY($1::text[])", [[key, key2]]);

    const msg = alertMessage({
      key: "x", title: "5 <b>refusals</b> for a@b.com", severity: "high",
      rule: "5 or more", observed: "6 refusals", count: 6,
      first: "2026-12-16T12:00:00.000Z", last: "2026-12-16T13:00:00.000Z",
      eventIds: [], caveat: "Also what a locked-out vendor looks like.",
    }, "https://example.test");
    check("subject names the severity and the concern",
      msg.subject.startsWith("[HIGH]") && msg.subject.includes("refusals"));
    check("the body carries the rule, the count and the caveat",
      msg.html.includes("5 or more") && msg.html.includes("6 refusals")
      && msg.html.includes("locked-out vendor"));
    check("markup in a concern is escaped", !msg.html.includes("<b>refusals</b>"));
    check("it says nothing was blocked because of it", /Nothing was blocked/.test(msg.html));
    check("it links to the Security page", msg.html.includes("https://example.test/#/admin/security"));
    check("it only goes out at medium and above", MIN_SEVERITY === "medium");

    const keep = process.env.SECURITY_ALERT_EMAILS;
    process.env.SECURITY_ALERT_EMAILS = " A@x.com ; b@x.com,not-an-address, a@x.com ";
    check("recipients come from SECURITY_ALERT_EMAILS, deduped and strict",
      alertRecipients().join(",") === "a@x.com,b@x.com", alertRecipients().join(","));
    delete process.env.SECURITY_ALERT_EMAILS;
    check("with none set it falls back to the account administrators", alertRecipients().length > 0);
    if (keep !== undefined) process.env.SECURITY_ALERT_EMAILS = keep;

    const run = await runConcernAlerts();
    check("with no mail configured it sends nothing and says why",
      run.sent === 0 && /not configured/.test(run.reason), JSON.stringify(run));
    const claimed = await db().query("SELECT 1 FROM dm_concern_alerts WHERE key = $1", [`ratelimit:${IP}`]);
    check("and does NOT use up the day's claim when it could not send", claimed.rows.length === 0);
  }
} finally {
  await db().query("DELETE FROM dm_audit WHERE ip = ANY($1::text[])", [IPS]).catch(() => {});
  await db().query("DELETE FROM dm_concern_alerts WHERE key LIKE 'test%' OR key LIKE 'ratelimit:203.0.113.%'")
    .catch(() => {});
  await db().end?.().catch?.(() => {});
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
