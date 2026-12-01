import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { AgentTokenIssuer } from "./agent-tokens.ts";
import { readConfig } from "./config.ts";

export function localTokenSettings(configPath = process.env.GATEWAY_CONFIG_FILE?.trim() || "gateway.config.json") {
  const path = resolve(configPath);
  const file = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  if (file.agentToken === undefined) {
    const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const kid = randomUUID();
    file.agentToken = {
      issuer: "agent-gateway",
      signingKey: JSON.stringify({ ...keys.privateKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" }),
      publicKeys: JSON.stringify({ keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" }] }),
    };
    writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  }
  const config = readConfig({ ...process.env, GATEWAY_CONFIG_FILE: path }, () => JSON.stringify(file));
  if (!config.agentToken) throw new Error("agentToken is required for local managed Agent development");
  new AgentTokenIssuer(config.agentToken);
  return config.agentToken;
}

export function localAgentEnvironment(agentId: string, userId: string, port: number, token = localTokenSettings()) {
  return {
    agentId,
    userId,
    endpoint: `http://127.0.0.1:${port}`,
    KADY_AGENT_ID: agentId,
    KADY_OWNER_USER_ID: userId,
    KADY_GATEWAY_ISSUER: token.issuer,
    KADY_GATEWAY_PUBLIC_KEYS: token.publicKeys,
    KADY_HOST: "127.0.0.1",
  };
}

const invokedDirectly = Boolean(process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]));
if (invokedDirectly) {
  const userId = process.argv[2];
  const agentId = process.argv[3];
  const port = Number(process.argv[4]);
  if (!userId || !agentId || !port) throw new Error("Usage: node src/local-agent-config.ts <user-id> <agent-id> <port>");
  const environment = localAgentEnvironment(agentId, userId, port);
  const { agentId: _agentId, userId: _userId, endpoint: _endpoint, ...environmentVariables } = environment;
  for (const [key, value] of Object.entries(environmentVariables)) console.log(`${key}=${value}`);
}
