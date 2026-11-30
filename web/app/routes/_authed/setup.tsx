import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { toast } from "sonner";
import { CapitalForm } from "@/components/setup/capital-form";
import { GenerateSessionCard } from "@/components/setup/generate-session-card";
import { WebhookPanel } from "@/components/setup/webhook-panel";
import { ScreenSkeleton } from "@/components/screen-state";
import { useStatus, useSettings } from "@/lib/queries";
import { useConfirmCapital, useGenerateSession } from "@/lib/mutations";

export const Route = createFileRoute("/_authed/setup")({
  component: SetupPage,
});

function msg(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

/** The public webhook URL — same origin as the app (Caddy routes /webhook to the core). */
function webhookUrl(): string {
  if (typeof window !== "undefined") return `${window.location.origin}/webhook`;
  return "/webhook";
}

function SetupPage() {
  const status = useStatus();
  const settings = useSettings();

  const capital = useConfirmCapital();
  const session = useGenerateSession();

  const [capitalError, setCapitalError] = useState<string | null>(null);
  const [capitalResult, setCapitalResult] = useState<{ amount: number; mode: "paper" | "live"; futMarginBudget?: number } | null>(
    null,
  );
  const [sessionStatus, setSessionStatus] = useState<"idle" | "success" | "error">("idle");
  const [sessionMessage, setSessionMessage] = useState<string | null>(null);

  function handleConfirmCapital(vars: { amount: number; mode: "paper" | "live"; futMarginBudget?: number }) {
    setCapitalError(null);
    capital.mutate(vars, {
      onSuccess: () => {
        setCapitalResult(vars);
        toast.success(`Capital confirmed for the ${vars.mode} lane.`);
      },
      onError: (e) => setCapitalError(msg(e, "Could not confirm capital.")),
    });
  }

  function handleGenerateSession() {
    setSessionStatus("idle");
    setSessionMessage(null);
    session.mutate(undefined, {
      onSuccess: (res) => {
        setSessionStatus("success");
        const at = (res as { generatedAt?: string })?.generatedAt;
        setSessionMessage(
          at ? `Session generated at ${new Date(at).toLocaleString("en-IN")}.` : "Session generated.",
        );
        toast.success("SmartAPI session generated.");
      },
      onError: (e) => {
        setSessionStatus("error");
        // The core returns the exact Angel error message in the 502 body.
        setSessionMessage(msg(e, "Could not generate the session."));
      },
    });
  }

  if (!status.data || !settings.data) {
    return <ScreenSkeleton rows={3} />;
  }

  // Pre-select the capital lane from the current global mode.
  const defaultMode: "paper" | "live" = settings.data.globalPaperMode ? "paper" : "live";

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-6">
      <div className="grid gap-6 lg:grid-cols-2">
        <GenerateSessionCard
          pending={session.isPending}
          status={sessionStatus}
          message={sessionMessage}
          sessionValid={status.data.sessionValid}
          onGenerate={handleGenerateSession}
        />
        <CapitalForm
          pending={capital.isPending}
          error={capitalError}
          result={capitalResult}
          paperCapital={status.data.paperTotalCapital}
          liveCapital={status.data.totalCapital}
          defaultMode={defaultMode}
          futMarginBudget={status.data.futMarginBudget}
          onConfirm={handleConfirmCapital}
        />
      </div>

      <WebhookPanel webhookUrl={webhookUrl()} webhookSecretSet={settings.data.webhookSecretSet} />
    </div>
  );
}
