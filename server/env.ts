/**
 * Configuration this app still reads from the environment.
 *
 * This used to also hold every Emburse wire detail — API host, schedule,
 * receipt-audit policy, browser-automation timeouts. Emburse was removed
 * (its code lives on in the `archive/emburse` branch); what is left is what
 * MOJO Partners itself needs, plus the handful of things both products
 * always shared (the port, the database connection, the session secret).
 */

function str(name: string, fallback = ""): string {
  return (process.env[name] ?? fallback).trim();
}

function int(name: string, fallback: number): number {
  const raw = str(name);
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Connection string, in precedence order.
 *
 * `DATABASE_URL` is checked LAST on purpose. Replit injects that name itself
 * whenever a managed Postgres is attached to a Repl, and the injected value
 * can win over a hand-set secret — so an app pointed at an external Neon
 * project silently talks to the wrong database instead of failing. Setting
 * NEON_DATABASE_URL sidesteps the collision entirely.
 */
const DB_VARS = ["NEON_DATABASE_URL", "EXTERNAL_DATABASE_URL", "DATABASE_URL"] as const;

function databaseUrl(): string {
  for (const name of DB_VARS) {
    const value = str(name);
    if (value) return value;
  }
  return "";
}

/** Which variable supplied it — for the boot log. Never the value. */
export function databaseUrlSource(): string {
  return DB_VARS.find((n) => str(n)) ?? "none";
}

/** Host only, so the boot log can prove which database it reached. */
export function databaseHost(): string {
  try {
    return new URL(env.databaseUrl).host;
  } catch {
    return "unparseable";
  }
}

export const env = {
  port: int("PORT", 5000),
  isProd: process.env.NODE_ENV === "production",

  /** Neon connection string. Absent = the app has no store. */
  databaseUrl: databaseUrl(),

  // AZURE_TENANT_ID / AZURE_CLIENT_ID / AZURE_CLIENT_SECRET are read
  // straight from process.env in server/auth, so there is nothing for
  // this file to hold for sign-in.

  /** Signs the session cookie. */
  sessionSecret: str("SESSION_SECRET"),
} as const;
