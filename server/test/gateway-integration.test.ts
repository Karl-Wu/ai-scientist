import { afterEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { AgentTokenIssuer } from "../../gateway/src/agent-tokens.ts";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { registerGatewayAuth } from "../src/gateway-auth.ts";

function keyPair(kid: string) {
  const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    signingKey: JSON.stringify({ ...keys.privateKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" }),
    publicKey: { ...keys.publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" },
  };
}

function tokenIssuer(key: ReturnType<typeof keyPair>, publicKeys: ReturnType<typeof keyPair>[]) {
  return new AgentTokenIssuer({ issuer: "agent-gateway", signingKey: key.signingKey,
    publicKeys: JSON.stringify({ keys: publicKeys.map((item) => item.publicKey) }) });
}

async function agent(agentId: string, userId: string, publicKeys: ReturnType<typeof keyPair>[]) {
  const app = Fastify();
  registerGatewayAuth(app, { agentId, userId, issuer: "agent-gateway",
    publicKeys: { keys: publicKeys.map((item) => item.publicKey) } });
  app.get("/projects", async () => [{ id: "default", agentId }]);
  return app;
}

describe("Gateway to Agent integration", () => {
  afterEach(() => {
    delete process.env.KADY_AUTH_TOKEN;
  });

  it("accepts the issuer's token and rejects the same token at another user's Agent", async () => {
    const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const kid = "integration-key";
    const privateJwk = { ...keys.privateKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" };
    const publicKeys = { keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" }] };
    const issuer = new AgentTokenIssuer({ issuer: "agent-gateway", signingKey: JSON.stringify(privateJwk), publicKeys: JSON.stringify(publicKeys) });
    const userId = randomUUID();
    const makeAgent = async (ownerId: string) => {
      const app = Fastify();
      registerGatewayAuth(app, { agentId: "agent-a", userId: ownerId, issuer: "agent-gateway", publicKeys });
      app.get("/projects", async () => [{ id: "default" }]);
      return app;
    };
    const token = await issuer.issue(userId, "agent-a");
    const owner = await makeAgent(userId);
    const other = await makeAgent(randomUUID());
    expect((await owner.inject({ url: "/projects", headers: { "x-kady-gateway-token": token } })).statusCode).toBe(200);
    const rejected = await other.inject({ url: "/projects", headers: { "x-kady-gateway-token": token } });
    expect(rejected.statusCode).toBe(403);
    expect(rejected.json()).toMatchObject({ reason: "user_mismatch" });
    await owner.close();
    await other.close();
  });

  it("isolates two user Agents when a route points at the other instance", async () => {
    const key = keyPair("two-agent-key");
    const firstUser = randomUUID();
    const secondUser = randomUUID();
    const first = await agent("agent-a", firstUser, [key]);
    const second = await agent("agent-b", secondUser, [key]);
    try {
      const issuer = tokenIssuer(key, [key]);
      const firstToken = await issuer.issue(firstUser, "agent-a");
      const secondToken = await issuer.issue(secondUser, "agent-b");
      expect((await first.inject({ url: "/projects", headers: { "x-kady-gateway-token": firstToken } })).json()[0].agentId).toBe("agent-a");
      expect((await second.inject({ url: "/projects", headers: { "x-kady-gateway-token": secondToken } })).json()[0].agentId).toBe("agent-b");
      for (const [target, token] of [[second, firstToken], [first, secondToken]] as const) {
        const response = await target.inject({ url: "/projects", headers: { "x-kady-gateway-token": token } });
        expect(response.statusCode).toBe(401);
        expect(response.json()).toMatchObject({ reason: "gateway_token_invalid" });
      }
    } finally {
      await first.close();
      await second.close();
    }
  });

  it("rotates signing keys without interrupting either user's Agent", async () => {
    const oldKey = keyPair("old-key");
    const newKey = keyPair("new-key");
    const userId = randomUUID();
    const makeRequest = async (app: Awaited<ReturnType<typeof agent>>, issuer: AgentTokenIssuer) =>
      app.inject({ url: "/projects", headers: { "x-kady-gateway-token": await issuer.issue(userId, "agent-a") } });
    const initialAgent = await agent("agent-a", userId, [oldKey]);
    try {
      const oldIssuer = tokenIssuer(oldKey, [oldKey]);
      expect((await makeRequest(initialAgent, oldIssuer)).statusCode).toBe(200);
      expect((await makeRequest(initialAgent, tokenIssuer(newKey, [oldKey, newKey]))).statusCode).toBe(401);
    } finally {
      await initialAgent.close();
    }

    const bothKeysAgent = await agent("agent-a", userId, [oldKey, newKey]);
    try {
      const oldIssuer = tokenIssuer(oldKey, [oldKey, newKey]);
      const newIssuer = tokenIssuer(newKey, [oldKey, newKey]);
      expect((await makeRequest(bothKeysAgent, oldIssuer)).statusCode).toBe(200);
      expect((await makeRequest(bothKeysAgent, newIssuer)).statusCode).toBe(200);
    } finally {
      await bothKeysAgent.close();
    }

    const newKeyOnlyAgent = await agent("agent-a", userId, [newKey]);
    try {
      expect((await makeRequest(newKeyOnlyAgent, tokenIssuer(newKey, [newKey]))).statusCode).toBe(200);
      expect((await makeRequest(newKeyOnlyAgent, tokenIssuer(oldKey, [oldKey]))).statusCode).toBe(401);
    } finally {
      await newKeyOnlyAgent.close();
    }
  });
});
