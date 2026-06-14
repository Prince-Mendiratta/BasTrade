import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, vi } from "vitest";
import { cleanup } from "@testing-library/react";

// jsdom does not implement matchMedia; the theme system relies on it to read
// the user's system color-scheme preference. Provide a controllable stub.
type MediaListener = (e: MediaQueryListEvent) => void;

interface MatchMediaState {
  matches: boolean;
}

const mediaState: MatchMediaState = { matches: false };
const listeners = new Set<MediaListener>();

export function setSystemPrefersDark(prefersDark: boolean) {
  mediaState.matches = prefersDark;
  const event = { matches: prefersDark } as MediaQueryListEvent;
  for (const listener of listeners) listener(event);
}

// recharts' ResponsiveContainer observes its parent via ResizeObserver, which
// jsdom does not implement. Provide a no-op stub so charts mount in tests (they
// fall back to ChartContainer's initialDimension for their size).
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
if (!("ResizeObserver" in globalThis)) {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
}

beforeEach(() => {
  mediaState.matches = false;
  listeners.clear();
  localStorage.clear();
  document.documentElement.className = "";
  document.documentElement.style.colorScheme = "";

  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query.includes("dark") ? mediaState.matches : false,
      media: query,
      onchange: null,
      addEventListener: (_: string, cb: MediaListener) => listeners.add(cb),
      removeEventListener: (_: string, cb: MediaListener) =>
        listeners.delete(cb),
      addListener: (cb: MediaListener) => listeners.add(cb),
      removeListener: (cb: MediaListener) => listeners.delete(cb),
      dispatchEvent: () => true,
    })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
