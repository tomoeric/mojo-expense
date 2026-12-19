import { Suspense, lazy, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { useAuth } from "@/lib/api";
import {
  DealerContinue, DealerForgot, DealerReset, DealerSignIn, DealerVerify, DealerWelcome,
} from "@/pages/dealer-access";
import { SignIn } from "@/components/sign-in";
// The signed-in app is most of the code in this bundle, and a signed-out
// visitor (the first page anyone sees) never needs it. Loading it on demand
// is what lets the sign-in page arrive quickly on a phone.
const DutchMillerApp = lazy(() =>
  import("@/pages/dutch-miller").then((m) => ({ default: m.DutchMillerApp })));

/**
 * The shell.
 *
 * This used to branch between two products sharing one sign-in — Emburse
 * and Dutch Miller/MOJO Partners — and most of this file was the Emburse
 * one: its own rail, its own hash routing, its own decision queue and
 * report drawer. Emburse was removed (its code lives on in the
 * `archive/emburse` branch), and MOJO Partners is now the only thing this
 * renders.
 *
 * What is left is exactly what a shell still has to do before it can hand
 * off to the product: wait for the session, route the two sign-in doors
 * (Microsoft, and the dealer's emailed link), and show the "you're signed
 * in but not assigned" screen when that is genuinely the answer.
 */
export function App() {
  const auth = useAuth();

  // The signed-out doors below are chosen from the hash, so a hash change
  // has to re-render. Without this, "Sign in with email" on the sign-in
  // page moved the URL to #/signin and left the Microsoft page on screen.
  const [, setHashTick] = useState(0);
  useEffect(() => {
    const onHash = () => setHashTick((n) => n + 1);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  if (auth.isPending) {
    return (
      <div className="grid min-h-screen place-items-center">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (auth.data && !auth.data.user && auth.data.authConfigured) {
    // The dealer door. Signed out, these three hashes belong to the
    // invite-and-link flow rather than to the Microsoft sign-in page —
    // the server redirects into them from the emailed links, and each
    // one reads its state from an httpOnly cookie the SPA cannot see.
    const where = window.location.hash.replace(/^#\/?/, "").split(/[/?]/)[0] ?? "";
    if (where === "welcome") return <DealerWelcome />;
    if (where === "continue") return <DealerContinue />;
    if (where === "verify") return <DealerVerify />;
    if (where === "forgot") return <DealerForgot />;
    if (where === "reset") return <DealerReset />;
    if (where === "signin") return <DealerSignIn />;
    return <SignIn authConfigured />;
  }

  if (auth.data?.user && !auth.data.hasAccess) {
    return (
      <NoAppAssigned
        email={auth.data.user.email}
        viewingAs={auth.data.viewingAs ?? null}
      />
    );
  }

  return (
    <Suspense fallback={
      <div className="grid min-h-screen place-items-center">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    }>
      <DutchMillerApp
        user={auth.data?.user ?? null}
        isAdmin={auth.data?.isAdmin ?? false}
      />
    </Suspense>
  );
}

function NoAppAssigned({
  email, viewingAs,
}: {
  email: string;
  viewingAs: { real: string; viewed: string } | null;
}) {
  const stop = () => {
    void fetch("/api/auth/view-as", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: null }),
    }).then(() => { window.location.href = "/"; });
  };

  return (
    <div className="grid min-h-screen place-items-center p-6">
      <div className="max-w-md rounded-xl border border-border bg-card p-6 text-center">
        <p className="text-sm font-semibold">No access assigned to this account</p>
        <p className="mt-1 text-sm text-muted-foreground">
          {viewingAs
            ? `${email} has not been given access to MOJO Partners, so this is
               everything they can see. Add them to DUTCH_MILLER_ALLOWED, or give
               them a role, and this page becomes their app.`
            : `You are signed in as ${email}, but it has not been given access to
               MOJO Partners. An administrator can add it to DUTCH_MILLER_ALLOWED.`}
        </p>
        {viewingAs ? (
          <button
            type="button"
            onClick={stop}
            className="mt-4 inline-block rounded-md bg-amber-500/20 px-3 py-1.5 text-sm font-semibold hover:bg-amber-500/30"
          >
            Stop viewing as {viewingAs.viewed}
          </button>
        ) : (
          <a
            href="/api/logout"
            className="mt-4 inline-block rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted"
          >
            Sign out
          </a>
        )}
      </div>
    </div>
  );
}
