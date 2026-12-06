// The old Positions page is Trades (Simple-UX). The old URL keeps working: it redirects.

import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_authed/positions")({
  beforeLoad: () => {
    throw redirect({ to: "/trades", search: { tab: "open" }, replace: true });
  },
});
