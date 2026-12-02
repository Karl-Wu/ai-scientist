import { createAgentSession, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { createSession, disposeProjectSessions, getModelRuntime } from "../src/agent/session-registry.ts";
import { attachChildSession } from "../src/agent/subagent-host.mjs";
import { ensureProjectExists } from "../src/projects.ts";

it("keeps cache refreshes within the lead's run and disables them for metered children", async () => {
  const project = "cache-warming";
  const paths = ensureProjectExists(project);
  const leadSettings = SettingsManager.inMemory({ cacheWarming: "idle" });
  const createSettings = vi.spyOn(SettingsManager, "create").mockReturnValueOnce(leadSettings);
  const lead = await createSession(project, paths).finally(() => createSettings.mockRestore());
  const modelRuntime = getModelRuntime();
  const childSettings = SettingsManager.inMemory({ cacheWarming: "idle" });
  const { session: child } = await createAgentSession({
    cwd: paths.sandbox,
    sessionManager: SessionManager.inMemory(paths.sandbox),
    settingsManager: childSettings,
    modelRuntime,
  });
  try {
    expect(lead.settingsManager.getCacheWarmingMode()).toBe("streaming");
    expect(lead.settingsManager.getGlobalSettings().cacheWarming).toBe("idle");
    lead.settingsManager.setCacheWarmingMode("off");
    expect(lead.cacheWarmingStatus?.reason).toBe("cache warming disabled");

    expect(childSettings.getCacheWarmingMode()).toBe("idle");
    attachChildSession(child, {
      cwd: paths.sandbox,
      runtime: { parentSessionId: lead.sessionId, runId: "fake-run" },
    }, modelRuntime);
    expect(child.cacheWarmingStatus?.reason).toBe("cache warming disabled");
    expect(childSettings.getGlobalSettings().cacheWarming).toBe("idle");
    childSettings.setCacheWarmingMode("streaming");
    expect(childSettings.getCacheWarmingMode()).toBe("off");
  } finally {
    child.dispose();
    await disposeProjectSessions(project);
  }
});
