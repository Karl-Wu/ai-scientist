import { openDatabase } from "./database.ts";
import { buildGateway } from "./app.ts";
import { readConfig } from "./config.ts";
import { runMigrations } from "./migrations.ts";
import { OidcService } from "./oidc.ts";
import { SessionService } from "./sessions.ts";
import { AgentRegistry } from "./registry.ts";
import { AgentTokenIssuer } from "./agent-tokens.ts";
import { AgentProxy } from "./proxy.ts";
import { readFileSync } from "node:fs";
import { LocalAgentManager } from "./local-agents.ts";

const config = readConfig(process.env);
const database = await openDatabase(config.database);
await runMigrations(database, config.database.schema);
const sessions = new SessionService(database, config.publicOrigin?.startsWith("https:") ?? true, config.publicOrigin ?? "", config.workbench);
const oidc = config.oidc && config.publicOrigin ? new OidcService(config.oidc, config.publicOrigin, database, sessions) : undefined;
sessions.setLoginTargetProvider(oidc ? () => oidc.authorizationTarget("/") : undefined);
const registry = new AgentRegistry(database);
const localAgents = process.env.KADY_LOCAL_AGENT_MANAGER === "1" && config.agentToken
  ? new LocalAgentManager(registry, config.agentToken, config) : undefined;
if (localAgents) await localAgents.restore();
const proxy = config.agentToken ? new AgentProxy(sessions, registry, new AgentTokenIssuer(config.agentToken),
  config.agentCaFile ? readFileSync(config.agentCaFile, "utf8") : undefined, undefined,
  localAgents ? (userId) => localAgents.ensure(userId) : undefined) : undefined;
oidc?.setAuthenticatedHandler(localAgents ? (userId) => localAgents.ensure(userId) : undefined);
const app = buildGateway(async () => { await database.query("SELECT 1"); }, oidc, sessions, registry, proxy);
app.addHook("onClose", () => database.close());
app.server.requestTimeout = 0;
app.server.headersTimeout = 65_000;
app.server.keepAliveTimeout = 65_000;
await app.listen({ host: config.host, port: config.port });
console.info("Gateway listening on port", config.port, "using", config.database.kind);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => { localAgents?.stop(); void app.close(); });
}
