import type { NextFunction, Request, Response } from "express";
import { audit, requestMeta } from "./dutch-miller/audit.js";

/**
 * A per-origin limit on the dealer sign-in door.
 *
 * The lockout in `audit.ts` is per EMAIL ADDRESS: it stops somebody
 * guessing at one vendor's inbox. It does nothing about one origin
 * working through a list of addresses, which is what a bot does, and
 * detection only RAISES that after four different addresses. This is
 * the part that actually slows it down.
 *
 * In memory, on purpose. This is one Reserved VM, a restart clears
 * only a ten-minute window, and a database round trip on every
 * unauthenticated request is a cost an attacker would be paying us to
 * incur. If it is ever scaled out, move this to the database.
 *
 * Two limits to know about:
 *
 *   The address is the first hop of X-Forwarded-For, which is what the
 *   audit trail records too. Anything in front of the platform's proxy
 *   can put what it likes there, so a bot that rotates the header
 *   slips past the per-origin number. The platform-wide number below is
 *   what still stops it, at the cost that a determined flood can use it
 *   up and make real vendors wait ten minutes. That is the trade, and
 *   it is the reason to put Cloudflare in front: its limits count the
 *   real connection.
 *
 *   A dealership is one office behind one address, so the per-origin
 *   numbers are generous. They are set to stop a script, not a crowd of
 *   colleagues signing in at nine.
 */

type Hit = { n: number; resetAt: number };

export type Take = { ok: boolean; retryAfterSec: number; justTripped: boolean };

export function createLimiter(opts: { windowMs: number; max: number }) {
  const hits = new Map<string, Hit>();
  return {
    take(key: string, now: number = Date.now()): Take {
      // Sweep lazily so the map cannot grow without bound under a flood
      // of distinct keys, which is exactly what a rotating header makes.
      if (hits.size > 5000) {
        for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
        if (hits.size > 20000) hits.clear();
      }
      let h = hits.get(key);
      if (!h || h.resetAt <= now) {
        h = { n: 0, resetAt: now + opts.windowMs };
        hits.set(key, h);
      }
      h.n += 1;
      const retryAfterSec = Math.max(1, Math.ceil((h.resetAt - now) / 1000));
      return { ok: h.n <= opts.max, retryAfterSec, justTripped: h.n === opts.max + 1 };
    },
    reset(): void { hits.clear(); },
    size(): number { return hits.size; },
  };
}

export const DOOR_LIMITS = {
  windowMs: 10 * 60_000,
  /** Everything at the door, per origin. A normal sign-in is about five calls. */
  perOrigin: 40,
  /** Asking for a link, per origin. Each one can send an email. */
  requestPerOrigin: 10,
  /** Asking for a link, the whole platform. The backstop for a rotating header. */
  requestPlatform: 120,
} as const;

const anyCall = createLimiter({ windowMs: DOOR_LIMITS.windowMs, max: DOOR_LIMITS.perOrigin });
const requestCall = createLimiter({ windowMs: DOOR_LIMITS.windowMs, max: DOOR_LIMITS.requestPerOrigin });
const platformCall = createLimiter({ windowMs: DOOR_LIMITS.windowMs, max: DOOR_LIMITS.requestPlatform });

/** For the tests, which must not inherit each other's counts. */
export function resetDoorLimits(): void {
  anyCall.reset();
  requestCall.reset();
  platformCall.reset();
}

export function doorLimit(req: Request, res: Response, next: NextFunction): void {
  // The sign-in page asks this on every load, and it reveals nothing.
  if (req.method === "GET" && req.path === "/config") { next(); return; }

  const meta = requestMeta(req as never);
  const ip = meta.ip || "unknown";
  const asking = req.method === "POST" && (req.path === "/login" || req.path === "/forgot");

  const checks: { name: string; take: Take; max: number }[] = [
    { name: "door", take: anyCall.take(ip), max: DOOR_LIMITS.perOrigin },
  ];
  if (asking) {
    checks.push({ name: "link request", take: requestCall.take(ip), max: DOOR_LIMITS.requestPerOrigin });
    checks.push({ name: "platform-wide link request", take: platformCall.take("*"), max: DOOR_LIMITS.requestPlatform });
  }

  const over = checks.find((c) => !c.take.ok);
  if (!over) { next(); return; }

  // Recorded once per window per limit, not once per refused request:
  // a bot sending a thousand would otherwise fill the trail with itself.
  if (over.take.justTripped) {
    void audit({
      action: "ratelimit.ip",
      app: "dutch-miller",
      ...meta,
      detail: `${over.name} limit of ${over.max} in ${DOOR_LIMITS.windowMs / 60_000} minutes`,
    });
  }
  res.setHeader("Retry-After", String(over.take.retryAfterSec));
  res.status(429).json({
    error: `Too many requests. Try again in ${Math.max(1, Math.ceil(over.take.retryAfterSec / 60))} minutes.`,
  });
}
