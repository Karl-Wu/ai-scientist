import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { jwtVerify } from "jose";
import { AgentTokenIssuer } from "../src/agent-tokens.ts";
import { AgentProxy } from "../src/proxy.ts";
import { buildGateway } from "../src/app.ts";
import { SessionService } from "../src/sessions.ts";
import type { AgentRegistry } from "../src/registry.ts";
import type { FastifyReply } from "fastify";
import type { LookupFunction } from "node:net";

export const userId = randomUUID();
export const agentId = "agent-a";
const publicOrigin = "https://agent.example.com";

export function credentials() {
  const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const privateJwk = keys.privateKey.export({ format: "jwk" });
  const publicJwk = keys.publicKey.export({ format: "jwk" });
  const kid = "test-key";
  return {
    settings: {
      issuer: "agent-gateway",
      signingKey: JSON.stringify({ ...privateJwk, kid, alg: "ES256", use: "sig" }),
      publicKeys: JSON.stringify({ keys: [{ ...publicJwk, kid, alg: "ES256", use: "sig" }] }),
    },
    key: keys.publicKey,
  };
}

export async function testSessions() {
  const activeSessions = new Map<string, string>();
  const database = { query: async (sql: string, params?: unknown[]) => {
    if (sql.startsWith("INSERT INTO login_sessions")) {
      activeSessions.set(String(params![0]), String(params![1]));
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("SELECT s.user_id")) {
      const owner = activeSessions.get(String(params![0]));
      return { rows: owner ? [{ user_id: owner }] : [], rowCount: owner ? 1 : 0 };
    }
    if (sql.startsWith("UPDATE login_sessions SET revoked_at")) {
      activeSessions.delete(String(params![0]));
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  } };
  const sessions = new SessionService(database as ConstructorParameters<typeof SessionService>[0], false, publicOrigin);
  const login = async (owner: string) => {
    let cookie = "";
    await sessions.create({ setCookie: (name: string, value: string) => { cookie = `${name}=${value}`; } } as FastifyReply, owner);
    return cookie;
  };
  return { sessions, activeSessions, login };
}

export async function gatewayWithSession(endpoint: string, settings: ConstructorParameters<typeof AgentTokenIssuer>[0], ca?: string) {
  const { sessions, activeSessions, login } = await testSessions();
  const cookie = await login(userId);
  const registry = { resolve: async (owner: string) => ({ agentId, userId: owner, endpoint: new URL(endpoint) }) } as unknown as AgentRegistry;
  const lookup: LookupFunction = (_hostname, options, callback) => {
    const all = typeof options === "object" && options.all;
    if (all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
    else callback(null, "127.0.0.1", 4);
  };
  const app = buildGateway(async () => {}, undefined, sessions, registry, new AgentProxy(sessions, registry, new AgentTokenIssuer(settings), ca, lookup));
  return { app, cookie, activeSessions };
}

export async function listening(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test listener");
  return `http://127.0.0.1:${address.port}`;
}

export async function close(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test("Agent tokens use the registered audience and owner", async () => {
  const { settings, key } = credentials();
  const token = await new AgentTokenIssuer(settings).issue(userId, agentId);
  const { payload, protectedHeader } = await jwtVerify(token, key, { issuer: "agent-gateway", audience: agentId, requiredClaims: ["iat", "exp", "jti", "sub"] });
  assert.equal(payload.sub, userId);
  assert.equal(payload.exp! - payload.iat!, 60);
  assert.equal(protectedHeader.kid, "test-key");
  const foreignKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey;
  await assert.rejects(jwtVerify(token, foreignKey));
});

test("Agent tokens reject a mismatched public key with the same key ID", async () => {
  const { settings } = credentials();
  const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey.export({ format: "jwk" });
  await assert.rejects(new AgentTokenIssuer({ ...settings, publicKeys: JSON.stringify({ keys: [{ ...other, kid: "test-key", alg: "ES256", use: "sig" }] }) }).issue(userId, agentId),
    /public key matching/);
});

test("proxy targets cannot change the registered Agent origin", () => {
  const endpoint = new URL("https://agent-a.agents.svc:8000/");
  assert.equal(AgentProxy.target(endpoint, "/api/kady/projects?lang=zh_CN").toString(), "https://agent-a.agents.svc:8000/projects?lang=zh_CN");
  assert.equal(AgentProxy.target(endpoint, "/api/kady/sandbox/file?path=user_data%2Ftable.csv").toString(),
    "https://agent-a.agents.svc:8000/sandbox/file?path=user_data%2Ftable.csv");
  assert.equal(AgentProxy.target(endpoint, "/api/kady/sandbox/file?path=user_data%5Ctable.csv").toString(),
    "https://agent-a.agents.svc:8000/sandbox/file?path=user_data%5Ctable.csv");
  for (const url of ["/api/kady//other.example/projects", "/api/kady/\\other.example/projects", "/api/kady/%2f%2fother.example/projects"]) {
    assert.throws(() => AgentProxy.target(endpoint, url), /invalid_request_path/);
  }
});

test("dynamic proxy strips credentials, preserves the route and streams SSE", async (t) => {
  const received: { path?: string; headers?: IncomingMessage["headers"]; body?: string; payload?: Record<string, unknown> } = {};
  const { settings, key } = credentials();
  const upstream = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    received.path = request.url;
    received.headers = request.headers;
    try {
      const result = await jwtVerify(String(request.headers["x-kady-gateway-token"]), key, { issuer: "agent-gateway", audience: agentId, requiredClaims: ["sub", "iat", "exp", "jti"] });
      received.payload = result.payload;
    } catch {
      response.writeHead(401).end(JSON.stringify({ error: "gateway_token_invalid" }));
      return;
    }
    if (request.url?.startsWith("/sessions/s1/run")) {
      response.writeHead(200, { "content-type": "text/event-stream", "set-cookie": "must-not-leak=1" });
      response.write("data: one\n\n");
      await new Promise((resolve) => setTimeout(resolve, 30));
      response.end("data: two\n\n");
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    received.body = body;
    response.writeHead(200, { "content-type": "application/octet-stream" });
    response.end(Buffer.from([0, 1, 2, 255]));
  });
  const { app, cookie, activeSessions } = await gatewayWithSession(await listening(upstream), settings);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("No Gateway listener");
  const gatewayUrl = `http://127.0.0.1:${address.port}`;
  t.after(async () => { await app.close(); await close(upstream); });

  assert.equal((await fetch(`${gatewayUrl}/api/kady/projects`)).status, 401);
  assert.equal((await fetch(`${gatewayUrl}/api/kady/projects`, { headers: { cookie, "x-user-id": "attacker", "x-kady-token": "attacker" } })).status, 200);
  assert.equal(received.path, "/projects");
  assert.equal(received.headers?.cookie, undefined);
  assert.equal(received.headers?.["x-user-id"], undefined);
  assert.equal(received.headers?.["x-kady-token"], undefined);
  assert.equal(received.headers?.origin, publicOrigin);
  assert.equal(received.payload?.sub, userId);
  assert.equal(received.payload?.aud, agentId);

  const blocked = await fetch(`${gatewayUrl}/api/kady/projects`, { method: "POST", headers: { cookie, "content-type": "application/json" }, body: "{}" });
  await blocked.arrayBuffer();
  assert.equal(blocked.status, 403);
  const post = await fetch(`${gatewayUrl}/api/kady/projects?lang=zh_CN`, { method: "POST", headers: { "content-type": "application/json", origin: publicOrigin, "x-kady-csrf": "1", cookie, "x-user-id": "attacker", authorization: "Bearer attacker" }, body: JSON.stringify({ name: "research" }) });
  assert.equal(post.status, 200);
  assert.equal(Buffer.from(await post.arrayBuffer()).equals(Buffer.from([0, 1, 2, 255])), true);
  assert.equal(received.path, "/projects?lang=zh_CN");
  assert.equal(received.body, JSON.stringify({ name: "research" }));
  assert.equal(received.headers?.cookie, undefined);
  assert.equal(received.headers?.authorization, undefined);
  assert.equal(received.headers?.["x-user-id"], undefined);

  const sse = await fetch(`${gatewayUrl}/api/kady/sessions/s1/run`, { headers: { cookie } });
  assert.equal(sse.status, 200);
  assert.match(await sse.text(), /data: one[\s\S]*data: two/);
  assert.equal(sse.headers.get("x-accel-buffering"), "no");
  assert.equal(sse.headers.get("set-cookie"), null);
  const sessionHash = createHash("sha256").update(cookie.split("=", 2)[1]).digest("hex");
  activeSessions.delete(sessionHash);
  assert.equal((await fetch(`${gatewayUrl}/api/kady/projects`, { headers: { cookie } })).status, 401);
});

test("two signed-in users are resolved to their own Agent identities", async (t) => {
  const secondUser: string = randomUUID();
  const owners: unknown[] = [];
  const { settings, key } = credentials();
  const makeAgent = (expectedAgent: string) => createServer(async (request, response) => {
    const token = String(request.headers["x-kady-gateway-token"]);
    const result = await jwtVerify(token, key, { issuer: "agent-gateway", audience: expectedAgent });
    owners.push(result.payload);
    response.end(JSON.stringify({ agent: expectedAgent }));
  });
  const first = makeAgent("agent-a");
  const second = makeAgent("agent-b");
  const { sessions, login } = await testSessions();
  const endpoints = new Map([[userId, await listening(first)], [secondUser, await listening(second)]]);
  const registry = { resolve: async (owner: string) => ({ agentId: owner === userId ? "agent-a" : "agent-b", userId: owner, endpoint: new URL(endpoints.get(owner)!) }) } as unknown as AgentRegistry;
  const app = buildGateway(async () => {}, undefined, sessions, registry, new AgentProxy(sessions, registry, new AgentTokenIssuer(settings)));
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("No Gateway listener");
  const url = `http://127.0.0.1:${address.port}/api/kady/projects`;
  t.after(async () => { await app.close(); await close(first); await close(second); });
  const firstResponse = await fetch(url, { headers: { cookie: await login(userId) } });
  const secondResponse = await fetch(url, { headers: { cookie: await login(secondUser) } });
  assert.deepEqual(await firstResponse.json(), { agent: "agent-a" });
  assert.deepEqual(await secondResponse.json(), { agent: "agent-b" });
  assert.deepEqual(owners.map((payload) => (payload as { sub?: string; aud?: string }).sub), [userId, secondUser]);
  assert.deepEqual(owners.map((payload) => (payload as { sub?: string; aud?: string }).aud), ["agent-a", "agent-b"]);
});

test("an existing login can provision its own missing Agent and retry resolution", async (t) => {
  const { settings } = credentials();
  const upstream = createServer((_request, response) => response.end("isolated"));
  const endpoint = await listening(upstream);
  let registered = false;
  const registry = {
    resolve: async (owner: string) => {
      if (!registered) throw new (await import("../src/registry.ts")).RegistryError("agent_not_registered", 404, "missing");
      return { agentId, userId: owner, endpoint: new URL(endpoint) };
    },
  } as unknown as AgentRegistry;
  const { sessions, login } = await testSessions();
  const cookie = await login(userId);
  const app = buildGateway(async () => {}, undefined, sessions, registry, new AgentProxy(sessions, registry, new AgentTokenIssuer(settings), undefined, undefined, async () => { registered = true; }));
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("No Gateway listener");
  t.after(async () => { await app.close(); await close(upstream); });
  const response = await fetch(`http://127.0.0.1:${address.port}/api/kady/projects`, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "isolated");
});

test("an interrupted run reconnects to its retained frames without starting it again", async (t) => {
  const { settings } = credentials();
  let runStarts = 0;
  let firstConnection = true;
  const upstream = createServer((request, response) => {
    const path = request.url ?? "";
    if (request.method === "POST" && path === "/sessions/s1/run") {
      runStarts++;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write('data: {"seq":1,"type":"run_start","runId":"run-1"}\n\n');
      response.write('data: {"seq":2,"type":"text_delta","delta":"hel"}\n\n');
      return;
    }
    if (path === "/sessions/s1/run/state") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ status: "running", run: { runId: "run-1", lastSeq: 2 } }));
      return;
    }
    if (path === "/sessions/s1/run/events?after=2&runId=run-1") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (firstConnection) {
        firstConnection = false;
        response.write('data: {"seq":3,"type":"text_delta","delta":"lo"}\n\n');
        response.socket?.end();
        return;
      }
      response.end('data: {"seq":4,"type":"done"}\n\n');
      return;
    }
    response.writeHead(404).end();
  });
  const { app, cookie } = await gatewayWithSession(await listening(upstream), settings);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("No Gateway listener");
  const base = `http://127.0.0.1:${address.port}/api/kady`;
  t.after(async () => { await app.close(); await close(upstream); });
  const start = await fetch(`${base}/sessions/s1/run`, { method: "POST", headers: { cookie, origin: publicOrigin, "x-kady-csrf": "1" } });
  assert.equal(start.status, 200);
  const reader = start.body!.getReader();
  let opening = "";
  while (!opening.includes('"seq":2')) {
    const chunk = await reader.read();
    if (chunk.done) break;
    opening += new TextDecoder().decode(chunk.value);
  }
  await reader.cancel();
  const state = await fetch(`${base}/sessions/s1/run/state`, { headers: { cookie } });
  assert.equal((await state.json()).run.runId, "run-1");
  const reconnect = () => fetch(`${base}/sessions/s1/run/events?after=2&runId=run-1`, { headers: { cookie } });
  await assert.rejects((await reconnect()).text());
  const recovered = await reconnect();
  assert.equal(recovered.status, 200);
  assert.match(await recovered.text(), /"seq":4/);
  assert.equal(runStarts, 1);
});
