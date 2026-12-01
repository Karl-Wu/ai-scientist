import { afterEach, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { AgentTokenIssuer } from "../../gateway/src/agent-tokens.ts";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { registerGatewayAuth } from "../src/gateway-auth.ts";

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
});
