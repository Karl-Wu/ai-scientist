import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "./database.ts";
import { readConfig } from "./config.ts";
import { AgentRegistry, endpointForDeployment } from "./registry.ts";

function usage() {
  throw new Error(`Usage (interactive local administration only):
  node src/register-agent.ts <agent-id> <user-id> http://127.0.0.1:8000
  node src/register-agent.ts <agent-id> <user-id> --namespace <namespace> --service <service> --port <port> [--cluster <cluster>]`);
}

export function registrationFromArgs(args: string[]) {
  const [agentId, userId, ...rest] = args;
  if (!agentId || !userId) usage();
  if (rest.length === 1) return { agentId, userId, provider: "local" as const, endpoint: rest[0], deploymentRef: {} };
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index];
    const value = rest[index + 1];
    if (!value || !["--cluster", "--namespace", "--service", "--port"].includes(key)) usage();
    values.set(key, value);
  }
  const namespace = values.get("--namespace");
  const service = values.get("--service");
  const port = Number(values.get("--port"));
  if (!namespace || !service || !values.has("--port")) usage();
  const cluster = values.get("--cluster") ?? "in-cluster";
  const deploymentRef = { cluster, namespace, service, port };
  return { agentId, userId, provider: "kubernetes" as const, endpoint: endpointForDeployment("kubernetes", deploymentRef).toString(), deploymentRef };
}

const invokedDirectly = Boolean(process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]));
if (invokedDirectly) {
  const config = readConfig(process.env);
  const database = await openDatabase(config.database);
  try {
    const result = await new AgentRegistry(database).register(registrationFromArgs(process.argv.slice(2)));
    console.info(`Registered ${result.agentId} for user ${result.userId}.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Registration failed");
    process.exitCode = 1;
  } finally {
    await database.close();
  }
}
