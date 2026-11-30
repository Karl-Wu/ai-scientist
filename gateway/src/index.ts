import { openDatabase } from "./database.ts";
import { buildGateway } from "./app.ts";
import { readConfig } from "./config.ts";
import { runMigrations } from "./migrations.ts";
import { OidcService } from "./oidc.ts";
import { SessionService } from "./sessions.ts";
import { AgentRegistry } from "./registry.ts";

const config = readConfig(process.env);
const database = await openDatabase(config.database);
await runMigrations(database, config.database.schema);
const sessions = new SessionService(database, config.publicOrigin?.startsWith("https:") ?? true, config.publicOrigin ?? "", config.workbench);
const oidc = config.oidc && config.publicOrigin ? new OidcService(config.oidc, config.publicOrigin, database, sessions) : undefined;
sessions.setLoginTargetProvider(oidc ? () => oidc.authorizationTarget("/") : undefined);
const registry = new AgentRegistry(database);
const app = buildGateway(async () => { await database.query("SELECT 1"); }, oidc, sessions, registry);
app.addHook("onClose", () => database.close());
await app.listen({ host: config.host, port: config.port });
console.info("Gateway listening on port", config.port, "using", config.database.kind);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => { void app.close(); });
}
