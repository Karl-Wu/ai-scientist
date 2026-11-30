"use client";

import { createContext, useContext, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/components/i18n-provider";
import { ProjectProvider } from "@/lib/use-projects";
import { getGatewayAuth, getGatewayLoginUrl, type GatewayUser } from "@/lib/gateway-auth";

type GatewayAuthContextValue = {
  user: GatewayUser | null;
  markSignedOut: () => void;
};

const GatewayAuthContext = createContext<GatewayAuthContextValue>({ user: null, markSignedOut: () => {} });

export function useGatewayAuth() {
  return useContext(GatewayAuthContext);
}

export function GatewayProjectProvider({ children }: { children: React.ReactNode }) {
  const t = useT();
  const gatewayEnabled = process.env.NEXT_PUBLIC_ADK_API_URL === "/api/kady";
  const [ready, setReady] = useState(!gatewayEnabled);
  const [user, setUser] = useState<GatewayUser | null>(null);
  const [signedOut, setSignedOut] = useState(() => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("logged_out") === "1");
  const [logoutIncomplete, setLogoutIncomplete] = useState(() => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("logout_incomplete") === "1");
  const loginRedirecting = typeof window !== "undefined" && new URLSearchParams(window.location.search).has("returnTo");
  const [loginError, setLoginError] = useState(false);
  useEffect(() => {
    if (!gatewayEnabled) return;
    let mounted = true;
    void getGatewayAuth().then((auth) => {
      if (!mounted) return;
      setUser(auth);
      setReady(true);
      const query = new URLSearchParams(window.location.search);
      const returnTo = query.get("returnTo");
      if (auth && returnTo && returnTo.startsWith("/") && !returnTo.startsWith("//")) {
        window.location.replace(returnTo);
      }
    }).catch(() => { if (mounted) { setReady(true); } });
    return () => { mounted = false; };
  }, [gatewayEnabled]);
  useEffect(() => {
    if (!ready || !gatewayEnabled || user || signedOut || logoutIncomplete || loginRedirecting) return;
    const returnTo = window.location.pathname === "/" && !window.location.search && !window.location.hash
      ? "/"
      : `${window.location.pathname}${window.location.search}${window.location.hash}`;
    window.location.replace(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
  }, [gatewayEnabled, loginRedirecting, logoutIncomplete, ready, signedOut, user]);
  useEffect(() => {
    if (!gatewayEnabled || !logoutIncomplete) return;
    let mounted = true;
    const retryWorkbenchLogin = async () => {
      try {
        const authorizationUrl = await getGatewayLoginUrl();
        const target = `/auth/oidc-login?target=${encodeURIComponent(authorizationUrl)}`;
        const bridge = new URL("https://workbench-test.deepexios.cn/logout-bridge");
        bridge.searchParams.set("productCode", "DeepexiScience");
        bridge.searchParams.set("env", "test");
        bridge.searchParams.set("return_to", target);
        if (mounted) window.location.replace(bridge.toString());
      } catch {
        if (mounted) setLoginError(true);
      }
    };
    void retryWorkbenchLogin();
    return () => { mounted = false; };
  }, [gatewayEnabled, logoutIncomplete]);
  if (!ready) return null;
  if (gatewayEnabled && !user && loginRedirecting) {
    return <main className="flex min-h-screen items-center justify-center p-6 text-sm text-muted-foreground">{t("Returning to Kady…")}</main>;
  }
  if (gatewayEnabled && !user && !signedOut && !logoutIncomplete) {
    return <main className="flex min-h-screen items-center justify-center p-6 text-sm text-muted-foreground">{t("Redirecting to sign in…")}</main>;
  }
  if (gatewayEnabled && !user && (signedOut || logoutIncomplete)) {
    return (
      <main className="flex min-h-screen items-center justify-center p-6">
        <section className="w-full max-w-md rounded-lg border bg-background p-8 text-center shadow-sm">
          <h1 className="text-xl font-semibold">{t(logoutIncomplete ? "Workbench sign-out was not completed" : "You have signed out")}</h1>
          <p className="mt-3 text-sm leading-6 text-muted-foreground">
            {t(logoutIncomplete
              ? "Your Kady session is closed, but Workbench may still be signed in. Please sign out of Workbench before sharing this browser."
              : "Your Kady and Workbench sign-out flow has completed.")}
          </p>
          {logoutIncomplete
            ? <p className="mt-5 text-sm text-muted-foreground">{t(loginError ? "Could not start sign in. Please try again." : "Preparing Workbench sign in…")}</p>
            : <Button className="mt-6" onClick={() => { window.location.href = "/auth/login?returnTo=/"; }}>{t("Sign in again")}</Button>}
        </section>
      </main>
    );
  }
  return (
    <GatewayAuthContext.Provider value={{ user, markSignedOut: () => { setUser(null); setSignedOut(true); } }}>
      <ProjectProvider>{children}</ProjectProvider>
    </GatewayAuthContext.Provider>
  );
}
