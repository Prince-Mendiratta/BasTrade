// TanStack Start instance options (discovered as the "start" entry in app/).
//
// SECURITY — two global middlewares:
//   • requestMiddleware: Start's CSRF check for server-fn requests. Defining a
//     start instance REPLACES Start's default CSRF middleware, so it is
//     registered explicitly here (server-tests/session-middleware.test.ts pins it).
//   • functionMiddleware: requireSessionMiddleware FIRST — default-deny for every
//     server function except fetchSession (see lib/auth/session-middleware.ts).

import { createCsrfMiddleware, createStart } from "@tanstack/react-start";
import { requireSessionMiddleware } from "@/lib/auth/session-middleware";

const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

export const startInstance = createStart(() => ({
  requestMiddleware: [csrfMiddleware],
  functionMiddleware: [requireSessionMiddleware],
}));
