// The app-wide error screen (L5). Registered as the root route's errorComponent
// (wrapped in the HTML document, so it renders even if the root itself failed) and
// as the router's defaultErrorComponent for any route without its own.

import { AlertTriangle, RotateCcw } from "lucide-react";
import { useRouter, type ErrorComponentProps } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";

/** Presentational: what went wrong, a retry, and a way back to Home. */
export function ErrorScreen({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const message = error instanceof Error ? error.message : String(error ?? "Unknown error");
  return (
    <main className="flex min-h-dvh items-center justify-center bg-background p-6 text-foreground">
      <div className="flex w-full max-w-md flex-col gap-4 rounded-3xl border bg-card p-6 shadow-sm">
        <div className="flex items-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-full bg-warning text-warning-foreground">
            <AlertTriangle className="size-5" aria-hidden="true" />
          </span>
          <h1 className="text-lg font-semibold">Something went wrong</h1>
        </div>
        <p className="text-sm text-muted-foreground">
          This screen failed to load. Trading is not affected — the core keeps running on its own.
        </p>
        <p className="rounded-lg bg-muted px-3 py-2 font-mono text-xs break-words text-muted-foreground">
          {message}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button onClick={onRetry}>
            <RotateCcw data-icon="inline-start" />
            Try again
          </Button>
          <Button variant="outline" asChild>
            <a href="/">Go to Home</a>
          </Button>
        </div>
      </div>
    </main>
  );
}

/** Router-aware wrapper: re-runs loaders, then resets the boundary. */
export function RouteErrorComponent({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  return (
    <ErrorScreen
      error={error}
      onRetry={() => {
        void router.invalidate().finally(() => reset());
      }}
    />
  );
}
