/**
 * Who gets access to MOJO Partners.
 *
 *   pnpm exec tsx scripts/test-app-access.ts
 *
 * This deployment used to carry a second product (Emburse) on the same
 * sign-in, so this test used to be about two lists and the asymmetry
 * between them. Emburse was removed (its code lives on in the
 * `archive/emburse` branch); what is left is a single question —
 * does this email hold DUTCH_MILLER_ALLOWED — and this is what still
 * matters about it: the default must not lock out the two people
 * already using it, the secret must replace that default rather than
 * add to it, and the format has to forgive how a secret actually gets
 * typed into a box by hand.
 */
import { canUseApp, hasDutchMiller } from "../server/auth/apps.js";

const ERIC = "eric.s@mojocarwash.com";
const PAUL = "paul.d@mojocarwash.com";
const BRIAN = "brian.c@mojocarwash.com";

let failures = 0;
const check = (what: string, ok: boolean, detail = "") => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}${detail ? ` — ${detail}` : ""}`);
};
const env = (vars: Record<string, string | undefined>) => {
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

try {
  console.log("1. Out of the box, with no secret set");
  env({ DUTCH_MILLER_ALLOWED: undefined, AUTH_ALLOWED: undefined });
  check("Eric has it, as a default", hasDutchMiller(ERIC));
  check("…and so does Paul", hasDutchMiller(PAUL));
  check("…but a stranger does not", !hasDutchMiller(BRIAN));

  console.log("\n2. The secret REPLACES the default, never adds to it");
  // A default nobody can remove is a backdoor.
  env({ DUTCH_MILLER_ALLOWED: "paul.d@mojocarwash.com" });
  check("the listed person has it", hasDutchMiller(PAUL));
  check("Eric is no longer on it, the secret having replaced the default",
    !hasDutchMiller(ERIC));

  console.log("\n3. Forgiving about how the secret is typed");
  env({ DUTCH_MILLER_ALLOWED: '  "PAUL.D@mojocarwash.com" \n eric.s@mojocarwash.com,  ' });
  check("quotes, case, newlines and a trailing comma all survive",
    hasDutchMiller(PAUL) && hasDutchMiller(ERIC));
  env({ DUTCH_MILLER_ALLOWED: "@dutchmiller.com" });
  check("a bare domain works", hasDutchMiller("anyone@dutchmiller.com"));
  check("…and does not spill into another domain", !hasDutchMiller("anyone@mojocarwash.com"));

  console.log("\n4. The dealer door holds the app by definition");
  /*
   * Somebody who signed in with an emailed one-time link is a dealer
   * account, and the whole point of that second door is that the
   * list above — keyed on an address — is not what proves who they
   * are. Only the door they came through does.
   */
  env({ DUTCH_MILLER_ALLOWED: "paul.d@mojocarwash.com" });
  check("a link session holds it even when the address is not on the list",
    canUseApp("stranger@example.com", "link"));
  check("…while the Microsoft door still checks the list",
    !canUseApp("stranger@example.com", "microsoft"));
  check("…and lets in whoever the list names",
    canUseApp(PAUL, "microsoft"));
} finally {
  // Nothing persistent to clean up — this only ever read env vars.
}

console.log(failures === 0 ? "\nPASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
