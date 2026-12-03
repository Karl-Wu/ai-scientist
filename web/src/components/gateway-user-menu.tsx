"use client";

import { LogOutIcon, UserRoundIcon } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { useGatewayAuth } from "@/components/gateway-project-provider";
import { useT } from "@/components/i18n-provider";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { GatewayUser } from "@/lib/gateway-auth";
import { logoutGateway } from "@/lib/gateway-auth";

export function userInitial(user: GatewayUser) {
  const label = user.displayName || user.username || user.email || "U";
  return Array.from(label.trim())[0]?.toLocaleUpperCase() || "U";
}

export function GatewayUserMenu() {
  const { user, markSignedOut } = useGatewayAuth();
  const t = useT();
  const [profileOpen, setProfileOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  if (!user) return null;
  const name = user.displayName || user.username || user.email || t("Account");

  const signOut = async () => {
    setSigningOut(true);
    try {
      const workbenchLogoutUrl = await logoutGateway();
      if (workbenchLogoutUrl) {
        window.location.assign(workbenchLogoutUrl);
        return;
      }
      markSignedOut();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("Could not sign out. Please try again."));
      setSigningOut(false);
    }
  };

  return (
    <>
      <span className="mx-1 h-5 w-px bg-border" aria-hidden />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" className="h-9 max-w-56 gap-2 px-2" aria-label={t("Account menu")}>
            <Avatar size="sm" className="bg-primary/10">
              <AvatarFallback className="bg-primary/10 text-xs font-semibold text-primary">{userInitial(user)}</AvatarFallback>
            </Avatar>
            <span className="hidden max-w-32 truncate text-xs sm:inline">{name}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuItem onSelect={() => setProfileOpen(true)}>
            <UserRoundIcon />{t("Personal information")}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={signingOut} onSelect={() => void signOut()}>
            <LogOutIcon />{signingOut ? t("Signing out…") : t("Sign out")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={profileOpen} onOpenChange={setProfileOpen}>
        <DialogContent className="sm:max-w-md" aria-describedby="gateway-profile-description">
          <DialogHeader>
            <DialogTitle>{t("Personal information")}</DialogTitle>
            <DialogDescription id="gateway-profile-description">
              {t("Account details provided by your Workbench identity.")}
            </DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-3 border-b pb-5">
            <Avatar size="lg" className="bg-primary/10">
              <AvatarFallback className="bg-primary/10 text-lg font-semibold text-primary">{userInitial(user)}</AvatarFallback>
            </Avatar>
            <div className="min-w-0">
              <p className="truncate font-medium">{name}</p>
              {user.email && <p className="truncate text-sm text-muted-foreground">{user.email}</p>}
            </div>
          </div>
          <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-4 gap-y-3 text-sm">
            <dt className="text-muted-foreground">{t("Name")}</dt><dd className="wrap-anywhere">{user.displayName || "—"}</dd>
            <dt className="text-muted-foreground">{t("Username")}</dt><dd className="wrap-anywhere">{user.username || "—"}</dd>
            <dt className="text-muted-foreground">{t("Email")}</dt><dd className="wrap-anywhere">{user.email || "—"}</dd>
            <dt className="text-muted-foreground">{t("Organization")}</dt><dd className="wrap-anywhere">{user.organization || "—"}</dd>
            <dt className="text-muted-foreground">{t("User ID")}</dt><dd className="wrap-anywhere font-mono text-xs leading-5">{user.userId}</dd>
          </dl>
        </DialogContent>
      </Dialog>
    </>
  );
}
