import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, randomUUID, X509Certificate } from "node:crypto";
import forge from "node-forge";
import selfsigned from "selfsigned";
import { AgentRegistry, RegistryError } from "../src/registry.ts";
import { KubernetesAgentManager } from "../src/kubernetes-agents.ts";
import { agentCertificateNeedsRenewal, issueAgentCertificate } from "../src/agent-certificates.ts";
import type { KubernetesObject, KubernetesRequest } from "../src/kubernetes.ts";

async function certificateAuthority() {
  const generated = await selfsigned.generate([], { keySize: 2048, extensions: [{ name: "basicConstraints", cA: true }] });
  return { certificatePem: generated.cert, privateKeyPem: generated.private };
}

async function harness(waitReady?: (endpoint: URL, ca: string, certificateFingerprint?: string) => Promise<void>) {
  const users = new Set<string>();
  const registrations = new Map<string, { agentId: string; userId: string; endpoint: URL }>();
  const registry = {
    resolve: async (userId: string) => {
      const agent = registrations.get(userId);
      if (!agent) throw new RegistryError("agent_not_registered", 404, "missing");
      return agent;
    },
    register: async (input: { agentId: string; userId: string; endpoint: string }) => {
      assert.ok(users.has(input.userId));
      registrations.set(input.userId, { agentId: input.agentId, userId: input.userId, endpoint: new URL(input.endpoint) });
    },
  } as unknown as AgentRegistry;
  const resources = new Map<string, KubernetesObject>();
  const posts: KubernetesObject[] = [];
  const deletions: string[] = [];
  const request: KubernetesRequest = async (method, path, body) => {
    const key = `${path}`;
    if (method === "GET") {
      const found = resources.get(key);
      return found ? { status: 200, body: found } : { status: 404, body: { kind: "Status", apiVersion: "v1", metadata: { name: "missing" }, message: "not found" } };
    }
    if (method === "POST" && body) {
      const fullPath = `${path}/${body.metadata.name}`;
      if (resources.has(fullPath)) return { status: 409, body: { kind: "Status", apiVersion: "v1", metadata: { name: "conflict" }, message: "already exists" } };
      posts.push(body);
      resources.set(fullPath, structuredClone(body));
      return { status: 201, body };
    }
    if (method === "PUT" && body) {
      resources.set(key, structuredClone(body));
      return { status: 200, body };
    }
    if (method === "DELETE") {
      deletions.push(path);
      return { status: 200, body: { apiVersion: "v1", kind: "Status", metadata: { name: "deleted" } } };
    }
    throw new Error(`Unexpected request ${method} ${path}`);
  };
  const config = { namespace: "kady-agents", image: "registry.example.com/kady-agent:test", storageClass: "managed-nfs-storage", storageSize: "20Gi",
    certificateAuthority: await certificateAuthority(), apiUrl: "https://kubernetes.test", apiTokenFile: "token", apiCaFile: "ca", gatewayNamespace: "kady-system", agentIssuer: "agent-gateway" };
  const publicKeys = JSON.stringify({ keys: [{ kty: "EC", crv: "P-256", kid: "test", x: "x", y: "y", alg: "ES256", use: "sig" }] });
  const checkReady = waitReady ?? (async (endpoint: URL, _ca: string, certificateFingerprint?: string) => {
    const agentId = endpoint.hostname.split(".")[0];
    const stored = resources.get(`/api/v1/namespaces/kady-agents/secrets/${agentId}-tls`);
    const certificate = Buffer.from(stored!.data!["tls.crt"], "base64").toString();
    assert.equal(new X509Certificate(certificate).fingerprint256, certificateFingerprint);
  });
  return { users, registrations, resources, posts, deletions, request, manager: new KubernetesAgentManager(registry, config, publicKeys, request, checkReady) };
}

test("a first sign-in creates one private Agent with persistent storage and signed TLS", async () => {
  const { users, registrations, posts, manager } = await harness();
  const userId = randomUUID();
  users.add(userId);
  await Promise.all([manager.ensure(userId), manager.ensure(userId)]);
  assert.equal(posts.filter((item) => item.kind === "StatefulSet").length, 1);
  assert.equal(posts[0]?.kind, "NetworkPolicy");
  const policy = posts[0];
  const ingress = policy?.spec?.ingress as { from?: unknown }[];
  assert.equal(ingress.length, 1);
  assert.ok(ingress[0]?.from);
  const workload = posts.find((item) => item.kind === "StatefulSet");
  assert.equal(workload?.spec?.replicas, 1);
  const agentId = `agent-${userId.replaceAll("-", "").slice(0, 12)}`;
  const spec = workload?.spec as { template?: { spec?: { containers?: { env?: { name: string; value: string }[] }[] } }; updateStrategy?: { type?: string } } | undefined;
  const environment = spec?.template?.spec?.containers?.[0]?.env;
  assert.equal(environment?.find((entry) => entry.name === "KADY_ALLOWED_HOSTS")?.value, `${agentId},${agentId}.kady-agents.svc`);
  assert.equal(environment?.find((entry) => entry.name === "KADY_HOST")?.value, "0.0.0.0");
  assert.equal(spec?.updateStrategy?.type, "OnDelete");
  assert.equal(registrations.get(userId)?.endpoint.toString(), `https://${agentId}.kady-agents.svc:8000/`);
  assert.equal(posts.find((item) => item.kind === "PersistentVolumeClaim")?.metadata.name, `${agentId}-data`);
  const secret = posts.find((item) => item.kind === "Secret" && item.metadata.name === `${agentId}-tls`);
  const certificate = Buffer.from((secret as unknown as { data: Record<string, string> }).data["tls.crt"], "base64").toString();
  const parsed = new X509Certificate(certificate);
  assert.equal(parsed.subjectAltName?.includes(`DNS:${agentId}.kady-agents.svc`), true);
  assert.equal(parsed.ca, false);
  await manager.ensure(userId);
  assert.equal(posts.filter((item) => item.kind === "StatefulSet").length, 1);
});

test("a digest-pinned Agent is always pulled", async () => {
  const { users, posts, manager } = await harness();
  const userId = randomUUID();
  users.add(userId);
  const configured = manager as unknown as { config: { image: string } };
  configured.config.image = "registry.example.com/kady-agent@sha256:0000000000000000000000000000000000000000000000000000000000000000";
  await manager.ensure(userId);
  const workload = posts.find((item) => item.kind === "StatefulSet");
  const container = (workload?.spec as { template: { spec: { containers: { image: string; imagePullPolicy: string }[] } } }).template.spec.containers[0];
  assert.equal(container.imagePullPolicy, "Always");
  configured.config.image = "registry.example.com/kady-agent:old";
  await manager.ensure(userId);
  assert.equal(container.imagePullPolicy, "Always");
  assert.equal(container.image, "registry.example.com/kady-agent@sha256:0000000000000000000000000000000000000000000000000000000000000000");
});

test("Agent Provider forwards public request origins", async () => {
  const { users, posts, manager } = await harness();
  const configured = manager as unknown as { config: { allowedOrigins: string; allowedHosts: string } };
  configured.config.allowedOrigins = "http://10.201.0.117:31300";
  configured.config.allowedHosts = "10.201.0.117";
  const userId = randomUUID();
  users.add(userId);
  await manager.ensure(userId);
  const workload = posts.find((item) => item.kind === "StatefulSet");
  const spec = workload?.spec as { template: { spec: { containers: { env: { name: string; value: string }[] }[] } } };
  const environment = spec.template.spec.containers[0].env;
  const agentId = `agent-${userId.replaceAll("-", "").slice(0, 12)}`;
  assert.equal(environment.find((entry) => entry.name === "KADY_ALLOWED_ORIGINS")?.value, "http://10.201.0.117:31300");
  assert.equal(environment.find((entry) => entry.name === "KADY_ALLOWED_HOSTS")?.value, `${agentId},${agentId}.kady-agents.svc,10.201.0.117`);
});

test("two users receive distinct identities, certificates and volumes", async () => {
  const { users, posts, registrations, manager } = await harness();
  const first = randomUUID();
  const second = randomUUID();
  users.add(first);
  users.add(second);
  await manager.ensure(first);
  await manager.ensure(second);
  assert.equal(registrations.size, 2);
  assert.notEqual(registrations.get(first)?.agentId, registrations.get(second)?.agentId);
  assert.equal(posts.filter((item) => item.kind === "StatefulSet").length, 2);
  assert.equal(new Set(posts.filter((item) => item.kind === "PersistentVolumeClaim").map((item) => item.metadata.name)).size, 2);
});

test("a foreign pre-existing workload is never adopted", async () => {
  const { users, request, registrations, manager } = await harness();
  const userId = randomUUID();
  const agentId = `agent-${userId.replaceAll("-", "").slice(0, 12)}`;
  users.add(userId);
  const original = await request("POST", `/apis/apps/v1/namespaces/kady-agents/statefulsets`, {
    apiVersion: "apps/v1", kind: "StatefulSet", metadata: { name: agentId, labels: { "kady.example.com/owner": randomUUID() } },
  });
  assert.equal(original.status, 201);
  await assert.rejects(manager.ensure(userId), /belongs to another user/);
  assert.equal(registrations.size, 0);
});

test("issued certificates chain to the provided authority", async () => {
  const authority = await certificateAuthority();
  const issued = issueAgentCertificate(authority, "agent-a.kady-agents.svc");
  const leaf = forge.pki.certificateFromPem(issued.cert);
  const ca = forge.pki.certificateFromPem(authority.certificatePem);
  assert.equal(ca.verify(leaf), true);
  const altNames = leaf.getExtension("subjectAltName") as { altNames?: { value?: string }[] };
  assert.equal(altNames.altNames?.[0]?.value, "agent-a.kady-agents.svc");
});

test("a newly created Agent must be HTTPS-ready before it is registered", async () => {
  const userId = randomUUID();
  const { users, registrations, manager } = await harness(async () => { throw new Error("not ready"); });
  users.add(userId);
  await assert.rejects(manager.ensure(userId), /not ready/);
  assert.equal(registrations.size, 0);
});

test("a foreign Secret is never reused for a new Agent", async () => {
  const { users, request, registrations, manager } = await harness();
  const userId = randomUUID();
  const agentId = `agent-${userId.replaceAll("-", "").slice(0, 12)}`;
  users.add(userId);
  await request("POST", "/api/v1/namespaces/kady-agents/secrets", {
    apiVersion: "v1", kind: "Secret", metadata: { name: `${agentId}-tls`, labels: { "kady.example.com/owner": randomUUID() } },
  });
  await assert.rejects(manager.ensure(userId), /belongs to another user/);
  assert.equal(registrations.size, 0);
});

test("a failed NetworkPolicy is repaired before an existing workload is registered", async () => {
  const { users, request, posts, registrations, manager } = await harness();
  const userId = randomUUID();
  users.add(userId);
  let failPolicy = true;
  const failingRequest: KubernetesRequest = async (method, path, body) => {
    if (failPolicy && method === "POST" && body?.kind === "NetworkPolicy") {
      failPolicy = false;
      return { status: 500, body: { apiVersion: "v1", kind: "Status", metadata: { name: "failed" }, message: "policy creation failed" } };
    }
    return request(method, path, body);
  };
  const config = (manager as unknown as { config: ConstructorParameters<typeof KubernetesAgentManager>[1] }).config;
  const publicKeys = (manager as unknown as { publicKeys: string }).publicKeys;
  const failingManager = new KubernetesAgentManager(registrationsRegistry(registrations), config, publicKeys, failingRequest, async () => {});
  await assert.rejects(failingManager.ensure(userId), /policy creation failed/);
  assert.equal(registrations.size, 0);
  assert.equal(posts.some((item) => item.kind === "StatefulSet"), false);
  await failingManager.ensure(userId);
  assert.equal(registrations.size, 1);
  assert.ok(posts.some((item) => item.kind === "NetworkPolicy"));
  await failingManager.ensure(userId);
  assert.equal(posts.filter((item) => item.kind === "StatefulSet").length, 1);
});

test("near-expiry certificates are replaced and loaded by a new Agent Pod", async () => {
  const { users, registrations, request, deletions, manager } = await harness();
  const userId = randomUUID();
  users.add(userId);
  await manager.ensure(userId);
  const agentId = registrations.get(userId)!.agentId;
  const authority = (manager as unknown as { config: { certificateAuthority: { certificatePem: string; privateKeyPem: string } } }).config.certificateAuthority;
  const service = `${agentId}.kady-agents.svc`;
  const old = issueAgentCertificate(authority, service, new Date(Date.now() - 70 * 86_400_000));
  assert.equal(agentCertificateNeedsRenewal(old.cert, service, authority.certificatePem), true);
  const path = `/api/v1/namespaces/kady-agents/secrets/${agentId}-tls`;
  const stored = (await request("GET", path)).body;
  stored.data!["tls.crt"] = Buffer.from(old.cert).toString("base64");
  stored.data!["tls.key"] = Buffer.from(old.key).toString("base64");
  await request("PUT", path, stored);
  await manager.ensure(userId);
  assert.deepEqual(deletions, [`/api/v1/namespaces/kady-agents/pods/${agentId}-0`]);
  const renewed = Buffer.from((await request("GET", path)).body.data!["tls.crt"], "base64").toString();
  assert.notEqual(new X509Certificate(renewed).fingerprint256, new X509Certificate(old.cert).fingerprint256);
  assert.equal(agentCertificateNeedsRenewal(renewed, service, authority.certificatePem), false);
  await manager.ensure(userId);
  assert.equal(deletions.length, 1);
});

test("a configured private Kubernetes API destination is included in Agent egress", async () => {
  const { users, posts, manager } = await harness();
  const config = (manager as unknown as { config: { apiEgressCidr: string; apiEgressPort: number } }).config;
  config.apiEgressCidr = "10.201.0.117/32";
  config.apiEgressPort = 6443;
  const userId = randomUUID();
  users.add(userId);
  await manager.ensure(userId);
  const egress = posts[0]?.spec?.egress as { to: { ipBlock: { cidr: string } }[]; ports: { port: number }[] }[];
  assert.deepEqual(egress[1], { to: [{ ipBlock: { cidr: "10.201.0.117/32" } }], ports: [{ port: 6443, protocol: "TCP" }] });
});

function registrationsRegistry(registrations: Map<string, { agentId: string; userId: string; endpoint: URL }>) {
  return {
    resolve: async (userId: string) => {
      const agent = registrations.get(userId);
      if (!agent) throw new RegistryError("agent_not_registered", 404, "missing");
      return agent;
    },
    register: async (input: { agentId: string; userId: string; endpoint: string }) => {
      registrations.set(input.userId, { agentId: input.agentId, userId: input.userId, endpoint: new URL(input.endpoint) });
    },
  } as unknown as AgentRegistry;
}
