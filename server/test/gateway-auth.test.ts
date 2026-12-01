import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet } from "jose";
import Fastify from "fastify";

import { gatewayAuthSettings, registerGatewayAuth, verifyGatewayToken } from "../src/gateway-auth.ts";
import { PROJECTS_ROOT } from "../src/config.ts";
import { buildApp } from "../src/index.ts";

const agentId = "agent-a";
const userId = "d050ee1c-5e4f-4a02-a460-754cbb995946";
const firstKey = await generateKeyPair("ES256", { extractable: true });
const secondKey = await generateKeyPair("ES256", { extractable: true });

async function publicKeys() {
  const first = await exportJWK(firstKey.publicKey);
  const second = await exportJWK(secondKey.publicKey);
  return { keys: [{ ...first, kid: "first" }, { ...second, kid: "second" }] } satisfies JSONWebKeySet;
}

function token(key = firstKey, overrides: { subject?: string; audience?: string; issuer?: string; expiration?: string; issuedAt?: number } = {}) {
  return new SignJWT({}).setProtectedHeader({ alg: "ES256", kid: key === firstKey ? "first" : "second" })
    .setSubject(overrides.subject ?? userId).setAudience(overrides.audience ?? agentId)
    .setIssuer(overrides.issuer ?? "agent-gateway").setIssuedAt(overrides.issuedAt)
    .setExpirationTime(overrides.expiration ?? "1 minute").setJti(randomUUID()).sign(key.privateKey);
}

async function appWithGatewayAuth() {
  const app = Fastify();
  registerGatewayAuth(app, { agentId, userId, issuer: "agent-gateway", publicKeys: await publicKeys() });
  app.get("/health", async () => ({ status: "ok" }));
  app.get("/projects", async () => []);
  app.post("/projects", async () => ({ created: true }));
  return app;
}

afterEach(() => {
  delete process.env.KADY_AUTH_TOKEN;
  delete process.env.KADY_AGENT_ID;
  delete process.env.KADY_OWNER_USER_ID;
  delete process.env.KADY_GATEWAY_PUBLIC_KEYS;
  delete process.env.KADY_GATEWAY_ISSUER;
});

afterAll(() => {
  fs.rmSync(PROJECTS_ROOT, { recursive: true, force: true });
});

describe("Gateway managed Agent authentication", () => {
  it("requires a complete public-key and ownership configuration", async () => {
    expect(gatewayAuthSettings({})).toBeUndefined();
    expect(() => gatewayAuthSettings({ KADY_AGENT_ID: agentId })).toThrow(/configured together/);
    expect(() => gatewayAuthSettings({ KADY_AGENT_ID: agentId, KADY_OWNER_USER_ID: userId, KADY_GATEWAY_PUBLIC_KEYS: "not json" })).toThrow(/JSON Web Key Set/);
    const privateKey = { ...(await publicKeys()).keys[0], d: "must-not-be-present" };
    expect(() => gatewayAuthSettings({ KADY_AGENT_ID: agentId, KADY_OWNER_USER_ID: userId, KADY_GATEWAY_PUBLIC_KEYS: JSON.stringify({ keys: [privateKey] }) })).toThrow(/public keys/);
    expect(gatewayAuthSettings({ KADY_AGENT_ID: agentId, KADY_OWNER_USER_ID: userId, KADY_GATEWAY_PUBLIC_KEYS: JSON.stringify(await publicKeys()) })?.agentId).toBe(agentId);
    const duplicateKeys = await publicKeys();
    duplicateKeys.keys[1].kid = "first";
    expect(() => gatewayAuthSettings({ KADY_AGENT_ID: agentId, KADY_OWNER_USER_ID: userId, KADY_GATEWAY_PUBLIC_KEYS: JSON.stringify(duplicateKeys) })).toThrow(/public keys/);
  });

  it("accepts a short-lived correctly scoped token", async () => {
    const app = await appWithGatewayAuth();
    const result = await app.inject({ url: "/projects", headers: { "x-kady-gateway-token": await token() } });
    expect(result.statusCode).toBe(200);
    await app.close();
  });

  it("rejects missing, invalid and expired tokens", async () => {
    const app = await appWithGatewayAuth();
    expect((await app.inject("/projects")).statusCode).toBe(401);
    expect((await app.inject({ url: "/projects", headers: { "x-kady-token": "legacy-token" } })).statusCode).toBe(401);
    expect((await app.inject({ url: "/projects", headers: { "x-kady-gateway-token": "invalid" } })).json()).toMatchObject({ reason: "gateway_token_invalid" });
    const expired = await token(firstKey, { issuedAt: Math.floor(Date.now() / 1000) - 3600, expiration: "1 minute" });
    expect((await app.inject({ url: "/projects", headers: { "x-kady-gateway-token": expired } })).statusCode).toBe(401);
    await app.close();
  });

  it("refuses a correctly signed token for another user", async () => {
    const app = await appWithGatewayAuth();
    const response = await app.inject({ url: "/projects", headers: { "x-kady-gateway-token": await token(firstKey, { subject: randomUUID() }) } });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ reason: "user_mismatch" });
    await app.close();
  });

  it("refuses another instance, issuer or an untrusted signing key", async () => {
    const app = Fastify();
    registerGatewayAuth(app, { agentId, userId, issuer: "agent-gateway", publicKeys: { keys: [(await publicKeys()).keys[0]] } });
    app.get("/projects", async () => []);
    for (const value of [
      await token(firstKey, { audience: "agent-b" }),
      await token(firstKey, { issuer: "untrusted-issuer" }),
      await token(secondKey),
    ]) {
      const response = await app.inject({ url: "/projects", headers: { "x-kady-gateway-token": value } });
      expect(response.statusCode).toBe(401);
    }
    await app.close();
  });

  it("supports trusted key rotation without accepting a private key", async () => {
    const settings = { agentId, userId, issuer: "agent-gateway", publicKeys: { keys: [(await publicKeys()).keys[0]] } };
    expect((await verifyGatewayToken(await token(), settings)).sub).toBe(userId);
    await expect(verifyGatewayToken(await token(secondKey), settings)).rejects.toThrow();
    const rotated = { ...settings, publicKeys: await publicKeys() };
    expect((await verifyGatewayToken(await token(secondKey), rotated)).sub).toBe(userId);
  });

  it("keeps health probes available while all business routes are protected", async () => {
    const app = await appWithGatewayAuth();
    expect((await app.inject("/health")).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: "/projects" })).statusCode).toBe(401);
    await app.close();
  });

  it("protects the complete backend and keeps child callbacks on an authenticated loopback path", async () => {
    const internalToken = "internal-child-token-0123456789abcdef";
    process.env.KADY_AGENT_ID = agentId;
    process.env.KADY_OWNER_USER_ID = userId;
    process.env.KADY_GATEWAY_PUBLIC_KEYS = JSON.stringify(await publicKeys());
    process.env.KADY_AUTH_TOKEN = internalToken;
    const app = await buildApp();
    try {
      expect((await app.inject({ url: "/projects", headers: { "x-kady-token": internalToken } })).statusCode).toBe(401);
      const accepted = await app.inject({ url: "/projects", headers: { "x-kady-gateway-token": await token() } });
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json()).toEqual([expect.objectContaining({ id: "default" })]);
      expect((await app.inject("/health")).statusCode).toBe(200);
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address();
      if (!address || typeof address === "string") throw new Error("Missing test listener");
      const base = `http://127.0.0.1:${address.port}`;
      const headers = { "x-kady-token": internalToken, "x-project-id": "default", "content-type": "application/json" };
      const meter = await fetch(`${base}/subagents/meter/admit`, { method: "POST", headers, body: JSON.stringify({ projectId: "default" }) });
      expect(meter.status).toBe(400);
      const modal = await fetch(`${base}/modal/jobs/not-a-job`, { headers });
      expect(modal.status).toBe(404);
      const memory = await fetch(`${base}/projects/default/notebook/memory/search`, { method: "POST", headers, body: "{}" });
      expect(memory.status).toBe(400);
      expect((await fetch(`${base}/projects`, { headers })).status).toBe(401);
      expect((await fetch(`${base}/modal/jobs/not-a-job`)).status).toBe(401);
      expect((await fetch(`${base}/projects/default/notebook/memory/other`, { method: "POST", headers, body: "{}" })).status).toBe(401);
      expect((await fetch(`${base}/subagents/meter/admit`, { method: "POST", headers: { ...headers, "x-kady-token": "wrong-token-0123456789" }, body: "{}" })).status).toBe(401);
    } finally {
      await app.close();
    }
  }, 30_000);

  it("does not accept an internal callback token from a remote address", async () => {
    const internalToken = "internal-child-token-0123456789abcdef";
    process.env.KADY_AUTH_TOKEN = internalToken;
    const app = Fastify();
    registerGatewayAuth(app, { agentId, userId, issuer: "agent-gateway", publicKeys: await publicKeys() });
    app.post("/subagents/meter/:action", async () => ({ accepted: true }));
    const denied = await app.inject({
      method: "POST", url: "/subagents/meter/admit", remoteAddress: "203.0.113.10",
      headers: { "x-kady-token": internalToken },
    });
    expect(denied.statusCode).toBe(401);
    await app.close();
  });
});
