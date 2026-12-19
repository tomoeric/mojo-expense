import { useState } from "react";
import { BRAND_DOT_COLORS, SITE_DOTS } from "@/components/sign-in-sites";

/*
 * Full-page sign-in gate, shown whenever no session cookie is present.
 *
 * Styled to match MOJO Mission Control's login (mojomissioncontrol.com) so the
 * two front doors read as one family: the same night-blue field, site map,
 * floating droplets, MOJO FAMILY OF BRANDS headline and white card. What
 * differs is only what this app is — the pill and the corner say MOJO Car
 * Wash Partners — and the email door, which here is the invited dealer's
 * emailed code (#/signin), not a password form. There is no self-signup:
 * an address nobody invited gets no code.
 */

const NAVY = "#14102F";
const GREEN = "#2AF556";

const FLOATERS = [
  { left: "8%", top: "15%", size: 22, delay: 0 },
  { left: "92%", top: "25%", size: 18, delay: 1.2 },
  { left: "15%", top: "75%", size: 16, delay: 0.6 },
  { left: "88%", top: "82%", size: 26, delay: 2.1 },
  { left: "50%", top: "8%", size: 12, delay: 1.6 },
  { left: "70%", top: "88%", size: 20, delay: 0.9 },
];

function MicrosoftMark() {
  return (
    <svg className="h-5 w-5" viewBox="0 0 21 21" fill="none" aria-hidden="true">
      <path d="M1 1h9v9H1z" fill="#f25022" />
      <path d="M11 1h9v9h-9z" fill="#7fba00" />
      <path d="M1 11h9v9H1z" fill="#00a4ef" />
      <path d="M11 11h9v9h-9z" fill="#ffb900" />
    </svg>
  );
}

function SiteMap() {
  return (
    <svg
      viewBox="0 0 1000 500"
      className="h-full w-full max-w-[1800px] opacity-[0.32]"
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <radialGradient id="dotGlow" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stopColor={GREEN} stopOpacity="0.9" />
          <stop offset="100%" stopColor={GREEN} stopOpacity="0" />
        </radialGradient>
      </defs>
      {SITE_DOTS.map(([x, y, brand], i) => {
        const begin = `${(i % 25) * 0.18}s`;
        return (
          <g key={i}>
            <circle cx={x} cy={y} r="8" fill="url(#dotGlow)" opacity="0.5">
              <animate attributeName="r" values="6;14;6" dur="3.6s" begin={begin} repeatCount="indefinite" />
              <animate attributeName="opacity" values="0.6;0.1;0.6" dur="3.6s" begin={begin} repeatCount="indefinite" />
            </circle>
            <circle cx={x} cy={y} r="2.4" fill={BRAND_DOT_COLORS[brand] ?? GREEN} />
          </g>
        );
      })}
    </svg>
  );
}

/**
 * The night-blue field, site map, floating droplets, brand bar and footer.
 * Shared by the Microsoft sign-in and the dealer's emailed-code screens so
 * the two doors are one page to look at.
 */
export function SignInBackdrop({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="relative min-h-screen overflow-hidden text-white"
      style={{ backgroundColor: NAVY, fontFamily: "Inter, ui-sans-serif, system-ui, sans-serif" }}
    >
      <div
        className="absolute inset-0 opacity-90"
        style={{ background: "radial-gradient(circle at 20% 20%, #1C1642 0%, #14102F 50%, #0D0630 100%)" }}
      />
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
        <SiteMap />
      </div>
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        {FLOATERS.map((f, i) => (
          <img
            key={i}
            src="/logos/mojo-droplet.webp"
            alt=""
            width={f.size}
            height={Math.round(f.size * (745 / 773))}
            className="absolute"
            style={{
              left: f.left,
              top: f.top,
              opacity: 0.45,
              animation: `mojoFloat 6s ease-in-out ${f.delay}s infinite`,
            }}
          />
        ))}
      </div>

      <div className="relative z-10 flex items-center justify-between px-8 py-6">
        <img src="/logos/mojo-family-of-brands.webp" alt="Mojo Family of Brands" className="h-12 w-auto sm:h-14" />
        <div className="hidden text-xs font-medium uppercase tracking-widest text-white/50 sm:block">
          MOJO Car Wash Partners · 155 Sites · 18 Brands
        </div>
      </div>

      {children}

      <div className="relative z-10 pb-6 text-center text-[11px] uppercase tracking-widest text-white/30">
        Powered by Mojo · Express Exterior Car Wash
      </div>

      <style>{`
        @keyframes mojoFloat {
          0%, 100% { transform: translateY(0px) rotate(-4deg); opacity: 0.45; }
          50% { transform: translateY(-18px) rotate(4deg); opacity: 0.75; }
        }
      `}</style>
    </div>
  );
}

/** The white card, the same on every sign-in screen. */
export function SignInCard({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="relative z-10 w-full max-w-sm rounded-2xl bg-white/95 p-7 text-slate-900 backdrop-blur-md"
      style={{ boxShadow: "0 30px 80px -20px rgba(42, 245, 86, 0.4), 0 10px 30px -10px rgba(0,0,0,0.4)" }}
    >
      {children}
    </div>
  );
}

/** The card's heading, so a new screen cannot drift from the first one. */
export function SignInCardHeading({ sub }: { sub: string }) {
  return (
    <div className="mb-6 text-center">
      <h2 className="text-2xl font-bold" style={{ color: NAVY, fontFamily: "Outfit, Inter, sans-serif" }}>
        MOJO Car Wash Partners
      </h2>
      <p className="mt-1 text-sm text-slate-500">{sub}</p>
    </div>
  );
}

export const SIGN_IN_GREEN = GREEN;
export const SIGN_IN_NAVY = NAVY;


/**
 * The email door is folded away until asked for, like Mission Control: the
 * Microsoft button leads and "Sign in with email" opens the form beneath it.
 * It opens by itself when the page carries a notice for it (a password just
 * reset, an old link), because hiding that message would hide the reason.
 */
function EmailDoor() {
  const q = new URLSearchParams(window.location.hash.split("?")[1] ?? "");
  const [open, setOpen] = useState(q.has("reset") || q.has("link"));
  return (
    <div className="mt-4">
      {open ? (
        <>
          <div className="mb-4 h-px bg-slate-200" />
          <PasswordForm />
        </>
      ) : (
        <div className="text-center">
          <button
            type="button"
            onClick={() => setOpen(true)}
            aria-expanded={false}
            className="text-xs text-slate-500 hover:text-slate-800"
          >
            Sign in with email
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * The invited dealer's door, on the same card as Microsoft, like Mission
 * Control's email and password fields. Sign-in is a password AND a code we
 * email, so this screen is only step one: a right password sends the code
 * and moves on to #/verify. A wrong one gets one message that does not say
 * which half was wrong, or whether the address exists.
 */
function PasswordForm() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const params = new URLSearchParams(window.location.hash.split("?")[1] ?? "");
  const link = params.get("link");
  const notice = params.get("reset") === "1" ? "Password updated. Sign in with your new password."
    : link === "used" ? "That link has already been used. Sign in below."
    : link === "expired" ? "Sign-in no longer uses a link. Sign in below."
    : link === "unknown" ? "That link is not valid. Sign in below."
    : link === "inactive" ? "That account is not active. Ask your MOJO contact."
    : "";

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/dm-auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const body = await res.json();
      if (!res.ok) { setError(body.error ?? "Something went wrong."); return; }
      setPassword("");
      window.location.hash = "/verify";
    } catch {
      setError("Could not reach the server. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const field = "h-11 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm outline-none "
    + "focus:border-[#2AF556] focus:ring-2 focus:ring-[#2AF556]/30";
  const label = "text-[11px] font-semibold uppercase tracking-wider text-slate-500";

  return (
    <form onSubmit={(e) => { e.preventDefault(); void submit(); }} className="text-left">
      {notice && <p className="mb-3 rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-800">{notice}</p>}
      <label htmlFor="dm-email" className={`${label} mb-1 block`}>Email</label>
      <input
        id="dm-email"
        type="email"
        autoComplete="username"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        placeholder="you@dealership.com"
        className={field}
      />
      <div className="mb-1 mt-3 flex items-baseline justify-between">
        <label htmlFor="dm-password" className={label}>Password</label>
        <a href="/#/forgot" className="text-[11px] text-slate-500 hover:text-slate-800">Forgot password?</a>
      </div>
      <input
        id="dm-password"
        type="password"
        autoComplete="current-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        className={field}
      />
      {error && <p role="alert" className="mt-2 text-sm text-red-600">{error}</p>}
      <button
        type="submit"
        disabled={busy || !email.includes("@") || password === ""}
        className="mt-4 inline-flex h-12 w-full items-center justify-center rounded-full border border-slate-200 bg-slate-50 text-sm font-bold text-slate-800 transition-colors hover:bg-white disabled:opacity-50"
      >
        {busy ? "Checking…" : "Sign In"}
      </button>
      <p className="mt-4 text-center text-[11px] text-slate-400">
        After your password we email you a sign-in code.
      </p>
    </form>
  );
}

export function SignIn({ authConfigured }: { authConfigured: boolean }) {
  const returnTo = encodeURIComponent(window.location.pathname + window.location.hash);

  return (
    <SignInBackdrop>
      <div className="relative z-10 mx-auto grid max-w-[1600px] gap-8 px-6 pb-16 pt-4 sm:px-12 lg:grid-cols-2 lg:px-20">
        <div className="flex flex-col justify-center space-y-6 py-8">
          <div className="space-y-3">
            <div
              className="inline-flex items-center gap-2 rounded-full border px-3 py-1"
              style={{ backgroundColor: "rgba(42,245,86,0.15)", borderColor: "rgba(42,245,86,0.3)" }}
            >
              <span className="h-2 w-2 animate-pulse rounded-full" style={{ backgroundColor: GREEN }} />
              <span className="text-xs font-semibold uppercase tracking-wider" style={{ color: GREEN }}>
                MOJO Car Wash Partners
              </span>
            </div>
            <h1
              className="font-black leading-[0.95] tracking-tight text-white"
              style={{ fontFamily: "Outfit, Inter, sans-serif", fontSize: "clamp(2.75rem, 6vw, 5rem)" }}
            >
              MOJO
              <br />
              FAMILY
              <br />
              <span style={{ color: GREEN }}>OF BRANDS</span>
            </h1>
          </div>
          <div className="max-w-md">
            <div
              className="rounded-2xl border border-white/10 bg-white/5 p-3 backdrop-blur-sm"
              style={{ boxShadow: "0 10px 40px -10px rgba(42,245,86,0.25)" }}
            >
              <img
                src="/logos/mojo-family-grid-landscape.webp"
                alt="Mojo Family of Brands — Busy Bee, Coastal, Finish Line, In & Out, LuLu's, Marc-1, Mr. Squeaky, Pals, PitStop, Pure Magic, Silverstar, SUDS, Swifty, Today's, Ultra, Wash Me Fast, Wash-N-Go, Wiggy Wash"
                className="block h-auto w-full rounded-lg"
              />
            </div>
          </div>
        </div>

        <div className="relative flex min-h-[560px] items-center justify-center">
          <img
            src="/logos/mojo-droplet.webp"
            alt=""
            aria-hidden="true"
            className="absolute left-1/2 top-1/2 hidden w-[620px] max-w-none -translate-x-1/2 -translate-y-1/2 opacity-[0.14] lg:block"
            style={{ filter: "drop-shadow(0 0 60px rgba(42, 245, 86, 0.35))" }}
          />
          <SignInCard>
            <SignInCardHeading sub="Sign in to your account" />

            {authConfigured ? (
              <a
                href={`/api/login?returnTo=${returnTo}`}
                className="inline-flex h-12 w-full items-center justify-center gap-2 rounded-full text-base font-bold shadow-lg transition-all hover:scale-[1.01] hover:shadow-xl"
                style={{ backgroundColor: GREEN, color: NAVY, boxShadow: "0 10px 15px -3px rgba(42,245,86,0.3)" }}
              >
                <MicrosoftMark />
                Sign in with Microsoft
              </a>
            ) : (
              <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-left text-sm">
                <p className="font-semibold text-amber-900">Microsoft sign-in is not configured</p>
                <p className="mt-1 text-amber-800">
                  Set <code className="rounded bg-amber-100 px-1 py-0.5 font-mono text-xs">AZURE_TENANT_ID</code>,{" "}
                  <code className="rounded bg-amber-100 px-1 py-0.5 font-mono text-xs">AZURE_CLIENT_ID</code> and{" "}
                  <code className="rounded bg-amber-100 px-1 py-0.5 font-mono text-xs">AZURE_CLIENT_SECRET</code> as
                  Secrets, then restart.
                </p>
              </div>
            )}
            <EmailDoor />
          </SignInCard>
        </div>
      </div>

    </SignInBackdrop>
  );
}
