// TanStack Query mutation hooks for the write-path (control) actions.
//
// Each hook wraps a mutation server function in core-fns (server-only RPC) and,
// on success, invalidates the queries the mutation can change so the UI re-reads
// the core's authoritative state (mut-invalidate-queries). We invalidate rather
// than optimistic-update for these because the core may legitimately REJECT a
// mutation (e.g. an open-position blocks a mode flip, capital must be a positive
// number) — refetching keeps the screen truthful to the core, never showing an
// optimistic state the core refused. Errors propagate to the caller (the
// component) which surfaces the core's message in a modal/toast/inline alert.
//
// Tests mock @/server/core-fns, so these hooks run with no real network.

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  toggleSymbolEnabled,
  saveSymbol,
  changeSymbolMode,
  changeSymbolSides,
  saveSettings,
  toggleKillSwitch,
  postCapital,
  postSession,
  saveFuturesSettings,
  saveOrderSettings,
} from "@/server/core-fns";
import type {
  SymbolConfigInput,
  SettingsPatchInput,
  CapitalConfirmInput,
  FuturesSettingsPatch,
  OrderSettingsPatch,
} from "@/server/core-mutations";

// ── symbols ──────────────────────────────────────────────────────────────────

export function useToggleSymbolEnabled() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { symbol: string; enabled: boolean }) =>
      toggleSymbolEnabled({ data: vars }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["symbols"] });
    },
  });
}

export function useSaveSymbol() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (cfg: SymbolConfigInput) => saveSymbol({ data: cfg }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["symbols"] });
    },
  });
}

export function useChangeSymbolMode() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { symbol: string; mode: "paper" | "live" }) =>
      changeSymbolMode({ data: vars }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["symbols"] });
    },
  });
}

/** Turn long and/or short entries on or off for a symbol (v2). */
export function useChangeSymbolSides() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { symbol: string; allowLong?: boolean; allowShort?: boolean }) =>
      changeSymbolSides({ data: vars }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["symbols"] });
    },
  });
}

// ── settings ──────────────────────────────────────────────────────────────────

export function useSaveSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: SettingsPatchInput) => saveSettings({ data: patch }),
    onSuccess: () => {
      // Settings drive the Home mode banner + readiness too → refresh status.
      void qc.invalidateQueries({ queryKey: ["settings"] });
      void qc.invalidateQueries({ queryKey: ["status"] });
    },
  });
}

export function useToggleKillSwitch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: { armed: boolean }) => toggleKillSwitch({ data: vars }),
    onSuccess: () => {
      // The kill switch shows on both Settings and the Home status strip.
      void qc.invalidateQueries({ queryKey: ["settings"] });
      void qc.invalidateQueries({ queryKey: ["status"] });
    },
  });
}

/** Set / clear futures settings (Wave 2 F6). */
export function useSaveFuturesSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: FuturesSettingsPatch) => saveFuturesSettings({ data: patch }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["futures-settings"] });
      // MCX M8 — the MCX switch / entry window change Home's MCX line and the MCX card's times.
      void qc.invalidateQueries({ queryKey: ["mcx-overview"] });
      void qc.invalidateQueries({ queryKey: ["status"] });
    },
  });
}

/** Switch the equity order types / set the equity LIMIT buffers and TTL (docs/runbooks/order-types.md). */
export function useSaveOrderSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: OrderSettingsPatch) => saveOrderSettings({ data: patch }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["order-settings"] });
    },
  });
}

// ── capital + session ──────────────────────────────────────────────────────────

export function useConfirmCapital() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (vars: CapitalConfirmInput) => postCapital({ data: vars }),
    onSuccess: () => {
      // Capital confirmation flips capitalConfirmed + the lane's cap in status.
      void qc.invalidateQueries({ queryKey: ["status"] });
      void qc.invalidateQueries({ queryKey: ["settings"] });
    },
  });
}

export function useGenerateSession() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => postSession(),
    onSuccess: () => {
      // A fresh session flips status.sessionToday (Today's status line) and the health strip.
      void qc.invalidateQueries({ queryKey: ["status"] });
      void qc.invalidateQueries({ queryKey: ["system-health"] });
    },
  });
}
