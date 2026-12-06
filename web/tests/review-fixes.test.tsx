// Batch D review fixes (M2, L1–L5).
//
//   M2  Going live warns when shorts are on: the Promote-to-Live modal (one symbol)
//       and the global paper-mode-OFF confirm (every symbol that would trade live).
//   L1  Edit dialog: with Short on, the CNC product is disabled with the reason; the
//       core's "allowShort requires product MIS" 400 reads in trader words.
//   L2  Timeline notes are stage-specific: TradingView delivery vs price age.
//   L3  At phone width the Symbols table and stage percentiles become stacked cards
//       (Edit / Promote stay reachable).
//   L4  The clock card header turns to a warning tone when the drift warning fires.
//   L5  A root errorComponent.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactNode } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithRouter } from "@/test/router-utils";
import type {
  CoreLatencyMetrics,
  CoreSettings,
  CoreSymbol,
  CoreTraceTimeline,
} from "@/server/core-data";
import { CoreClientError } from "@/lib/core-client-error";

// ── route mocks (symbols + settings) ────────────────────────────────────────
const useSymbols = vi.fn();
const useSettings = vi.fn();
const saveMutate = vi.fn();
const settingsMutate = vi.fn();
const modeMutate = vi.fn();
vi.mock("@/lib/queries", () => ({
  useSymbols: () => useSymbols(),
  useSettings: () => useSettings(),
  // F6 — Settings reads the stored last futures entry for the day-end card.
  useFuturesSettings: () => ({ data: {} }),
  // MCX M8 — Settings also shows the MCX card (GET /api/mcx).
  useMcxOverview: () => ({ data: null }),
  // Settings shows the share order types (GET /api/order-settings).
  useOrderSettings: () => ({ data: null }),
  // Simple-UX — Settings reads the futures margin budget in force.
  useStatus: () => ({ data: undefined }),
}));
vi.mock("@/lib/mutations", () => {
  const idle = () => ({ mutate: vi.fn(), isPending: false, variables: undefined });
  return {
    useToggleSymbolEnabled: idle,
    useSaveSymbol: () => ({ mutate: saveMutate, isPending: false, variables: undefined }),
    useChangeSymbolMode: () => ({ mutate: modeMutate, isPending: false, variables: undefined }),
    useChangeSymbolSides: idle,
    useSaveSettings: () => ({ mutate: settingsMutate, isPending: false, variables: undefined }),
    useToggleKillSwitch: idle,
    // MCX M8 — the MCX card saves through the futures settings.
    useSaveFuturesSettings: idle,
    useSaveOrderSettings: idle,
  };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { Route as SymbolsRoute } from "@/routes/_authed/symbols";
import { Route as SettingsRoute } from "@/routes/_authed/settings";
import { ModeChangeModal } from "@/components/symbols/mode-change-modal";
import { SymbolEditDialog } from "@/components/symbols/symbol-edit-dialog";
import { SymbolsTable } from "@/components/symbols/symbols-table";
import { StagePercentiles } from "@/components/latency/stage-percentiles";
import { TraceTimeline } from "@/components/latency/trace-timeline";
import { ClockHealthCard } from "@/components/latency/clock-health-card";
import { ErrorScreen } from "@/components/root-error";

const SymbolsPage = SymbolsRoute.options.component as () => ReactNode;
const SettingsPage = SettingsRoute.options.component as () => ReactNode;

function sym(over: Partial<CoreSymbol>): CoreSymbol {
  return {
    symbol: "RELIANCE",
    enabled: true,
    product: "MIS",
    qty: 10,
    slPct: 1,
    targetPct: 2,
    bandLowerPct: 5,
    bandUpperPct: 5,
    paperMode: true,
    paperSlippageTicks: 1,
    allowLong: true,
    allowShort: false,
    kind: "EQ",
    exitMode: "pct",
    ...over,
  };
}

const SETTINGS: CoreSettings = {
  killSwitch: true,
  maxOpenPositions: 5,
  maxDailyLoss: 5000,
  totalCapital: 500000,
  tradingStart: "09:15",
  tradingEnd: "15:15",
  globalPaperMode: true,
  paperTotalCapital: 500000,
  webhookSecretSet: true,
};

/** Make matchMedia report a phone-width viewport (max-width queries match). */
function phoneWidth() {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: /max-width/.test(query),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    })),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  useSettings.mockReturnValue({ data: SETTINGS, isError: false });
});

// ── M2 ──────────────────────────────────────────────────────────────────────

const SHORTS_LINE = /Shorts are ON for SBIN: SELL alerts will open intraday shorts with real money\./;

describe("M2 — Promote to LIVE warns when shorts are on", () => {
  const base = {
    open: true,
    symbol: "SBIN",
    pending: false,
    error: null,
    onConfirm: () => {},
    onOpenChange: () => {},
  };

  it("shows the shorts line for a short-enabled symbol going live", () => {
    render(<ModeChangeModal {...base} targetMode="live" shortsOn />);
    expect(screen.getByRole("alertdialog")).toHaveTextContent(SHORTS_LINE);
  });

  it("no line when shorts are off, or when switching to paper", () => {
    const { rerender } = render(<ModeChangeModal {...base} targetMode="live" shortsOn={false} />);
    expect(screen.queryByText(/Shorts are ON/)).not.toBeInTheDocument();
    rerender(<ModeChangeModal {...base} targetMode="paper" shortsOn />);
    expect(screen.queryByText(/Shorts are ON/)).not.toBeInTheDocument();
  });

  it("the Symbols route passes the symbol's short switch into the promote modal", async () => {
    useSymbols.mockReturnValue({ data: [sym({ symbol: "SBIN", allowShort: true })], isError: false });
    render(<SymbolsPage />);
    await userEvent.click(screen.getByRole("button", { name: /promote to live/i }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(SHORTS_LINE);
  });
});

describe("M2 — global paper mode OFF lists every symbol that would short with real money", () => {
  it("names short-enabled MIS symbols not flagged paper; omits paper-flagged and short-off ones", async () => {
    useSymbols.mockReturnValue({
      data: [
        sym({ symbol: "SBIN", paperMode: false, allowShort: true }),
        sym({ symbol: "TATASTEEL", paperMode: false, allowShort: true }),
        sym({ symbol: "PAPERONLY", paperMode: true, allowShort: true }),
        sym({ symbol: "LONGONLY", paperMode: false, allowShort: false }),
      ],
      isError: false,
    });
    await renderWithRouter(<SettingsPage />);
    await userEvent.click(screen.getByRole("radio", { name: "Live" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(
      /Shorts are ON for SBIN, TATASTEEL: SELL alerts will open intraday shorts with real money\./,
    );
    expect(dialog).not.toHaveTextContent(/PAPERONLY|LONGONLY/);
  });

  it("no shorts line when no live symbol has shorts on", async () => {
    useSymbols.mockReturnValue({ data: [sym({ symbol: "SBIN", paperMode: false })], isError: false });
    await renderWithRouter(<SettingsPage />);
    await userEvent.click(screen.getByRole("radio", { name: "Live" }));
    expect(await screen.findByRole("alertdialog")).not.toHaveTextContent(/Shorts are ON/);
  });
});

// ── L1 ──────────────────────────────────────────────────────────────────────

const TURN_SHORT_OFF = "Turn Short off first — shorts are intraday (MIS) only.";

describe("L1 — product choice in the edit dialog", () => {
  const props = { open: true, pending: false, error: null, onOpenChange: () => {} };

  it("with Short on, CNC is disabled and says why", () => {
    render(<SymbolEditDialog {...props} symbol={sym({ allowShort: true })} onSubmit={() => {}} />);
    const cnc = screen.getByRole("radio", { name: /CNC/ });
    expect(cnc).toBeDisabled();
    expect(cnc).toHaveAccessibleDescription(TURN_SHORT_OFF);
  });

  it("with Short off, the product can be changed to CNC and is submitted", async () => {
    const onSubmit = vi.fn();
    render(<SymbolEditDialog {...props} symbol={sym({})} onSubmit={onSubmit} />);
    await userEvent.click(screen.getByRole("radio", { name: /CNC/ }));
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ symbol: "RELIANCE", product: "CNC" }));
  });

  it("the core's 400 on save reads in trader words", async () => {
    useSymbols.mockReturnValue({ data: [sym({})], isError: false });
    saveMutate.mockImplementation((_cfg, opts) =>
      opts?.onError?.(
        new CoreClientError("allowShort requires product MIS (shorts are intraday only)", 400, {
          ok: false,
          error: "allowShort requires product MIS (shorts are intraday only)",
        }),
      ),
    );
    render(<SymbolsPage />);
    await userEvent.click(screen.getByRole("button", { name: /edit/i }));
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));
    expect(await screen.findByText(TURN_SHORT_OFF)).toBeInTheDocument();
  });
});

// ── L2 ──────────────────────────────────────────────────────────────────────

describe("L2 — stage-specific timeline notes", () => {
  const ev = (seq: number, stage: string, sinceStartUs: number, durUs: number | null) => ({
    seq,
    stage,
    tsUs: sinceStartUs,
    at: "",
    durUs,
    sinceStartUs,
    sincePrevUs: 0,
    attrs: null,
  });
  const trace: CoreTraceTimeline = {
    traceId: "t",
    startedAt: "2026-11-28T04:00:00.000Z",
    startUs: 0,
    totalUs: 2_000,
    events: [
      ev(1, "webhook.received", 0, null),
      ev(2, "tv.delivery", 10, 870_000),
      ev(3, "ltp.tick_age", 20, 310_000),
      ev(4, "webhook.response", 2_000, null),
    ],
    audit: [],
    position: null,
  };

  it("TradingView delivery says it fired before reaching the server; price age says how old the price was", () => {
    render(<TraceTimeline trace={trace} />);
    const items = within(screen.getByRole("list", { name: /timeline/i })).getAllByRole("listitem");
    expect(items[1]).toHaveTextContent("Alert fired on TradingView 870 ms before it reached the server.");
    expect(items[2]).toHaveTextContent("Price was 310 ms old.");
    expect(items[2]).not.toHaveTextContent(/reached the server/);
  });
});

// ── L3 ──────────────────────────────────────────────────────────────────────

describe("L3 — stacked cards at phone width", () => {
  it("Symbols become cards with the switches, Edit and Promote reachable (no sideways table)", async () => {
    phoneWidth();
    const h = { onToggleEnabled: vi.fn(), onEdit: vi.fn(), onChangeMode: vi.fn(), onChangeSides: vi.fn() };
    render(<SymbolsTable symbols={[sym({ symbol: "SBIN" })]} {...h} />);
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    const card = within(screen.getByRole("list", { name: /symbol universe/i })).getByRole("listitem");
    expect(within(card).getByRole("switch", { name: /allow short.*SBIN/i })).toBeInTheDocument();
    await userEvent.click(within(card).getByRole("button", { name: /edit/i }));
    expect(h.onEdit).toHaveBeenCalled();
    await userEvent.click(within(card).getByRole("button", { name: /promote to live/i }));
    expect(h.onChangeMode).toHaveBeenCalledWith("SBIN", "live");
  });

  it("stage percentiles become one card per stage", () => {
    phoneWidth();
    const metrics: CoreLatencyMetrics = {
      tracing: true,
      windowSec: 86_400,
      rows: 3,
      truncated: false,
      stages: { "decide.end": { count: 3, p50: 40, p95: 60, p99: 80, max: 95 } },
      recorder: null,
      clock: null,
    };
    render(<StagePercentiles metrics={metrics} />);
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    const card = within(screen.getByRole("list", { name: /stage percentiles/i })).getByRole("listitem");
    expect(card).toHaveTextContent(/Decision made/);
    expect(card).toHaveTextContent(/p95\s*0\.06 ms/);
  });

  it("recent alerts show a swipe hint for the timings", async () => {
    const { RecentAlertsTable } = await import("@/components/latency/recent-alerts-table");
    render(
      <RecentAlertsTable
        traces={[
          {
            traceId: "t1",
            receivedAt: "2026-11-28T04:00:00.000Z",
            symbol: "SBIN",
            action: "SELL",
            strategyId: null,
            outcome: { status: 200, decision: "PLACE", reason: null },
            durationsUs: { handler: 1, decide: 1, broker: 1, tvDelivery: 1, ltpAge: 1, toFill: 1, fillToProtected: 1 },
            position: null,
            eventCount: 1,
          },
        ]}
        onOpen={() => {}}
      />,
    );
    expect(screen.getByText(/swipe the table sideways/i)).toBeInTheDocument();
  });

  it("desktop keeps the tables", () => {
    render(
      <SymbolsTable
        symbols={[sym({})]}
        onToggleEnabled={() => {}}
        onEdit={() => {}}
        onChangeMode={() => {}}
      />,
    );
    expect(screen.getByRole("table", { name: /symbol universe/i })).toBeInTheDocument();
  });
});

// ── L4 ──────────────────────────────────────────────────────────────────────

describe("L4 — clock card header warns", () => {
  const clock = {
    checkedAt: "2026-11-28T03:00:00.000Z",
    source: "chrony" as const,
    ntpEnabled: true,
    ntpSynchronized: true,
    offsetUs: 100,
    error: null,
    driftUs: 300,
  };

  it("a drifted clock shows 'Needs attention' in the header", () => {
    render(<ClockHealthCard clock={{ ...clock, driftUs: 7_000 }} instance={null} />);
    expect(screen.getByText("Needs attention")).toBeInTheDocument();
    expect(screen.getByTestId("clock-card")).toHaveAttribute("data-tone", "warn");
  });

  it("a healthy clock does not", () => {
    render(<ClockHealthCard clock={clock} instance={null} />);
    expect(screen.queryByText("Needs attention")).not.toBeInTheDocument();
    expect(screen.getByTestId("clock-card")).toHaveAttribute("data-tone", "ok");
  });
});

// ── L5 ──────────────────────────────────────────────────────────────────────

describe("L5 — root error screen", () => {
  it("explains the failure and offers a retry and a way home", async () => {
    const onRetry = vi.fn();
    render(<ErrorScreen error={new Error("boom")} onRetry={onRetry} />);
    expect(screen.getByRole("heading", { name: /something went wrong/i })).toBeInTheDocument();
    expect(screen.getByText("boom")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /home/i })).toHaveAttribute("href", "/");
    await userEvent.click(screen.getByRole("button", { name: /try again/i }));
    expect(onRetry).toHaveBeenCalled();
  });

  it("is registered as the root route's errorComponent", async () => {
    const { Route } = await import("@/routes/__root");
    expect(Route.options.errorComponent).toBeTypeOf("function");
  });
});
