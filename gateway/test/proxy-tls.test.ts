import { createServer } from "node:https";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import selfsigned from "selfsigned";
import { AgentTokenIssuer } from "../src/agent-tokens.ts";
import { AgentProxy } from "../src/proxy.ts";
import { buildGateway } from "../src/app.ts";
import { SessionService } from "../src/sessions.ts";
import type { LookupFunction } from "node:net";
import { generateKeyPairSync } from "node:crypto";
import type { AgentRegistry } from "../src/registry.ts";
import type { FastifyReply } from "fastify";

function tokenSettings() {
  const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const kid = "tls-test-key";
  return {
    issuer: "agent-gateway",
    signingKey: JSON.stringify({ ...keys.privateKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" }),
    publicKeys: JSON.stringify({ keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" }] }),
  };
}

test("Agent HTTPS certificates are checked against the configured CA", async (t) => {
  const certificate = await selfsigned.generate([{ name: "commonName", value: "agent-a" }], {
    notAfterDate: new Date(Date.now() + 86400_000),
    algorithm: "sha256",
    keySize: 2048,
    extensions: [{ name: "subjectAltName", altNames: [{ type: 2, value: "agent-a" }] }],
  });
  const upstream = createServer({ key: certificate.private, cert: certificate.cert }, (_request, response) => response.end("ok"));
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("No TLS test listener");
  const userId = randomUUID();
  const activeSessions = new Map<string, string>();
  const database = { query: async (sql: string, params?: unknown[]) => {
    if (sql.startsWith("INSERT INTO login_sessions")) activeSessions.set(String(params![0]), String(params![1]));
    const owner = activeSessions.get(String(params![0]));
    return { rows: owner ? [{ user_id: owner }] : [], rowCount: owner ? 1 : 0 };
  } };
  const sessions = new SessionService(database as ConstructorParameters<typeof SessionService>[0], false, "https://agent.example.com");
  let cookie = "";
  await sessions.create({ setCookie: (name: string, value: string) => { cookie = `${name}=${value}`; } } as FastifyReply, userId);
  const registry = { resolve: async () => ({ agentId: "agent-a", userId, endpoint: new URL(`https://agent-a:${address.port}`) }) };
  const tokens = new AgentTokenIssuer(tokenSettings());
  const lookup: LookupFunction = (_hostname, options, callback) => {
    if (typeof options === "object" && options.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
    else callback(null, "127.0.0.1", 4);
  };
  const agentRegistry = registry as unknown as AgentRegistry;
  const trusted = buildGateway(async () => {}, undefined, sessions, agentRegistry, new AgentProxy(sessions, agentRegistry, tokens, certificate.cert, lookup));
  await trusted.listen({ port: 0, host: "127.0.0.1" });
  const trustedAddress = trusted.server.address();
  if (!trustedAddress || typeof trustedAddress === "string") throw new Error("No Gateway listener");
  t.after(async () => {
    await trusted.close();
    await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
  });
  const response = await fetch(`http://127.0.0.1:${trustedAddress.port}/api/kady/projects`, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "ok");
  const untrusted = buildGateway(async () => {}, undefined, sessions, agentRegistry, new AgentProxy(sessions, agentRegistry, tokens, "-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----\n", lookup));
  await untrusted.listen({ port: 0, host: "127.0.0.1" });
  const untrustedAddress = untrusted.server.address();
  if (!untrustedAddress || typeof untrustedAddress === "string") throw new Error("No untrusted Gateway listener");
  t.after(() => untrusted.close());
  const rejected = await fetch(`http://127.0.0.1:${untrustedAddress.port}/api/kady/projects`, { headers: { cookie } });
  assert.equal(rejected.status, 502);
  assert.deepEqual(await rejected.json(), { error: "backend_unreachable" });
});
