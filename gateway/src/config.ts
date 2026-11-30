import { readFileSync } from "node:fs";
import { resolve } from "node:path";

interface ConfigFile {
  databaseUrl?: unknown;
  databaseSchema?: unknown;
  host?: unknown;
  port?: unknown;
  publicOrigin?: unknown;
  oidc?: unknown;
}

function optionalUrl(value: unknown, name: string, allowHttp = false) {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !URL.canParse(value)) throw new Error(`${name} must be a URL`);
  const url = new URL(value);
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) throw new Error(`${name} must use HTTPS`);
  return url.toString().replace(/\/$/, "");
}

export function readConfig(env: NodeJS.ProcessEnv, readFile: (path: string) => string = (path) => readFileSync(path, "utf8")) {
  const configPath = resolve(env.GATEWAY_CONFIG_FILE?.trim() || "gateway.config.json");
  let file: ConfigFile;
  try {
    file = JSON.parse(readFile(configPath)) as ConfigFile;
  } catch {
    throw new Error(`GATEWAY_CONFIG_FILE must point to a readable JSON configuration file: ${configPath}`);
  }
  if (!file || Array.isArray(file) || typeof file !== "object") {
    throw new Error("GATEWAY_CONFIG_FILE must contain a JSON object");
  }
  const databaseUrl = typeof file.databaseUrl === "string" ? file.databaseUrl.trim() : "";
  if (!databaseUrl) {
    throw new Error("databaseUrl must be a PostgreSQL URL in the configuration file");
  }
  const database = URL.canParse(databaseUrl) ? new URL(databaseUrl) : undefined;
  if (!database || !["postgres:", "postgresql:"].includes(database.protocol) || !database.hostname) {
    throw new Error("databaseUrl must be a PostgreSQL URL with a host");
  }
  const databaseSchema = file.databaseSchema ?? "kady_gateway";
  if (typeof databaseSchema !== "string" || !/^[a-z_][a-z0-9_]{0,62}$/.test(databaseSchema)) {
    throw new Error("databaseSchema must be a lowercase PostgreSQL identifier");
  }
  const port = file.port ?? 8080;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("port must be an integer between 1 and 65535");
  }
  const host = file.host ?? "0.0.0.0";
  if (typeof host !== "string" || !host.trim()) {
    throw new Error("host must be a non-empty string");
  }
  const publicOrigin = optionalUrl(file.publicOrigin, "publicOrigin", env.NODE_ENV !== "production");
  let oidc: { issuer: string; clientId: string; clientSecret?: string; scopes: string; allowInsecure: boolean; productCode?: string; environment?: "test" } | undefined;
  let workbench: { productCode: string; logoutBridgeUrl: string; environment: string } | undefined;
  if (file.oidc !== undefined) {
    if (!file.oidc || Array.isArray(file.oidc) || typeof file.oidc !== "object") throw new Error("oidc must be an object");
    const input = file.oidc as Record<string, unknown>;
    const issuer = optionalUrl(input.issuer, "oidc.issuer", env.NODE_ENV !== "production");
    if (!publicOrigin) throw new Error("publicOrigin is required when oidc is configured");
    if (!issuer || typeof input.clientId !== "string" || !input.clientId.trim() || (input.clientSecret !== undefined && (typeof input.clientSecret !== "string" || !input.clientSecret))) {
      throw new Error("oidc requires issuer and clientId; clientSecret must be non-empty when set");
    }
    if (typeof input.scopes !== "string" || !input.scopes.split(/\s+/).includes("openid")) throw new Error("oidc.scopes must include openid");
    const allowInsecure = input.allowInsecure === true && env.NODE_ENV !== "production";
    oidc = { issuer, clientId: input.clientId.trim(), clientSecret: input.clientSecret as string | undefined, scopes: input.scopes, allowInsecure };
    const productCode = typeof input.productCode === "string" && input.productCode.trim() ? input.productCode.trim() : undefined;
    if ((productCode || input.environment !== undefined) && (!productCode || input.environment !== "test")) {
      throw new Error("oidc.productCode is required with oidc.environment=test for Workbench logout");
    }
    oidc = { issuer, clientId: input.clientId.trim(), clientSecret: input.clientSecret as string | undefined, scopes: input.scopes, allowInsecure,
      productCode, environment: productCode ? "test" : undefined };
    if (productCode) {
      workbench = {
        productCode,
        logoutBridgeUrl: new URL("/logout-bridge", issuer).toString(),
        environment: "test",
      };
    }
  } else if (env.NODE_ENV === "production") {
    throw new Error("oidc is required in production");
  }
  return { database: { kind: "postgres" as const, url: databaseUrl, schema: databaseSchema }, port, host: host.trim(), publicOrigin, oidc, workbench };
}
