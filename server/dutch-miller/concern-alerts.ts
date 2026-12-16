import { db, ensureSchema } from "../db.js";
import { isMailConfigured, layout, button } from "../mail.js";
import { publicOrigin } from "../origin.js";
import { audit } from "./audit.js";
import { concerns, type Concern } from "./detect.js";
import { sendOnce } from "./delivery.js";
import { SEVERITY_RANK } from "./event-catalog.js";
import { superEmails } from "./users.js";

/**
 * Email the administrators when a security concern appears.
 *
 * The Security page is the right place to investigate and the wrong
 * place to find out: nobody watches it around the clock, so a pattern
 * that crosses a threshold at 2 a.m. would sit there until somebody
 * happened to open the page.
 *
 * What this does and does not do:
 *
 *   It sends the CONCERN, in the words `detect.ts` already wrote — the
 *   stated threshold, the count that met it and the caveat saying what
 *   the pattern is NOT. It never calls anything an incident; only an
 *   investigator can, and that lives elsewhere.
 *
 *   Once per concern per day. A concern stays raised for as long as its
 *   events are inside the 24-hour window, so without this the same
 *   message would arrive every ten minutes. The claim is one conditional
 *   upsert, so two overlapping runs cannot both win it.
 *
 *   It changes nothing in the app: no lockout, no block, no account
 *   touched. An alert that acts on its own is an automatic way to lock
 *   out the wrong person at the wrong time.
 *
 * Who is told: `SECURITY_ALERT_EMAILS` when set, otherwise the pinned
 * account administrators. A list, never a single person, for the same
 * reason there is more than one CSC reviewer.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS dm_concern_alerts (
  key       text        PRIMARY KEY,
  last_sent timestamptz NOT NULL DEFAULT now()
);
`;

let ready: Promise<void> | null = null;
const ensure = (): Promise<void> =>
  (ready ??= ensureSchema().then(async () => { await db().query(SCHEMA); }));

/** How long before the same concern may be emailed again. */
export const REALERT_HOURS = 24;

/** Medium and above. Low is what a normal week looks like. */
export const MIN_SEVERITY = "medium" as const;

export function alertRecipients(): string[] {
  const raw = (process.env.SECURITY_ALERT_EMAILS ?? "")
    .split(/[,;\s]+/).map((e) => e.trim().toLowerCase()).filter((e) => e.includes("@"));
  return raw.length > 0 ? [...new Set(raw)] : superEmails();
}

/**
 * Take the right to send this concern. True once per concern per
 * REALERT_HOURS, however many callers ask at once.
 */
export async function claimConcern(key: string): Promise<boolean> {
  await ensure();
  const r = await db().query(
    `INSERT INTO dm_concern_alerts (key, last_sent) VALUES ($1, now())
     ON CONFLICT (key) DO UPDATE SET last_sent = now()
       WHERE dm_concern_alerts.last_sent < now() - ($2 || ' hours')::interval
     RETURNING key`,
    [key, String(REALERT_HOURS)]);
  return r.rows.length > 0;
}

const ct = (iso: string): string =>
  new Date(iso).toLocaleString("en-US", {
    timeZone: "America/Chicago", month: "short", day: "numeric",
    hour: "numeric", minute: "2-digit",
  }) + " CT";

export function alertMessage(c: Concern, origin: string): { subject: string; html: string } {
  const link = origin ? `${origin}/#/admin/security` : "";
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return {
    subject: `[${c.severity.toUpperCase()}] MOJO Partners security: ${c.title}`,
    html: layout(
      "A security concern was raised",
      `<p style="margin:0 0 12px"><strong>${esc(c.title)}</strong></p>
       <p style="margin:0 0 8px">Severity: ${esc(c.severity)}</p>
       <p style="margin:0 0 8px">Rule: ${esc(c.rule)}</p>
       <p style="margin:0 0 8px">Observed: ${esc(c.observed)}, between ${ct(c.first)} and ${ct(c.last)}</p>
       <p style="margin:0 0 16px;color:#71717a">${esc(c.caveat)}</p>
       <p style="margin:0 0 16px;color:#71717a">This is a pattern worth a look, not a finding. Nothing was blocked or changed because of it.</p>
       ${link ? button(link, "Open the Security page") : ""}`,
      "You are getting this because you administer MOJO Partners. It is sent once per concern per day.",
    ),
  };
}

export async function runConcernAlerts(): Promise<{ raised: number; sent: number; reason: string }> {
  if (!isMailConfigured()) return { raised: 0, sent: 0, reason: "email is not configured" };
  const to = alertRecipients();
  if (to.length === 0) return { raised: 0, sent: 0, reason: "no recipients" };

  const all = (await concerns()).filter(
    (c) => SEVERITY_RANK[c.severity] >= SEVERITY_RANK[MIN_SEVERITY]);
  let sent = 0;
  for (const c of all) {
    if (!(await claimConcern(c.key))) continue;
    const { subject, html } = alertMessage(c, publicOrigin());
    const stamp = new Date().toISOString().slice(0, 13);
    // One message per recipient: a single bad address in a combined
    // list can take the whole send with it.
    const results = await Promise.all(to.map((email) => sendOnce({
      resource: `concern:${c.key}:${stamp}`, kind: "concern", email, audience: "admin", subject, html,
    })));
    const ok = results.filter((r) => r.state === "sent" || r.duplicate).length;
    sent += ok > 0 ? 1 : 0;
    await audit({
      app: "dutch-miller",
      action: ok > 0 ? "concern.notified" : "concern.notify_failed",
      subject: c.key,
      detail: `${c.severity} · ${ok} of ${to.length} sent`,
    });
  }
  return { raised: all.length, sent, reason: "" };
}

let timer: NodeJS.Timeout | null = null;

/** Every ten minutes; the work when nothing is raised is one read. */
export function startConcernAlerts(): void {
  if (timer) return;
  timer = setInterval(() => {
    void runConcernAlerts().catch((err) => {
      console.error("concern alert run failed:", err instanceof Error ? err.message : err);
    });
  }, 10 * 60_000);
}
