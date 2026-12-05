import pg from "pg";
import { env } from "./env.js";

/**
 * Neon/Postgres access.
 *
 * The base `expenses`/`receipt_blobs`/… schema that used to live here was
 * Emburse's (removed; its code lives on in the `archive/emburse` branch).
 * MOJO Partners' own tables are each owned by the module that uses them —
 * the same idempotent `CREATE … IF NOT EXISTS` pattern, run lazily — so
 * this file is left holding only the connection pool itself.
 */

let pool: pg.Pool | null = null;

export function isDbConfigured(): boolean {
  return Boolean(env.databaseUrl);
}

export function db(): pg.Pool {
  if (!pool) {
    if (!env.databaseUrl) throw new Error("DATABASE_URL is not set.");
    pool = new pg.Pool({
      connectionString: env.databaseUrl,
      // Neon terminates idle connections; keep the pool small and patient.
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });
    pool.on("error", (err) => console.error("pg pool error:", err.message));
  }
  return pool;
}

let ready: Promise<void> | null = null;

/**
 * Runs once per process; safe to call from every entry point.
 *
 * Nothing of its own to create any more — kept so every module that calls
 * `ensureSchema()` before running its own `CREATE … IF NOT EXISTS` keeps
 * working unchanged, and so the pool is proven reachable on boot before
 * anything else touches it.
 */
export function ensureSchema(): Promise<void> {
  ready ??= db()
    .query("SELECT 1")
    .then(() => {
      console.log("schema ready");
    })
    .catch((err) => {
      ready = null;
      throw err;
    });
  return ready;
}
