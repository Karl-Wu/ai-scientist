import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalAgentManager } from "../src/local-agents.ts";
import { RegistryError, type AgentRegistry } from "../src/registry.ts";
import { readConfig } from "../src/config.ts";

function token() {
  const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const kid = "local-test";
  return { issuer: "agent-gateway", signingKey: JSON.stringify({ ...keys.privateKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" }),
    publicKeys: JSON.stringify({ keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" }] }) };
}

test("a signed-in user receives one persistent isolated local Agent", async (t) => {
  const firstUser = randomUUID();
  const secondUser = randomUUID();
  const registrations = new Map<string, { agentId: string; userId: string; endpoint: URL }>();
  const registry = {
    resolve: async (userId: string) => registrations.get(userId) ?? (() => { throw new RegistryError("agent_not_registered", 404, "missing"); })(),
    register: async (input: { agentId: string; userId: string; endpoint: string }) => {
      const agent = { agentId: input.agentId, userId: input.userId, endpoint: new URL(input.endpoint) };
      registrations.set(input.userId, agent);
    },
    localRegistrations: async () => [...registrations.values()],
  } as unknown as AgentRegistry;
  const root = mkdtempSync(join(tmpdir(), "local-agent-test-"));
  const config = readConfig({ GATEWAY_CONFIG_FILE: "local-test.json" }, () => JSON.stringify({ databaseUrl: "postgres://db/gateway", publicOrigin: "http://localhost:3000", localStateRoot: root }));
  const manager = new LocalAgentManager(registry, token(), config, root, 25000);
  t.after(() => { manager.stop(); rmSync(root, { recursive: true, force: true }); });
  await Promise.all([manager.ensure(firstUser), manager.ensure(firstUser)]);
  assert.equal(registrations.size, 1);
  assert.equal(registrations.get(firstUser)?.endpoint.port, "25000");
  await manager.ensure(secondUser);
  assert.equal(registrations.size, 2);
  assert.equal(registrations.get(secondUser)?.endpoint.port, "25001");
  assert.notEqual(registrations.get(firstUser)?.agentId, registrations.get(secondUser)?.agentId);
  manager.stop();
  const restored = new LocalAgentManager(registry, token(), config, root, 25000);
  t.after(() => restored.stop());
  await restored.restore();
  await restored.ensure(firstUser);
  await restored.ensure(secondUser);
  assert.equal(registrations.size, 2);
});
