import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GatewayUserMenu, userInitial } from "./gateway-user-menu";
import { logoutGateway } from "@/lib/gateway-auth";

const navigate = vi.fn();
vi.stubGlobal("location", { ...window.location, assign: navigate });

const auth = {
  user: {
    userId: "d050ee1c-5e4f-4a02-a460-754cbb995946",
    displayName: "研究用户",
    email: "research@example.com",
    username: "researcher",
    organization: "Research Lab",
  },
  markSignedOut: vi.fn(),
};

vi.mock("@/components/gateway-project-provider", () => ({
  useGatewayAuth: () => auth,
}));

vi.mock("@/lib/gateway-auth", () => ({ logoutGateway: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

describe("GatewayUserMenu", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(logoutGateway).mockResolvedValue("https://workbench-test.deepexios.cn/logout-bridge");
  });

  it("shows the user's name and opens their profile", async () => {
    const user = userEvent.setup();
    render(<GatewayUserMenu />);
    expect(screen.getByRole("button", { name: "Account menu" })).toHaveTextContent("研究用户");
    await user.click(screen.getByRole("button", { name: "Account menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Personal information" }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    expect(screen.getAllByText("research@example.com")).toHaveLength(2);
    expect(screen.getByText("Research Lab")).toBeInTheDocument();
    expect(screen.getByText(auth.user.userId)).toBeInTheDocument();
  });

  it("signs out locally and redirects to the Workbench logout bridge", async () => {
    const user = userEvent.setup();
    render(<GatewayUserMenu />);
    await user.click(screen.getByRole("button", { name: "Account menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Sign out" }));
    await waitFor(() => expect(logoutGateway).toHaveBeenCalledOnce());
    expect(navigate).toHaveBeenCalledWith("https://workbench-test.deepexios.cn/logout-bridge");
    expect(auth.markSignedOut).not.toHaveBeenCalled();
  });

  it("keeps the session open when sign out fails", async () => {
    const user = userEvent.setup();
    vi.mocked(logoutGateway).mockRejectedValue(new Error("Network unavailable"));
    render(<GatewayUserMenu />);
    await user.click(screen.getByRole("button", { name: "Account menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Sign out" }));
    await waitFor(() => expect(logoutGateway).toHaveBeenCalledOnce());
    expect(auth.markSignedOut).not.toHaveBeenCalled();
  });

  it("uses the first character for the avatar", () => {
    expect(userInitial(auth.user)).toBe("研");
    expect(userInitial({ ...auth.user, displayName: null, username: "researcher" })).toBe("R");
  });
});
