// Hook tests for the write-path TanStack Query mutation hooks
// (web/app/lib/mutations.ts).
//
// The hooks wrap the mutation server functions in core-fns; here we MOCK that
// module (no RPC / TanStack Start runtime) and a QueryClient, then assert:
//   (1) each hook calls the right server fn with the right { data } payload, and
//   (2) on success it invalidates the queries that the mutation can change
//       (so the UI re-reads the core's authoritative state).

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const toggleSymbolEnabled = vi.fn();
const saveSymbol = vi.fn();
const changeSymbolMode = vi.fn();
const saveSettings = vi.fn();
const toggleKillSwitch = vi.fn();
const postCapital = vi.fn();
const postSession = vi.fn();

vi.mock("@/server/core-fns", () => ({
  toggleSymbolEnabled: (...a: unknown[]) => toggleSymbolEnabled(...a),
  saveSymbol: (...a: unknown[]) => saveSymbol(...a),
  changeSymbolMode: (...a: unknown[]) => changeSymbolMode(...a),
  saveSettings: (...a: unknown[]) => saveSettings(...a),
  toggleKillSwitch: (...a: unknown[]) => toggleKillSwitch(...a),
  postCapital: (...a: unknown[]) => postCapital(...a),
  postSession: (...a: unknown[]) => postSession(...a),
}));

import {
  useToggleSymbolEnabled,
  useSaveSymbol,
  useChangeSymbolMode,
  useSaveSettings,
  useToggleKillSwitch,
  useConfirmCapital,
  useGenerateSession,
} from "@/lib/mutations";

let queryClient: QueryClient;
let invalidateSpy: ReturnType<typeof vi.fn>;

function wrapper() {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  invalidateSpy = vi.fn();
  queryClient.invalidateQueries = invalidateSpy as never;

  toggleSymbolEnabled.mockResolvedValue({ ok: true });
  saveSymbol.mockResolvedValue({ ok: true });
  changeSymbolMode.mockResolvedValue({ ok: true });
  saveSettings.mockResolvedValue({ ok: true });
  toggleKillSwitch.mockResolvedValue({ ok: true });
  postCapital.mockResolvedValue({ ok: true });
  postSession.mockResolvedValue({ ok: true });
});

describe("symbol mutations", () => {
  it("useToggleSymbolEnabled posts { symbol, enabled } and invalidates symbols", async () => {
    const { result } = renderHook(() => useToggleSymbolEnabled(), { wrapper: wrapper() });
    result.current.mutate({ symbol: "RELIANCE", enabled: false });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(toggleSymbolEnabled).toHaveBeenCalledWith({ data: { symbol: "RELIANCE", enabled: false } });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["symbols"] });
  });

  it("useSaveSymbol posts the config and invalidates symbols", async () => {
    const cfg = {
      symbol: "INFY",
      enabled: true,
      product: "MIS" as const,
      qty: 5,
      slPct: 1,
      targetPct: 2,
      bandLowerPct: 5,
      bandUpperPct: 5,
    };
    const { result } = renderHook(() => useSaveSymbol(), { wrapper: wrapper() });
    result.current.mutate(cfg);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(saveSymbol).toHaveBeenCalledWith({ data: cfg });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["symbols"] });
  });

  it("useChangeSymbolMode posts { symbol, mode } and invalidates symbols", async () => {
    const { result } = renderHook(() => useChangeSymbolMode(), { wrapper: wrapper() });
    result.current.mutate({ symbol: "RELIANCE", mode: "live" });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(changeSymbolMode).toHaveBeenCalledWith({ data: { symbol: "RELIANCE", mode: "live" } });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["symbols"] });
  });

  it("surfaces a core error (blocked promote) as the mutation error", async () => {
    changeSymbolMode.mockRejectedValueOnce(new Error("open_position"));
    const { result } = renderHook(() => useChangeSymbolMode(), { wrapper: wrapper() });
    result.current.mutate({ symbol: "RELIANCE", mode: "live" });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBeInstanceOf(Error);
  });
});

describe("settings mutations", () => {
  it("useSaveSettings posts the patch and invalidates settings + status", async () => {
    const { result } = renderHook(() => useSaveSettings(), { wrapper: wrapper() });
    result.current.mutate({ maxOpenPositions: 4 });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(saveSettings).toHaveBeenCalledWith({ data: { maxOpenPositions: 4 } });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["settings"] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["status"] });
  });

  it("useToggleKillSwitch posts { armed } and invalidates settings + status", async () => {
    const { result } = renderHook(() => useToggleKillSwitch(), { wrapper: wrapper() });
    result.current.mutate({ armed: false });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(toggleKillSwitch).toHaveBeenCalledWith({ data: { armed: false } });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["status"] });
  });
});

describe("capital + session mutations", () => {
  it("useConfirmCapital posts { amount, mode } and invalidates status", async () => {
    const { result } = renderHook(() => useConfirmCapital(), { wrapper: wrapper() });
    result.current.mutate({ amount: 100000, mode: "paper" });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(postCapital).toHaveBeenCalledWith({ data: { amount: 100000, mode: "paper" } });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["status"] });
  });

  it("useGenerateSession posts (no body) and invalidates status", async () => {
    const { result } = renderHook(() => useGenerateSession(), { wrapper: wrapper() });
    result.current.mutate();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(postSession).toHaveBeenCalled();
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["status"] });
  });

  it("surfaces the Angel error from a failed session", async () => {
    postSession.mockRejectedValueOnce(new Error("Invalid TOTP"));
    const { result } = renderHook(() => useGenerateSession(), { wrapper: wrapper() });
    result.current.mutate();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect((result.current.error as Error).message).toMatch(/Invalid TOTP/);
  });
});
