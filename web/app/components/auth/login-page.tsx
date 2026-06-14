import { useRouter } from "@tanstack/react-router";
import { CandlestickChart, ShieldCheck, Activity, Lock } from "lucide-react";
import { ThemeToggle } from "@/components/shell/theme-toggle";
import { signIn } from "@/lib/auth/client";
import { LoginForm } from "./login-form";

/** A single selling point on the marketing panel. */
function Highlight({
  icon: Icon,
  title,
  body,
}: {
  icon: typeof ShieldCheck;
  title: string;
  body: string;
}) {
  return (
    <li className="flex items-start gap-3">
      <span
        aria-hidden="true"
        className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary-foreground/10 text-primary-foreground ring-1 ring-primary-foreground/15"
      >
        <Icon className="size-4.5" />
      </span>
      <span className="flex flex-col gap-0.5">
        <span className="text-sm font-semibold text-primary-foreground">{title}</span>
        <span className="text-sm leading-relaxed text-primary-foreground/70">{body}</span>
      </span>
    </li>
  );
}

/**
 * Split-screen sign-in page. The left panel is a branded marketing surface
 * (hidden on small screens); the right is the form column. Both sides are built
 * from semantic tokens so they are excellent in light and dark, and the layout
 * stacks to a single readable column on mobile.
 */
export function LoginPage({ redirectTo = "/" }: { redirectTo?: string }) {
  const router = useRouter();

  async function handleSignIn(creds: { email: string; password: string }) {
    return signIn.email({ email: creds.email, password: creds.password });
  }

  async function handleSuccess() {
    await router.navigate({ to: redirectTo });
    router.invalidate();
  }

  return (
    <div className="grid min-h-dvh lg:grid-cols-2">
      {/* Marketing / brand panel */}
      <section
        aria-hidden="true"
        className="relative hidden flex-col justify-between overflow-hidden bg-primary p-10 text-primary-foreground lg:flex"
      >
        {/* Subtle decorative gradient — uses the primary surface, theme-aware. */}
        <div className="pointer-events-none absolute inset-0 opacity-[0.18] [background:radial-gradient(60rem_40rem_at_80%_-10%,white,transparent),radial-gradient(40rem_30rem_at_-10%_110%,white,transparent)]" />

        <div className="relative flex items-center gap-2.5">
          <span className="flex size-9 items-center justify-center rounded-lg bg-primary-foreground/15 ring-1 ring-primary-foreground/20">
            <CandlestickChart className="size-5" />
          </span>
          <span className="flex flex-col leading-none">
            <span className="text-base font-bold tracking-tight">BasTrade</span>
            <span className="text-[11px] font-medium text-primary-foreground/70">
              Control Plane
            </span>
          </span>
        </div>

        <div className="relative flex flex-col gap-8">
          <div className="flex flex-col gap-3">
            <h2 className="text-3xl font-semibold leading-tight tracking-tight">
              Your TradingView&nbsp;→&nbsp;Angel One bridge, under control.
            </h2>
            <p className="max-w-md text-sm leading-relaxed text-primary-foreground/75">
              Watch live positions, manage the symbol universe, and arm the kill-switch —
              all from one secure operator console.
            </p>
          </div>
          <ul className="flex flex-col gap-5">
            <Highlight
              icon={Activity}
              title="Live operator visibility"
              body="Today's P&L, deployed capital, and open positions at a glance."
            />
            <Highlight
              icon={ShieldCheck}
              title="Risk rules, enforced"
              body="Day-lockouts, daily-loss halts, and per-symbol guards stay on."
            />
            <Highlight
              icon={Lock}
              title="Server-side only"
              body="The browser never talks to the trading core directly."
            />
          </ul>
        </div>

        <p className="relative text-xs text-primary-foreground/60">
          Paper and live lanes are tracked separately. Promote to live deliberately.
        </p>
      </section>

      {/* Form column */}
      <main className="relative flex flex-col items-center justify-center bg-background px-6 py-12">
        <div className="absolute right-4 top-4">
          <ThemeToggle />
        </div>

        <div className="flex w-full max-w-sm flex-col gap-8">
          {/* Brand shown on mobile where the marketing panel is hidden. */}
          <div className="flex items-center gap-2.5 lg:hidden">
            <span className="flex size-9 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-sm">
              <CandlestickChart className="size-5" />
            </span>
            <span className="text-base font-bold tracking-tight">BasTrade</span>
          </div>

          <div className="flex flex-col gap-1.5">
            <h1 className="text-2xl font-semibold tracking-tight">Sign in</h1>
            <p className="text-sm text-muted-foreground">
              Enter your operator credentials to access the control plane.
            </p>
          </div>

          <LoginForm signIn={handleSignIn} onSuccess={handleSuccess} />
        </div>
      </main>
    </div>
  );
}
