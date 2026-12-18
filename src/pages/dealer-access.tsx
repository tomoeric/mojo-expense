import { useEffect, useState } from "react";
import { ArrowRight, Building2, Check, Loader2, Mail, ShieldCheck } from "lucide-react";

/**
 * The dealer door: the three screens somebody sees before they are signed in.
 *
 *   Ask for a code   — one field, and the same answer every time.
 *   Enter code       — the six digits from the email, every sign-in.
 *   Set up account   — after an invite link, first time only.
 *
 * Nothing here is told whether an address exists. The copy says "if that
 * address has access" and means it: the server behaves the same either
 * way, and a screen that was more helpful than that would be a way to
 * find out who has an account.
 */

const card = "w-full max-w-sm rounded-xl border border-border bg-card p-6 text-left";
const input = "w-full rounded-md border border-border bg-background px-3 py-2 text-sm";
const primary = "inline-flex w-full items-center justify-center gap-2 rounded-md "
  + "bg-sky-600 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50";

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className="grid min-h-screen place-items-center px-5 py-10">
      <div className="w-full max-w-sm">
        <div className="mb-6 text-center">
          <h1 className="text-xl font-extrabold tracking-tight">Dutch Miller</h1>
          <p className="mt-1 text-sm text-muted-foreground">Member portal · MOJO Car Wash</p>
        </div>
        {children}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * Ask for a link
 * ------------------------------------------------------------------ */

/** Why we are back at the sign-in screen, when an old link brought us here. */
const LINK_TROUBLE: Record<string, string> = {
  used: "That link has already been used. Enter your email below to get a sign-in code.",
  expired: "Sign-in now uses a code, not a link. Enter your email below to get one.",
  unknown: "That link is not valid. Enter your email below to get a sign-in code.",
  inactive: "That account is not active. Ask your MOJO contact.",
};

export function DealerSignIn() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const trouble = LINK_TROUBLE[new URLSearchParams(
    window.location.hash.split("?")[1] ?? "").get("link") ?? ""] ?? "";

  const ask = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/dm-auth/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const body = await res.json();
      if (!res.ok) { setError(body.error ?? "Something went wrong."); return; }
      // Same answer for everybody, so the same next screen for everybody.
      window.location.hash = "/verify";
    } catch {
      setError("Could not reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Frame>
      {trouble && (
        <p className="mb-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-sm text-amber-900 dark:text-amber-200">
          {trouble}
        </p>
      )}

      {(
        <form
          className={card}
          onSubmit={(e) => { e.preventDefault(); void ask(); }}
        >
          <label htmlFor="dealer-email" className="mb-1 block text-xs text-muted-foreground">
            Work email
          </label>
          <input
            id="dealer-email"
            type="email"
            autoFocus
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@dealership.com"
            className={input}
          />
          {error && <p role="alert" className="mt-2 text-sm text-red-600">{error}</p>}
          <button type="submit" disabled={busy || email.trim() === ""} className={`${primary} mt-4`}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mail className="h-4 w-4" />}
            {busy ? "Sending…" : "Email me a sign-in code"}
          </button>
          {/* Said plainly, because somebody who was never invited will
              otherwise keep trying and assume the app is broken. */}
          <p className="mt-4 flex items-start gap-1.5 text-xs text-muted-foreground">
            <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            Access is by invitation. If MOJO has not set up an account for your address,
            no code will arrive. Ask your MOJO contact.
          </p>
        </form>
      )}

      <p className="mt-5 text-center text-xs text-muted-foreground">
        MOJO staff: <a href="/api/login" className="text-sky-600 hover:underline">
          sign in with Microsoft</a>
      </p>
    </Frame>
  );
}

/* ------------------------------------------------------------------ *
 * Set up the account, after an invite
 * ------------------------------------------------------------------ */

type Pending = { email: string | null; kind: "invite" | "login" | null };

function usePending(): { pending: Pending | null; loading: boolean } {
  const [pending, setPending] = useState<Pending | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    void (async () => {
      try {
        const res = await fetch("/api/dm-auth/pending");
        setPending((await res.json()) as Pending);
      } catch {
        setPending({ email: null, kind: null });
      } finally {
        setLoading(false);
      }
    })();
  }, []);
  return { pending, loading };
}

const FIELDS = [
  { key: "firstName", label: "First name", autoComplete: "given-name" },
  { key: "lastName", label: "Last name", autoComplete: "family-name" },
  { key: "business", label: "Business affiliation", autoComplete: "organization" },
  { key: "phone", label: "Contact number", autoComplete: "tel" },
] as const;

/**
 * Spend the link, once a person asks.
 *
 * The press is the whole point. Mail providers fetch the URLs in
 * incoming messages to scan them, so a link that acted on being fetched
 * was spent before its recipient ever saw it — and emailed them a
 * confirmation code for something they had not done. A POST behind a
 * button is not something a scanner issues.
 */
function useContinue(): {
  go: () => void; busy: boolean; done: boolean; error: string; needsCode: boolean;
} {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [needsCode, setNeedsCode] = useState(false);
  const [error, setError] = useState("");

  const go = () => {
    setBusy(true);
    setError("");
    void (async () => {
      try {
        const res = await fetch("/api/dm-auth/continue", { method: "POST" });
        const body = await res.json();
        if (!res.ok) { setError(body.error ?? "That did not work."); return; }
        if (body.signedIn) { window.location.href = "/"; return; }
        setNeedsCode(body.needsCode === true);
        setDone(true);
      } catch {
        setError("Could not reach the server. Try again.");
      } finally {
        setBusy(false);
      }
    })();
  };

  return { go, busy, done, error, needsCode };
}

/** Sign-in links are retired. An old bookmark of this screen goes to the code door. */
export function DealerContinue() {
  useEffect(() => { window.location.hash = "/signin"; }, []);
  return <Frame><p className="text-center text-sm text-muted-foreground">Loading…</p></Frame>;
}

export function DealerWelcome() {
  const { pending, loading } = usePending();
  const { go, busy: starting, done: started, error: startError } = useContinue();
  const [form, setForm] = useState({ firstName: "", lastName: "", business: "", phone: "" });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  if (loading) return <Frame><p className="text-center text-sm text-muted-foreground">Loading…</p></Frame>;
  if (!pending?.email || pending.kind !== "invite") return <Expired />;

  // Step one: spend the link and have the code sent. Nothing has happened
  // yet at this point — a scanner that fetched the URL got exactly here
  // and no further.
  if (!started) {
    return (
      <Frame>
        <div className={card}>
          <p className="flex items-center gap-2 text-sm font-semibold">
            <Building2 className="h-4 w-4 shrink-0" />
            Set up your account
          </p>
          <p className="mt-1 mb-4 text-sm text-muted-foreground">
            For <strong className="text-foreground">{pending.email}</strong>. A few details
            and you are in — there is nothing else to confirm, because this link came to
            your inbox.
          </p>
          {startError && <p role="alert" className="mb-3 text-sm text-red-600">{startError}</p>}
          <button type="button" disabled={starting} onClick={go} className={primary}>
            {starting
              ? <Loader2 className="h-4 w-4 animate-spin" />
              : <ArrowRight className="h-4 w-4" />}
            {starting ? "One moment…" : "Get started"}
          </button>
        </div>
      </Frame>
    );
  }

  const submit = async () => {
    setBusy(true);
    setError("");
    setErrors({});
    try {
      const res = await fetch("/api/dm-auth/onboard", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(form),
      });
      const body = await res.json();
      if (!res.ok) {
        if (body.errors) setErrors(body.errors);
        else setError(body.error ?? "Something went wrong.");
        return;
      }
      // Signed in. A full load, so every query starts against the new session.
      window.location.href = "/";
    } catch {
      setError("Could not reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Frame>
      <form className={card} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <p className="flex items-center gap-2 text-sm font-semibold">
          <Building2 className="h-4 w-4 shrink-0" />
          Set up your account
        </p>
        <p className="mt-1 mb-4 text-sm text-muted-foreground">
          Signing in as <strong className="text-foreground">{pending.email}</strong>.
        </p>

        <div className="space-y-3">
          {FIELDS.map((f) => (
            <div key={f.key}>
              <label htmlFor={f.key} className="mb-1 block text-xs text-muted-foreground">
                {f.label}
              </label>
              <input
                id={f.key}
                autoComplete={f.autoComplete}
                value={form[f.key]}
                onChange={(e) => setForm((v) => ({ ...v, [f.key]: e.target.value }))}
                className={`${input} ${errors[f.key] ? "border-red-500" : ""}`}
              />
              {errors[f.key] && (
                <p role="alert" className="mt-1 text-xs text-red-600">{errors[f.key]}</p>
              )}
            </div>
          ))}

        </div>

        {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}

        <button type="submit" disabled={busy} className={`${primary} mt-4`}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
          {busy ? "Setting up…" : "Finish and sign in"}
        </button>
      </form>
    </Frame>
  );
}

/* ------------------------------------------------------------------ *
 * Enter the code, after a link opened elsewhere
 * ------------------------------------------------------------------ */

export function DealerVerify() {
  const { pending, loading } = usePending();
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [resent, setResent] = useState(false);

  if (loading) return <Frame><p className="text-center text-sm text-muted-foreground">Loading…</p></Frame>;
  if (!pending?.email || pending.kind !== "login") return <Expired />;

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/dm-auth/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const body = await res.json();
      if (!res.ok) { setError(body.error ?? "Something went wrong."); return; }
      window.location.href = "/";
    } catch {
      setError("Could not reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Frame>
      <form className={card} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <p className="flex items-center gap-2 text-sm font-semibold">
          <Mail className="h-4 w-4 shrink-0" />
          Check your email
        </p>
        {/* Neutral on purpose: the same words whether or not the address has
            access, or this screen becomes a way to find out who does. */}
        <p className="mt-1 mb-4 text-sm text-muted-foreground">
          If <strong className="text-foreground">{pending.email}</strong> has access, a
          6-digit code is on its way. Enter it to sign in. It works once and expires in
          15 minutes.
        </p>
        <input
          autoFocus
          inputMode="numeric"
          autoComplete="one-time-code"
          aria-label="6-digit code"
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
          placeholder="000000"
          className={`${input} font-mono text-lg tracking-[.3em]`}
        />
        {error && <p role="alert" className="mt-2 text-sm text-red-600">{error}</p>}
        <button type="submit" disabled={busy || code.length < 6} className={`${primary} mt-4`}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
          {busy ? "Checking…" : "Sign in"}
        </button>
        <ResendCode done={resent} onDone={() => setResent(true)} />
        {/* For the person who mistyped their address, who is told nothing. */}
        <p className="mt-3 text-xs text-muted-foreground">
          No code after a few minutes?  Check the spelling of your address, or contact your
          MOJO contact.{" "}
          <a href="/#/signin" className="text-sky-600 hover:underline">Use a different address</a>
        </p>
      </form>
    </Frame>
  );
}

function ResendCode({ onDone, done }: { onDone: () => void; done: boolean }) {
  const [busy, setBusy] = useState(false);
  // The wait is on this side only. The server holds back a second code
  // silently, because telling it apart would say whether the address exists.
  const [wait, setWait] = useState(30);
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);
  return (
    <p className="mt-3 text-xs text-muted-foreground">
      {done && wait > 0 ? "A new code is on its way." : (
        <button
          type="button"
          disabled={busy || wait > 0}
          onClick={() => {
            setBusy(true);
            void fetch("/api/dm-auth/resend-code", { method: "POST" })
              .then(() => { onDone(); setWait(30); }).finally(() => setBusy(false));
          }}
          className="text-sky-600 hover:underline disabled:opacity-50"
        >
          {busy ? "Sending…" : wait > 0 ? `Send a new code in ${wait}s` : "Send me a new code"}
        </button>
      )}
    </p>
  );
}

function Expired() {
  return (
    <Frame>
      <div className={card}>
        <p className="text-sm font-semibold">That sign-in has expired</p>
        <p className="mt-1 text-sm text-muted-foreground">
          Start again to get a new code, or speak to your MOJO contact if you have not
          been set up yet.
        </p>
        <a href="/#/signin" className={`${primary} mt-4`}>Back to sign in</a>
      </div>
    </Frame>
  );
}
