// The old Futures page is Settings → Money & risk + Advanced (Simple-UX). The old URL keeps working: it redirects.

import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_authed/futures")({
  beforeLoad: () => {
    throw redirect({ to: "/settings", hash: "advanced", replace: true });
  },
});
