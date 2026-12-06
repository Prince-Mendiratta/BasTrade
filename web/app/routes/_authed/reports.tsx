// The old Reports page is the Reports tab on Trades (Simple-UX). The old URL keeps working: it redirects.

import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_authed/reports")({
  beforeLoad: () => {
    throw redirect({ to: "/trades", search: { tab: "reports" }, replace: true });
  },
});
