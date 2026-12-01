import assert from "node:assert/strict";
import test from "node:test";
import { readConfig } from "../src/config.ts";

test("PostgreSQL and listener settings come from the configuration file", () => {
  const config = readConfig({}, () => JSON.stringify({ databaseUrl: "postgres://db/gateway" }));
  assert.equal(config.database.kind, "postgres");
  assert.equal(config.port, 8080);
  assert.equal(config.host, "0.0.0.0");
  assert.equal(config.database.schema, "kady_gateway");
  assert.throws(() => readConfig({}, () => "{}"), /databaseUrl/);
  assert.throws(() => readConfig({}, () => JSON.stringify({ databaseUrl: "postgres://db/gateway", databaseSchema: "public; DROP SCHEMA public CASCADE" })), /databaseSchema/);
});

test("an alternate configuration file path is supported", () => {
  let requestedPath = "";
  readConfig({ GATEWAY_CONFIG_FILE: "test-config.json" }, (path) => {
    requestedPath = path;
    return JSON.stringify({ databaseUrl: "postgres://db/gateway", host: "0.0.0.0", port: 8081 });
  });
  assert.match(requestedPath, /test-config\.json$/);
});

test("Workbench product code derives its fixed logout bridge", () => {
  const config = readConfig({}, () => JSON.stringify({
    databaseUrl: "postgres://db/gateway", publicOrigin: "http://localhost:3000",
    oidc: { issuer: "http://localhost:9999", clientId: "DeepexiScience", scopes: "openid profile", productCode: "DeepexiScience", environment: "test", allowInsecure: true },
  }));
  assert.deepEqual(config.workbench, {
    productCode: "DeepexiScience", logoutBridgeUrl: "http://localhost:9999/logout-bridge", environment: "test",
  });
  assert.throws(() => readConfig({}, () => JSON.stringify({
    databaseUrl: "postgres://db/gateway", publicOrigin: "http://localhost:3000",
    oidc: { issuer: "http://localhost:9999", clientId: "DeepexiScience", scopes: "openid profile", environment: "test" },
  })), /productCode/);
});

test("Kubernetes API credentials are distinct from the Agent signing authority", () => {
  const config = readConfig({}, () => JSON.stringify({
    databaseUrl: "postgres://db/gateway",
    agentToken: { publicKeys: JSON.stringify({ keys: [] }) },
    kubernetes: { namespace: "kady-agents", image: "kady-agent:test", storageClass: "managed-nfs-storage",
      agentCaCertificateFile: "runtime/agent-ca.crt", agentCaPrivateKeyFile: "runtime/agent-ca.key" },
  }));
  assert.match(config.kubernetes?.apiTokenFile ?? "", /serviceaccount[\\/]token$/);
  assert.match(config.kubernetes?.apiCaFile ?? "", /serviceaccount[\\/]ca\.crt$/);
  assert.match(config.kubernetes?.agentCaCertificateFile ?? "", /runtime[\\/]agent-ca\.crt$/);
  assert.match(config.kubernetes?.agentCaPrivateKeyFile ?? "", /runtime[\\/]agent-ca\.key$/);
  assert.throws(() => readConfig({}, () => JSON.stringify({
    databaseUrl: "postgres://db/gateway", agentToken: { publicKeys: JSON.stringify({ keys: [] }) },
    kubernetes: { namespace: "kady-agents", image: "kady-agent:test", storageClass: "managed-nfs-storage" },
  })), /Agent CA certificate\/private-key paths/);
});
