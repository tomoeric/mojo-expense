/**
 * Who may use MOJO Partners.
 *
 * This deployment used to carry a second product, Emburse, on the same VM
 * and the same sign-in — which is why a request here used to be judged
 * against an array of apps rather than a single yes/no. Emburse was removed
 * (its code lives on in the `archive/emburse` branch); this is what is left
 * once there is only one product to hold.
 *
 * Assignment is by email, in Secrets, in the same forgiving format as
 * AUTH_ALLOWED — because it is typed into a box by hand and a stray quote
 * or newline must not lock somebody out.
 *
 *   DUTCH_MILLER_ALLOWED=paul.d@mojocarwash.com, eric.s@mojocarwash.com
 *
 * Opt-in by list, deliberately: AUTH_ALLOWED is the tenant-wide "who may
 * sign in at all" gate, and this is a second, narrower one layered on top
 * of it — somebody can be let into the tenant without being handed this
 * product.
 */
import { parseEmailList } from "./allow.js";

/**
 * Who holds MOJO Partners before anybody sets the secret.
 *
 * Named here rather than left empty so the feature works on the deploy
 * that introduces it, with no Secrets step between shipping and signing
 * in. The secret replaces this list outright once it is set — it does not
 * add to it, because a default nobody can remove is a backdoor.
 */
const DUTCH_MILLER_DEFAULT = ["eric.s@mojocarwash.com", "paul.d@mojocarwash.com"];

const listFor = (raw: string | undefined, fallback: string[]): string[] => {
  const set = parseEmailList(raw);
  return set.length > 0 ? set : fallback;
};

const on = (email: string, list: string[]): boolean => {
  const lower = email.trim().toLowerCase();
  if (!lower) return false;
  const domain = lower.split("@")[1] ?? "";
  return list.includes(lower) || list.includes(domain);
};

export function hasDutchMiller(email: string): boolean {
  return on(email, listFor(process.env.DUTCH_MILLER_ALLOWED, DUTCH_MILLER_DEFAULT));
}

/**
 * May this identity use the app at all?
 *
 * Somebody who signed in with an emailed one-time link is a dealer
 * account and holds MOJO Partners by definition — that door has nothing
 * else behind it. The Microsoft door still checks the list, because MOJO
 * staff who are not on it are not meant to be in here.
 */
export function canUseApp(email: string, via: "microsoft" | "link" = "microsoft"): boolean {
  if (via === "link") return true;
  return hasDutchMiller(email);
}

/**
 * The Dutch Miller addresses named in configuration.
 *
 * Who the secret (or its default) lets in, so the Users dialog can list
 * them without Microsoft Graph. Domain entries are left out: "anybody at
 * mammothholdings.com" is a rule, not a person, and there is nobody to
 * put in a row for it.
 */
export function dutchMillerNamed(): string[] {
  return listFor(process.env.DUTCH_MILLER_ALLOWED, DUTCH_MILLER_DEFAULT)
    .filter((entry) => entry.includes("@"));
}

/** For the boot log: how many are assigned, never who. */
export function dutchMillerAssignedSize(): number {
  return listFor(process.env.DUTCH_MILLER_ALLOWED, DUTCH_MILLER_DEFAULT).length;
}
