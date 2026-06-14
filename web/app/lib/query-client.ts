// A single browser QueryClient (created once and reused across navigations) and a
// per-render factory for the server. Sharing one client on the browser keeps the
// cache warm between route changes; the server makes a fresh one each render so
// no cache is shared between requests/operators.

import { QueryClient } from "@tanstack/react-query";

function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // A non-zero default keeps the very first client render from immediately
        // refetching what SSR already produced; per-query options refine this.
        staleTime: 2_000,
        retry: 1,
        refetchOnWindowFocus: false,
      },
    },
  });
}

let browserQueryClient: QueryClient | undefined;

/** Get the QueryClient: a per-render one on the server, a singleton in the browser. */
export function getQueryClient(): QueryClient {
  if (typeof window === "undefined") {
    // Server: always a fresh client so request state never leaks between users.
    return makeQueryClient();
  }
  // Browser: reuse one client across the app's lifetime.
  browserQueryClient ??= makeQueryClient();
  return browserQueryClient;
}
