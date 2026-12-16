import type { NextFunction, Request, Response } from "express";

/**
 * The browser-side half of the defence.
 *
 * Applied in production only: in development Vite serves inline scripts
 * and a hot-reload socket, and a policy that forbids them would break
 * the one place a change is looked at before it ships.
 *
 * What each directive is for, and what it is deliberately NOT:
 *
 *   script-src 'self'      The built app has no inline script, so a
 *                          script somebody manages to inject into a page
 *                          has nowhere to run. This is the directive that
 *                          turns an XSS bug from "takes over the session"
 *                          into "does nothing".
 *   style-src 'unsafe-inline'  React writes style attributes at runtime
 *                          (the arranging canvas sets widths and heights
 *                          that way). Styles cannot run code, so this is
 *                          the one loosening and the cheap one.
 *   frame-ancestors 'self' Nobody else may put this app in a frame, which
 *                          is how a fake page overlays invisible buttons
 *                          on a real one. Same-origin stays allowed
 *                          because the receipt preview frames a blob.
 *   connect-src 'self'     The page can only talk to this server, so
 *                          script that did get in could not send what it
 *                          read anywhere else.
 *
 * Turnstile, when it is added to the sign-in link form, needs
 * https://challenges.cloudflare.com in script-src and frame-src. Add it
 * here, in one place, when that ships; do not loosen anything else.
 */
export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "frame-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self'",
].join("; ");

/**
 * Routes whose answers are somebody's records or somebody's session.
 * Marked uncacheable so a shared computer's back button, or a proxy in
 * the middle, cannot hand them to the next person.
 *
 * Receipt images are deliberately NOT here: they are large, identified
 * by content, and refetching every one on every view costs real time.
 */
const PRIVATE_PREFIXES = ["/api/dm-auth", "/api/auth", "/api/dutch-miller"];

export function securityHeaders(req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Content-Security-Policy", CSP);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
  );
  // Six months. No includeSubDomains and no preload: both are one-way
  // commitments about hostnames this file does not own.
  res.setHeader("Strict-Transport-Security", "max-age=15552000");
  if (PRIVATE_PREFIXES.some((p) => req.path === p || req.path.startsWith(`${p}/`))) {
    res.setHeader("Cache-Control", "no-store");
  }
  next();
}
