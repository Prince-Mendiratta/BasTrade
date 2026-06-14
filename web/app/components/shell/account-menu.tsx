import { useState } from "react";
import { useRouter } from "@tanstack/react-router";
import { LogOut, ChevronDown } from "lucide-react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { signOut } from "@/lib/auth/client";

/** Two-letter avatar fallback from an email's local part. */
function initials(email: string): string {
  const local = email.split("@")[0] ?? "";
  const letters = local.replace(/[^a-zA-Z]/g, "");
  return (letters.slice(0, 2) || "OP").toUpperCase();
}

/**
 * Operator account menu. Shows the signed-in operator's email and a working
 * sign-out that clears the Better Auth session and returns to /login.
 */
export function AccountMenu({ operatorEmail }: { operatorEmail?: string }) {
  const router = useRouter();
  const [signingOut, setSigningOut] = useState(false);
  const email = operatorEmail ?? "operator";

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await signOut();
    } finally {
      // Hard-navigate to the login route; beforeLoad will confirm no session.
      await router.navigate({ to: "/login", search: { redirect: "/" } });
      router.invalidate();
      setSigningOut(false);
    }
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          className="h-9 gap-2 px-1.5 pr-2"
          aria-label="Account menu"
        >
          <Avatar className="size-7">
            <AvatarFallback className="bg-primary/12 text-primary text-xs font-semibold">
              {initials(email)}
            </AvatarFallback>
          </Avatar>
          <ChevronDown aria-hidden="true" className="size-4 opacity-60" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel className="flex flex-col gap-0.5">
          <span className="text-sm font-medium">Operator</span>
          <span className="truncate text-xs font-normal text-muted-foreground">
            {email}
          </span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuItem
            variant="destructive"
            disabled={signingOut}
            onSelect={(e) => {
              e.preventDefault();
              void handleSignOut();
            }}
          >
            {signingOut ? <Spinner /> : <LogOut aria-hidden="true" />}
            Sign out
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
