import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GatewayProjectProvider } from "./gateway-project-provider";
import { getGatewayAuth } from "@/lib/gateway-auth";
import { getGatewayLoginUrl } from "@/lib/gateway-auth";

vi.stubEnv("NEXT_PUBLIC_ADK_API_URL", "/api/kady");
vi.mock("@/lib/gateway-auth", () => ({ getGatewayAuth: vi.fn(), getGatewayLoginUrl: vi.fn() }));
vi.mock("@/lib/use-projects", () => ({ ProjectProvider: ({ children }: { children: React.ReactNode }) => children }));

describe("GatewayProjectProvider", () => {
  const replace = vi.fn();
  const location = { ...window.location, pathname: "/", search: "", hash: "", replace };
  const locationSpy = vi.spyOn(window, "location", "get").mockReturnValue(location as Location);
  beforeEach(() => {
    vi.clearAllMocks();
    location.search = "";
    locationSpy.mockClear();
  });

  it("returns to Kady after an authenticated Workbench product redirect", async () => {
    location.search = "?returnTo=%2Fprojects%2Fdemo";
    vi.mocked(getGatewayAuth).mockResolvedValue({
      authenticated: true, userId: "user-1", displayName: "Research User", email: null, username: null, organization: null,
    });
    render(<GatewayProjectProvider><div>Projects</div></GatewayProjectProvider>);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/projects/demo"));
  });

  it("redirects anonymous users to the login flow", async () => {
    vi.mocked(getGatewayAuth).mockResolvedValue(null);
    render(<GatewayProjectProvider><div>Projects</div></GatewayProjectProvider>);
    await waitFor(() => expect(replace).toHaveBeenCalledWith("/auth/login?returnTo=%2F"));
  });

  it("does not silently sign in again after logout", async () => {
    location.search = "?logged_out=1";
    vi.mocked(getGatewayAuth).mockResolvedValue(null);
    render(<GatewayProjectProvider><div>Projects</div></GatewayProjectProvider>);
    expect(await screen.findByText("You have signed out")).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });

  it("restarts an OIDC login in the current tab after an incomplete Workbench logout", async () => {
    location.search = "?logout_incomplete=1";
    vi.mocked(getGatewayAuth).mockResolvedValue(null);
    vi.mocked(getGatewayLoginUrl).mockResolvedValue("https://workbench-test.deepexios.cn/oauth2/authorize?client_id=DeepexiScience");
    render(<GatewayProjectProvider><div>Projects</div></GatewayProjectProvider>);
    await waitFor(() => expect(replace).toHaveBeenCalledOnce());
    const bridge = new URL(replace.mock.calls[0][0]);
    expect(bridge.pathname).toBe("/logout-bridge");
    const target = new URL(bridge.searchParams.get("return_to") ?? "", "https://workbench-test.deepexios.cn").searchParams.get("target");
    expect(target).toBe("https://workbench-test.deepexios.cn/oauth2/authorize?client_id=DeepexiScience");
  });
});
