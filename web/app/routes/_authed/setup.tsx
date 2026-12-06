// The old Setup page is Today's Start the day + Settings (Simple-UX). The old URL keeps working: it redirects.

import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_authed/setup")({
  beforeLoad: () => {
    throw redirect({ to: "/", replace: true });
  },
});
