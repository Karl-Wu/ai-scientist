import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import { buildGateway } from "../src/app.ts";
import { readConfig } from "../src/config.ts";
import { runMigrations } from "../src/migrations.ts";
import { AgentRegistry, endpointForDeployment, RegistryError } from "../src/registry.ts";
import { registrationFromArgs } from "../src/register-agent.ts";
import { SessionService } from "../src/sessions.ts";

test("Agent registration, conflict handling and private endpoint resolution", async (t) => {
  const config = readConfig(process.env);
  const schema = `gateway_test_${randomBytes(8).toString("hex")}`;
  const pool = new pg.Pool({ connectionString: config.database.url, options: `-c search_path=${JSON.stringify(schema)}`, max: 4 });
  const admin = new pg.Client({ connectionString: config.database.url });
  await admin.connect();
  await runMigrations(pool, schema);
  t.after(async () => {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  });
  const registry = new AgentRegistry(pool);
  const userA = randomUUID();
  const userB = randomUUID();
  await pool.query("INSERT INTO users (id) VALUES ($1), ($2)", [userA, userB]);
  const input = {
    agentId: "agent-a", userId: userA, provider: "local" as const, endpoint: "http://127.0.0.1:8000", deploymentRef: {},
  };
  await registry.register(input);
  await registry.register(input);
  const count = await pool.query("SELECT count(*)::int AS count FROM agent_instances");
  assert.equal(count.rows[0].count, 1);
  assert.equal((await registry.resolve(userA)).endpoint.toString(), "http://127.0.0.1:8000/");
  await assert.rejects(registry.resolve(userB), (error: unknown) => error instanceof RegistryError && error.code === "agent_not_registered" && error.status === 404);
  await assert.rejects(registry.register({ ...input, agentId: "agent-b" }), /already has a different Agent/);
  await assert.rejects(registry.register({ ...input, userId: userB }), /belongs to another user/);
  await assert.rejects(registry.register({ ...input, endpoint: "http://localhost:8001" }), /retire it before changing/);
  await assert.rejects(registry.register({ ...input, agentId: "unregistered", userId: randomUUID(), endpoint: "http://localhost:8000" }), /must sign in/);
  await assert.rejects(registry.register({ ...input, agentId: "public", userId: userB, endpoint: "http://agent.example.com" }), /loopback Agents may use HTTP/);
  await assert.rejects(registry.register({ ...input, agentId: "with-path", userId: userB, endpoint: "http://localhost:8000/api" }), /without credentials, path or query/);
  await assert.rejects(registry.register({ ...input, agentId: "secure-public", userId: userB, provider: "local", endpoint: "https://example.com" }), /loopback hostname/);

  const deployment = { cluster: "in-cluster", namespace: "agents", service: "agent-a", port: 8000 };
  assert.equal(endpointForDeployment("kubernetes", deployment).toString(), "https://agent-a.agents.svc:8000/");
  await registry.register({ agentId: "agent-b", userId: userB, provider: "kubernetes",
    endpoint: endpointForDeployment("kubernetes", deployment).toString(), deploymentRef: deployment });
  assert.equal((await registry.resolve(userB)).endpoint.hostname, "agent-a.agents.svc");
  assert.throws(() => endpointForDeployment("kubernetes", { ...deployment, service: "bad_name" }), /names are invalid/);
  assert.throws(() => endpointForDeployment("kubernetes", { ...deployment, port: 0 }), /port is invalid/);
  assert.throws(() => endpointForDeployment("kubernetes", { ...deployment, arbitrary: true }), /Unknown Kubernetes/);

  assert.equal(registrationFromArgs(["agent-local", userA, "http://127.0.0.1:8000"]).provider, "local");
  assert.equal(registrationFromArgs(["agent-k8s", userB, "--namespace", "agents", "--service", "agent-b", "--port", "8000"]).endpoint,
    "https://agent-b.agents.svc:8000/");
});

test("Authenticated Agent readiness distinguishes unregistered and unavailable Agents", async (t) => {
  let ready = true;
  const requests: string[] = [];
  const upstream = createServer((request, response) => {
    requests.push(request.url ?? "");
    response.setHeader("content-type", "application/json");
    response.writeHead(ready ? 200 : 503).end(JSON.stringify({ status: ready ? "ok" : "unavailable" }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("Missing test port");
  const endpoint = `http://127.0.0.1:${address.port}`;
  const config = readConfig(process.env);
  const schema = `gateway_test_${randomBytes(8).toString("hex")}`;
  const pool = new pg.Pool({ connectionString: config.database.url, options: `-c search_path=${JSON.stringify(schema)}`, max: 4 });
  const admin = new pg.Client({ connectionString: config.database.url });
  await admin.connect();
  await runMigrations(pool, schema);
  const userId = randomUUID();
  await pool.query("INSERT INTO users (id) VALUES ($1)", [userId]);
  const registry = new AgentRegistry(pool);
  const sessions = new SessionService(pool, true, "https://agent.example.com");
  const app = buildGateway(async () => {}, undefined, sessions, registry);
  t.after(async () => {
    await app.close();
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
  });
  assert.equal((await app.inject("/auth/agent")).statusCode, 401);
  const login = await app.inject("/auth/logout-complete");
  assert.equal(login.statusCode, 400);
  let cookie = "";
  {
    const reply = { setCookie(name: string, value: string) { cookie = `${name}=${value}`; } };
    await sessions.create(reply as never, userId);
  }
  const missing = await app.inject({ url: "/auth/agent", headers: { cookie } });
  assert.equal(missing.statusCode, 404);
  assert.deepEqual(missing.json(), { error: "agent_not_registered" });
  await registry.register({ agentId: "agent-a", userId, endpoint, provider: "local", deploymentRef: {} });
  const found = await app.inject({ url: "/auth/agent", headers: { cookie } });
  assert.equal(found.statusCode, 200);
  assert.deepEqual(found.json(), { agentId: "agent-a", ready: true });
  assert.equal("endpoint" in found.json(), false);
  assert.equal(requests[0], "/health");
  ready = false;
  const unavailable = await app.inject({ url: "/auth/agent", headers: { cookie } });
  assert.equal(unavailable.statusCode, 503);
  assert.deepEqual(unavailable.json(), { error: "agent_not_ready" });
});
