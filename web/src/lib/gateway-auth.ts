import { API_BASE } from "@/lib/projects";

export type GatewayUser = {
  userId: string;
  displayName: string | null;
  email: string | null;
  username: string | null;
  organization: string | null;
};

export type AuthState = (GatewayUser & { authenticated: true }) | null;

export async function getGatewayAuth(): Promise<AuthState> {
  if (API_BASE !== "/api/kady") return null;
  const response = await fetch("/auth/me", { credentials: "same-origin", cache: "no-store" });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error("Could not check the login session.");
  return response.json();
}

export async function logoutGateway(): Promise<string | null> {
  const response = await fetch("/auth/logout", {
    method: "POST",
    credentials: "same-origin",
    headers: { "X-Kady-CSRF": "1" },
  });
  if (!response.ok) throw new Error("Could not sign out. Please try again.");
  const result = await response.json() as { workbenchLogoutUrl?: string };
  if (result.workbenchLogoutUrl !== undefined && (typeof result.workbenchLogoutUrl !== "string" || !URL.canParse(result.workbenchLogoutUrl))) {
    throw new Error("Could not sign out. Please try again.");
  }
  return result.workbenchLogoutUrl ?? null;
}

export async function getGatewayLoginUrl(): Promise<string> {
  const response = await fetch("/auth/login-url?returnTo=/", { credentials: "same-origin", cache: "no-store" });
  if (!response.ok) throw new Error("Could not start sign in. Please try again.");
  const result = await response.json() as { authorizationUrl?: string };
  if (typeof result.authorizationUrl !== "string" || !URL.canParse(result.authorizationUrl)) throw new Error("Could not start sign in. Please try again.");
  const url = new URL(result.authorizationUrl);
  if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") throw new Error("Could not start sign in. Please try again.");
  return url.toString();
}
