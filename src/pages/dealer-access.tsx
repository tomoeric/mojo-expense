import { useEffect, useState } from "react";
import { SignInBackdrop, SignInCard, SignInCardHeading, SIGN_IN_GREEN, SIGN_IN_NAVY, SignIn } from "@/components/sign-in";
import { ArrowRight, Building2, Check, Loader2, Mail, ShieldCheck } from "lucide-react";

/**
 * The dealer door: the three screens somebody sees before they are signed in.
 *
 *   Sign in          — email and password (on the main card, sign-in.tsx).
 *   Enter code       — the six digits we email after a right password.
 *   Forgot / Reset   — an emailed code, then a new password.
 *   Set up account   — after an invite link: details and a password.
 *
 * Nothing here is told whether an address exists. The copy says "if that
 * address has access" and means it: the server behaves the same either
 * way, and a screen that was more helpful than that would be a way to
 * find out who has an account.
 */

const card = "w-full text-left";
const input = "w-full rounded-md border border-border bg-background px-3 py-2 text-sm";
const primary = "inline-flex h-12 w-full items-center justify-center gap-2 rounded-full "
  + "text-sm font-bold disabled:opacity-50";
const primaryStyle = { backgroundColor: SIGN_IN_GREEN, color: SIGN_IN_NAVY };

function Frame({ children }: { children: React.ReactNode }) {
  return (
    <SignInBackdrop>
      <div className="relative z-10 grid place-items-center px-5 pb-16 pt-6">
        <SignInCard>
          <SignInCardHeading sub="Member sign-in" />
          {children}
        </SignInCard>
      </div>
    </SignInBackdrop>
  );
}

/* ------------------------------------------------------------------ *
 * Ask for a link
 * ------------------------------------------------------------------ */

/**
 * The email door is the SAME page as the Microsoft one, like Mission Control's
 * email field under its Microsoft button, so `#/signin` (an old bookmark, or
 * a retired link redirecting here) simply shows it.
 */
export function DealerSignIn() {
  return <SignIn authConfigured />;
}

/* ------------------------------------------------------------------ *
 * Set up the account, after an invite
 * ------------------------------------------------------------------ */

type Pending = { email: string | null; kind: "invite" | "login" | "reset" | null };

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
  const [form, setForm] = useState({
    firstName: "", lastName: "", business: "", phone: "", password: "", confirm: "",
  });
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
            and a password, and you are in. This link came to your inbox, so there is
            no code to type this one time.
          </p>
          {startError && <p role="alert" className="mb-3 text-sm text-red-600">{startError}</p>}
          <button type="button" disabled={starting} onClick={go} className={primary} style={primaryStyle}>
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

          {([
            ["password", "Choose a password", "At least 12 characters. A phrase is easier to remember than symbols."],
            ["confirm", "Type it again", ""],
          ] as const).map(([k, lbl, hint]) => (
            <div key={k}>
              <label htmlFor={k} className="mb-1 block text-xs text-muted-foreground">{lbl}</label>
              <input
                id={k}
                type="password"
                autoComplete="new-password"
                value={form[k]}
                onChange={(e) => setForm((v) => ({ ...v, [k]: e.target.value }))}
                className={`${input} ${errors[k] ? "border-red-500" : ""}`}
              />
              {hint && !errors[k] && <p className="mt-1 text-[11px] text-slate-400">{hint}</p>}
              {errors[k] && <p role="alert" className="mt-1 text-xs text-red-600">{errors[k]}</p>}
            </div>
          ))}
        </div>

        {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}

        <p className="mt-3 text-[11px] text-slate-400">
          From now on you sign in with this password and a code we email you.
        </p>

        <button type="submit" disabled={busy} className={`${primary} mt-4`} style={primaryStyle}>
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
        <p className="mt-1 mb-4 text-sm text-muted-foreground">
          Your password was right. We emailed a 6-digit code to{" "}
          <strong className="text-foreground">{pending.email}</strong>. It works once
          and expires in 15 minutes.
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
        <button type="submit" disabled={busy || code.length < 6} className={`${primary} mt-4`} style={primaryStyle}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
          {busy ? "Checking…" : "Sign in"}
        </button>
        <ResendCode done={resent} onDone={() => setResent(true)} />
        <p className="mt-3 text-xs text-muted-foreground">
          No code after a few minutes? Check your spam folder, or ask your MOJO contact.{" "}
          <a href="/#/signin" className="text-sky-600 hover:underline">Start over</a>
        </p>
      </form>
    </Frame>
  );
}

function ResendCode({ onDone, done }: { onDone: () => void; done: boolean }) {
  const [busy, setBusy] = useState(false);
  // The wait is on this side only. The server holds back a second code
  // silently, because showing it would say whether the address has a code.
  const [wait, setWait] = useState(30);
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);
  return (
    <p className="mt-3 text-xs text-muted-foreground" aria-live="polite">
      {done && wait > 0 ? "A new code has been sent. Check your email." : (
        <>
          Didn't receive a code?{" "}
          <button
            type="button"
            disabled={busy || wait > 0}
            onClick={() => {
              setBusy(true);
              void fetch("/api/dm-auth/resend-code", { method: "POST" })
                .then(() => { onDone(); setWait(30); }).finally(() => setBusy(false));
            }}
            className="font-semibold text-sky-600 hover:underline disabled:font-normal disabled:text-slate-400 disabled:no-underline"
          >
            {busy ? "Sending…" : wait > 0 ? `Resend code in ${wait}s` : "Resend code"}
          </button>
        </>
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
        <a href="/#/signin" className={`${primary} mt-4`} style={primaryStyle}>Back to sign in</a>
      </div>
    </Frame>
  );
}


/* ------------------------------------------------------------------ *
 * Forgot password, and choosing a new one
 * ------------------------------------------------------------------ */

/** Ask for a reset code. The same next screen for every address. */
export function DealerForgot() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const ask = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/dm-auth/forgot", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const body = await res.json();
      if (!res.ok) { setError(body.error ?? "Something went wrong."); return; }
      window.location.hash = "/reset";
    } catch {
      setError("Could not reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Frame>
      <form className={card} onSubmit={(e) => { e.preventDefault(); void ask(); }}>
        <p className="flex items-center gap-2 text-sm font-semibold">
          <ShieldCheck className="h-4 w-4 shrink-0" />
          Forgot your password?
        </p>
        <p className="mt-1 mb-4 text-sm text-muted-foreground">
          Enter your email and we will send a code to choose a new one. This is also how
          to choose a password if you have not set one yet.
        </p>
        <input
          type="email"
          autoComplete="username"
          autoFocus
          aria-label="Email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="you@dealership.com"
          className={input}
        />
        {error && <p role="alert" className="mt-2 text-sm text-red-600">{error}</p>}
        <button type="submit" disabled={busy || !email.includes("@")} className={`${primary} mt-4`} style={primaryStyle}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mail className="h-4 w-4" />}
          {busy ? "Sending…" : "Send reset code"}
        </button>
        <p className="mt-3 text-xs text-muted-foreground">
          <a href="/#/signin" className="text-sky-600 hover:underline">Back to sign in</a>
        </p>
      </form>
    </Frame>
  );
}

/** The emailed code and a new password. Signs nobody in; sign in afterwards. */
export function DealerReset() {
  const { pending, loading } = usePending();
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  if (loading) return <Frame><p className="text-center text-sm text-muted-foreground">Loading…</p></Frame>;
  if (!pending?.email || pending.kind !== "reset") return <Expired />;

  const submit = async () => {
    setError("");
    if (password !== confirm) { setError("The two passwords do not match."); return; }
    setBusy(true);
    try {
      const res = await fetch("/api/dm-auth/reset", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, password }),
      });
      const body = await res.json();
      if (!res.ok) { setError(body.error ?? "Something went wrong."); return; }
      window.location.hash = "/signin?reset=1";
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
        <p className="mt-1 mb-4 text-sm text-muted-foreground">
          If <strong className="text-foreground">{pending.email}</strong> has access, a
          6-digit code is on its way. Enter it with the new password you want. The code
          works once and expires in 15 minutes.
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
        <label htmlFor="np" className="mb-1 mt-3 block text-xs text-muted-foreground">New password</label>
        <input id="np" type="password" autoComplete="new-password" value={password}
          onChange={(e) => setPassword(e.target.value)} className={input} />
        <p className="mt-1 text-[11px] text-slate-400">
          At least 12 characters. A phrase is easier to remember than symbols.
        </p>
        <label htmlFor="np2" className="mb-1 mt-3 block text-xs text-muted-foreground">Type it again</label>
        <input id="np2" type="password" autoComplete="new-password" value={confirm}
          onChange={(e) => setConfirm(e.target.value)} className={input} />
        {error && <p role="alert" className="mt-2 text-sm text-red-600">{error}</p>}
        <button type="submit" disabled={busy || code.length < 6 || password === ""}
          className={`${primary} mt-4`} style={primaryStyle}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
          {busy ? "Saving…" : "Set password"}
        </button>
        <p className="mt-3 text-xs text-muted-foreground">
          <a href="/#/signin" className="text-sky-600 hover:underline">Back to sign in</a>
        </p>
      </form>
    </Frame>
  );
}
