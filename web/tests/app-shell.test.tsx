import { describe, it, expect } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ThemeProvider } from "@/components/theme-provider";
import { AppShell } from "@/components/shell/app-shell";
import { NAV_ITEMS } from "@/components/shell/nav-items";
import { renderWithRouter } from "@/test/router-utils";

function renderShell(initialLocation = "/") {
  return renderWithRouter(

    <ThemeProvider>
      <AppShell>
        <div data-testid="content">Page content</div>
      </AppShell>
    </ThemeProvider>,
    { initialLocation },
  );
}

/** The active nav Link for a given label (TanStack Router sets data-status). */
function activeNavLink() {
  return screen
    .getByRole("navigation", { name: /primary/i })
    .querySelector('[data-status="active"]');
}

describe("app shell", () => {
  it("renders all primary nav items", async () => {
    await renderShell("/");
    const nav = screen.getByRole("navigation", { name: /primary/i });
    for (const item of NAV_ITEMS) {
      expect(within(nav).getByRole("link", { name: item.label })).toBeInTheDocument();
    }
    expect(within(nav).getAllByRole("link")).toHaveLength(NAV_ITEMS.length);
  });

  it("renders the main content area and top-bar controls", async () => {
    await renderShell("/");
    expect(screen.getByTestId("content")).toHaveTextContent("Page content");
    expect(
      screen.getByRole("button", { name: /theme/i }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /account menu/i })).toBeInTheDocument();
    expect(screen.getByRole("status", { name: /trading mode/i })).toBeInTheDocument();
  });

  it("highlights the active route (Home at /)", async () => {
    await renderShell("/");
    const active = activeNavLink();
    expect(active).toHaveTextContent("Home");
    expect(active).toHaveAttribute("aria-current", "page");
  });

  it("highlights the active route (Reports at /reports)", async () => {
    await renderShell("/reports");
    const active = activeNavLink();
    expect(active).toHaveTextContent("Reports");
    // Non-active items must not carry the active marker.
    const home = screen.getByRole("link", { name: "Home" });
    expect(home).not.toHaveAttribute("data-status", "active");
  });

  it("shows the page title for the active route", async () => {
    await renderShell("/settings");
    expect(
      screen.getByRole("heading", { level: 1, name: "Settings" }),
    ).toBeInTheDocument();
  });

  it("exposes a mobile navigation trigger", async () => {
    await renderShell("/");
    expect(
      screen.getByRole("button", { name: /open navigation menu/i }),
    ).toBeInTheDocument();
  });

  it("navigates and updates the active highlight on click", async () => {
    const user = userEvent.setup();
    const { router } = await renderShell("/");

    await user.click(screen.getByRole("link", { name: "Positions" }));

    expect(router.state.location.pathname).toBe("/positions");
    expect(activeNavLink()).toHaveTextContent("Positions");
  });
});
