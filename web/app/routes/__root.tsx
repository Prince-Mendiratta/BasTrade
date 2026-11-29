import type { ReactNode } from "react";
import {
  createRootRoute,
  HeadContent,
  Outlet,
  Scripts,
} from "@tanstack/react-router";
import { QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "@/components/theme-provider";
import { Toaster } from "@/components/ui/sonner";
import { RouteErrorComponent } from "@/components/root-error";
import { getQueryClient } from "@/lib/query-client";
import { themeInitScript } from "@/lib/theme";
import appCss from "@/styles/app.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "BasTrade — Control Plane" },
      {
        name: "description",
        content: "Operator control plane for the BasTrade trading bridge.",
      },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" },
      { rel: "preconnect", href: "https://fonts.googleapis.com" },
      {
        rel: "preconnect",
        href: "https://fonts.gstatic.com",
        crossOrigin: "anonymous",
      },
      {
        // Wise typography: Inter for body/utility, Manrope (heavy) as the
        // "Wise Sans" display substitute for headings, Fira Code for numerics.
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Fira+Code:wght@400;500;600&family=Inter:wght@400;500;600;700&family=Manrope:wght@600;700;800&display=swap",
      },
    ],
    scripts: [
      // Set the theme class before hydration to prevent a flash (FOUC).
      { children: themeInitScript },
    ],
  }),
  component: RootComponent,
  // L5 — if the root itself fails, still render a full document with the error screen.
  errorComponent: (props) => (
    <RootDocument>
      <RouteErrorComponent {...props} />
    </RootDocument>
  ),
});

function RootComponent() {
  const queryClient = getQueryClient();
  return (
    <RootDocument>
      {/* The shell lives in the _authed layout; /login renders bare here. */}
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <Outlet />
          {/* Global toast surface for mutation feedback (Batch 5). */}
          <Toaster position="bottom-right" richColors closeButton />
        </ThemeProvider>
      </QueryClientProvider>
    </RootDocument>
  );
}

function RootDocument({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}
