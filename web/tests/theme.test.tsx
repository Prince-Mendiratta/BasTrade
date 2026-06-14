import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ThemeProvider, useTheme } from "@/components/theme-provider";
import { ThemeToggle } from "@/components/shell/theme-toggle";
import { THEME_STORAGE_KEY } from "@/lib/theme";
import { setSystemPrefersDark } from "@/test/setup";

function renderWithProvider(ui: React.ReactNode) {
  return render(<ThemeProvider>{ui}</ThemeProvider>);
}

/** Probe that surfaces the resolved theme for assertions. */
function ThemeProbe() {
  const { theme, resolvedTheme } = useTheme();
  return (
    <div>
      <span data-testid="theme">{theme}</span>
      <span data-testid="resolved">{resolvedTheme}</span>
    </div>
  );
}

describe("theme system", () => {
  beforeEach(() => {
    document.documentElement.className = "";
  });

  it("reads the persisted choice on mount (dark)", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "dark");

    renderWithProvider(<ThemeProbe />);

    await waitFor(() => {
      expect(document.documentElement).toHaveClass("dark");
    });
    expect(screen.getByTestId("theme")).toHaveTextContent("dark");
    expect(screen.getByTestId("resolved")).toHaveTextContent("dark");
  });

  it("reads the persisted choice on mount (light)", async () => {
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    setSystemPrefersDark(true); // explicit choice must win over system

    renderWithProvider(<ThemeProbe />);

    await waitFor(() => {
      expect(document.documentElement).not.toHaveClass("dark");
    });
    expect(screen.getByTestId("resolved")).toHaveTextContent("light");
  });

  it("falls back to the system preference when no choice is stored", async () => {
    setSystemPrefersDark(true);

    renderWithProvider(<ThemeProbe />);

    await waitFor(() => {
      expect(document.documentElement).toHaveClass("dark");
    });
    expect(screen.getByTestId("theme")).toHaveTextContent("system");
    expect(screen.getByTestId("resolved")).toHaveTextContent("dark");
  });

  it("toggle flips the document theme and persists the choice", async () => {
    const user = userEvent.setup();
    localStorage.setItem(THEME_STORAGE_KEY, "light");

    renderWithProvider(
      <>
        <ThemeToggle />
        <ThemeProbe />
      </>,
    );

    await waitFor(() => {
      expect(document.documentElement).not.toHaveClass("dark");
    });

    const toggle = screen.getByRole("button", { name: /theme/i });
    await user.click(toggle);

    await waitFor(() => {
      expect(document.documentElement).toHaveClass("dark");
    });
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(screen.getByTestId("resolved")).toHaveTextContent("dark");

    await user.click(toggle);
    await waitFor(() => {
      expect(document.documentElement).not.toHaveClass("dark");
    });
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
  });

  it("toggle flips from the resolved system theme (no stored choice)", async () => {
    const user = userEvent.setup();
    // No stored choice → "system" mode. System resolves to dark, so the toggle
    // must flip to an explicit "light" based on the *resolved* state, not on
    // re-reading storage (which would yield "system").
    setSystemPrefersDark(true);

    renderWithProvider(
      <>
        <ThemeToggle />
        <ThemeProbe />
      </>,
    );

    await waitFor(() => {
      expect(document.documentElement).toHaveClass("dark");
    });
    expect(screen.getByTestId("theme")).toHaveTextContent("system");

    const toggle = screen.getByRole("button", { name: /theme/i });
    await user.click(toggle);

    await waitFor(() => {
      expect(document.documentElement).not.toHaveClass("dark");
    });
    expect(screen.getByTestId("theme")).toHaveTextContent("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
  });
});
