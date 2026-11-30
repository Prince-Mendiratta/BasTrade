// Per-mode capital confirmation (Batch 5.3). Matches the core's POST /api/capital
// { amount, mode } contract: a paper/live mode selector + an amount field, with
// client-side rejection of empty/non-positive amounts before the round-trip. The
// mode is ALWAYS sent explicitly (the core defaults to live when absent, so being
// explicit prevents an accidental live write on a paper-by-default deploy).

import { useState } from "react";
import { CircleDollarSign } from "lucide-react";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { formatInr } from "@/lib/format";

export interface CapitalFormProps {
  pending: boolean;
  error: string | null;
  /** The last successful confirmation (for the success line). */
  result: { amount: number; mode: "paper" | "live"; futMarginBudget?: number } | null;
  paperCapital: number;
  liveCapital: number;
  /** Which lane to pre-select (driven by settings.globalPaperMode). */
  defaultMode: "paper" | "live";
  /** F6 — today's confirmed futures margin budget (null = not confirmed today). */
  futMarginBudget?: number | null;
  onConfirm: (vars: { amount: number; mode: "paper" | "live"; futMarginBudget?: number }) => void;
}

export function CapitalForm({
  pending,
  error,
  result,
  paperCapital,
  liveCapital,
  defaultMode,
  futMarginBudget = null,
  onConfirm,
}: CapitalFormProps) {
  const [mode, setMode] = useState<"paper" | "live">(defaultMode);
  const [amount, setAmount] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [budget, setBudget] = useState("");
  const [budgetError, setBudgetError] = useState<string | null>(null);

  const currentCap = mode === "paper" ? paperCapital : liveCapital;

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLocalError(null);
    setBudgetError(null);
    const n = Number(amount);
    if (!Number.isFinite(n) || n <= 0) {
      setLocalError("Enter a positive amount.");
      return;
    }
    if (budget.trim() === "") {
      onConfirm({ amount: n, mode });
      return;
    }
    const b = Number(budget);
    if (!Number.isFinite(b) || b <= 0) {
      setBudgetError("Enter a positive amount, or leave it empty if you are not trading futures today.");
      return;
    }
    onConfirm({ amount: n, mode, futMarginBudget: b });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <CircleDollarSign className="size-4 text-muted-foreground" aria-hidden="true" />
          Confirm today&apos;s capital
        </CardTitle>
        <CardDescription>
          Re-confirm the deployment cap each morning before trading. Confirmation is shared
          across lanes; the amount sets the selected lane&apos;s cap.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} noValidate>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="capital-mode-group">Lane</FieldLabel>
              <ToggleGroup
                id="capital-mode-group"
                type="single"
                variant="outline"
                value={mode}
                onValueChange={(v) => {
                  if (v === "paper" || v === "live") setMode(v);
                }}
                className="w-fit"
              >
                <ToggleGroupItem value="paper" aria-label="paper">
                  Paper
                </ToggleGroupItem>
                <ToggleGroupItem value="live" aria-label="live">
                  Live
                </ToggleGroupItem>
              </ToggleGroup>
              <FieldDescription>
                Current {mode} cap:{" "}
                <span className="tabular-nums">{formatInr(currentCap)}</span>
              </FieldDescription>
            </Field>

            <Field data-invalid={localError ? true : undefined}>
              <FieldLabel htmlFor="capital-amount">Amount (₹)</FieldLabel>
              <Input
                id="capital-amount"
                type="number"
                inputMode="numeric"
                step={1000}
                min={1}
                value={amount}
                aria-invalid={localError ? true : undefined}
                onChange={(e) => setAmount(e.target.value)}
              />
              {localError ? <FieldError>{localError}</FieldError> : null}
            </Field>

            <Field data-invalid={budgetError ? true : undefined}>
              <FieldLabel htmlFor="capital-fut-budget">Futures margin budget (₹, optional)</FieldLabel>
              <Input
                id="capital-fut-budget"
                type="number"
                inputMode="numeric"
                step={10000}
                min={1}
                placeholder="Leave empty if no futures today"
                value={budget}
                aria-invalid={budgetError ? true : undefined}
                aria-describedby="capital-fut-budget-help"
                onChange={(e) => setBudget(e.target.value)}
              />
              <FieldDescription id="capital-fut-budget-help">
                The most exchange margin futures may use today, across all open futures trades. Futures stay off
                until it is confirmed for the day.{" "}
                {futMarginBudget !== null ? (
                  <span className="font-medium text-foreground">Today: {formatInr(futMarginBudget)} confirmed.</span>
                ) : (
                  <span className="font-medium text-foreground">Not confirmed today.</span>
                )}
              </FieldDescription>
              {budgetError ? <FieldError>{budgetError}</FieldError> : null}
            </Field>

            {error ? (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}

            {result ? (
              <p
                className={cn(
                  "text-sm font-medium",
                  result.mode === "live" ? "text-loss" : "text-profit",
                )}
              >
                Confirmed {formatInr(result.amount)} for the {result.mode} lane
                {result.futMarginBudget !== undefined ? `, futures margin budget ${formatInr(result.futMarginBudget)}` : ""}.
              </p>
            ) : null}

            <div className="flex justify-end">
              <Button type="submit" disabled={pending}>
                {pending ? <Spinner data-icon="inline-start" /> : null}
                Confirm capital
              </Button>
            </div>
          </FieldGroup>
        </form>
      </CardContent>
    </Card>
  );
}
