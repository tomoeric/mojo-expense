import { randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

/**
 * Passwords for the invited dealer's door.
 *
 * Sign-in is a password AND an emailed code, so a password alone gets nobody
 * in and a mailbox alone gets nobody in. This file is only the password half:
 * how one is stored, compared and judged.
 *
 *   STORED AS A SALTED SCRYPT HASH, never the password and never a reversible
 *   copy. The format carries its own parameters, so a later change to the cost
 *   still verifies every hash written before it.
 *
 *   COMPARED IN CONSTANT TIME, and ALWAYS against SOMETHING: an address that
 *   does not exist is checked against a throwaway hash, so how long the
 *   answer takes does not say whether the account is real.
 *
 *   JUDGED ON LENGTH, NOT ON RECIPES. Twelve characters, not one of the
 *   obvious ones, and not built from the person's own address. Forcing a
 *   digit and a symbol produces `Password1!`, which is worse than a long
 *   phrase and which people forget.
 */

const scrypt = promisify(scryptCb) as (
  password: string, salt: Buffer, keylen: number, opts: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

const COST = { N: 32768, r: 8, p: 1, maxmem: 96 * 1024 * 1024 };
const KEYLEN = 32;

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 128;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEYLEN, COST);
  return `scrypt$${COST.N}$${COST.r}$${COST.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

/** True only for a well-formed hash that this password produces. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const N = Number(parts[1]), r = Number(parts[2]), p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  try {
    const salt = Buffer.from(parts[4]!, "base64");
    const want = Buffer.from(parts[5]!, "base64");
    const got = await scrypt(password, salt, want.length, { N, r, p, maxmem: COST.maxmem });
    return got.length === want.length && timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

let dummy: Promise<string> | null = null;
/**
 * A hash nobody can match, to spend the same time on an address that has no
 * password as on one that has. Made once, on first use.
 */
export function dummyHash(): Promise<string> {
  dummy ??= hashPassword(randomBytes(18).toString("base64"));
  return dummy;
}

const COMMON = new Set([
  "password", "password1", "password12", "password123", "passw0rd", "letmein",
  "qwertyuiop", "qwerty123", "iloveyou", "welcome1", "welcome123", "admin123",
  "changeme", "changeme123", "abc123abc123", "123456789012", "1234567890123",
  "mojocarwash", "mojopartners", "dutchmiller", "carwash12345", "carwash123456",
]);

/** Why this password will not do, in words for the person; null when it will. */
export function passwordProblem(password: string, email = ""): string | null {
  if (password.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters.`;
  if (password.length > PASSWORD_MAX) return `Use no more than ${PASSWORD_MAX} characters.`;
  const flat = password.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (COMMON.has(password.toLowerCase()) || COMMON.has(flat)) {
    return "That password is too common. Use a longer phrase of your own.";
  }
  if (/^(.)\1+$/.test(password)) return "That password is one character repeated. Use a longer phrase.";
  const local = email.split("@")[0]?.toLowerCase().replace(/[^a-z0-9]/g, "") ?? "";
  if (local.length >= 4 && flat.includes(local)) {
    return "Do not build your password from your email address.";
  }
  return null;
}
