import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { generateKeyPairSync, randomUUID } from "node:crypto";

interface ConfigFile {
  databaseUrl?: unknown;
  databaseSchema?: unknown;
  host?: unknown;
  port?: unknown;
  publicOrigin?: unknown;
  oidc?: unknown;
  agentToken?: unknown;
  agentCaFile?: unknown;
  allowedOrigins?: unknown;
  allowedHosts?: unknown;
  localUserId?: unknown;
  localStateRoot?: unknown;
  kubernetes?: unknown;
}

interface SecretConfigFile {
  agentToken?: unknown;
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
  const secretsPath = env.GATEWAY_SECRETS_FILE?.trim();
  if (secretsPath) {
    let secrets: SecretConfigFile;
    try {
      secrets = JSON.parse(readFile(resolve(secretsPath))) as SecretConfigFile;
    } catch {
      throw new Error("GATEWAY_SECRETS_FILE must point to a readable JSON configuration file");
    }
    if (!secrets || Array.isArray(secrets) || typeof secrets !== "object") throw new Error("GATEWAY_SECRETS_FILE must contain a JSON object");
    if (!secrets.agentToken) throw new Error("GATEWAY_SECRETS_FILE must contain agentToken");
    file = { ...file, agentToken: secrets.agentToken };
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
  if (env.KADY_DATABASE_PASSWORD !== undefined) {
    database.password = env.KADY_DATABASE_PASSWORD;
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
    const productCode = typeof input.productCode === "string" && input.productCode.trim() ? input.productCode.trim() : undefined;
    if ((productCode || input.environment !== undefined) && (!productCode || input.environment !== "test")) {
      throw new Error("oidc.productCode is required with oidc.environment=test for Workbench logout");
    }
    oidc = { issuer, clientId: input.clientId.trim(), clientSecret: input.clientSecret as string | undefined, scopes: input.scopes, allowInsecure,
      productCode, environment: productCode ? "test" : undefined };
    if (env.KADY_OIDC_CLIENT_SECRET !== undefined) {
      if (!env.KADY_OIDC_CLIENT_SECRET) throw new Error("KADY_OIDC_CLIENT_SECRET must be non-empty when configured");
      oidc.clientSecret = env.KADY_OIDC_CLIENT_SECRET;
    }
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
  let agentToken: { issuer: string; signingKey: string; publicKeys: string } | undefined;
  if (file.agentToken !== undefined) {
    if (!file.agentToken || Array.isArray(file.agentToken) || typeof file.agentToken !== "object") throw new Error("agentToken must be an object");
    const input = file.agentToken as Record<string, unknown>;
    const issuer = typeof input.issuer === "string" && input.issuer.trim() ? input.issuer.trim() : "agent-gateway";
    const signingKey = typeof input.signingKey === "string" && input.signingKey.trim() ? input.signingKey.trim() : "";
    const publicKeys = typeof input.publicKeys === "string" && input.publicKeys.trim() ? input.publicKeys.trim() : "";
    if (!publicKeys) throw new Error("agentToken.publicKeys must contain a public JWKS for every Agent");
    if (!signingKey) {
      if (env.NODE_ENV === "production") throw new Error("agentToken.signingKey is required in production");
      const generated = generateKeyPairSync("ec", { namedCurve: "P-256" });
      const privateJwk = generated.privateKey.export({ format: "jwk" });
      const publicJwk = generated.publicKey.export({ format: "jwk" });
      const kid = randomUUID();
      agentToken = { issuer, signingKey: JSON.stringify({ ...privateJwk, kid, alg: "ES256" }), publicKeys: JSON.stringify({ keys: [{ ...publicJwk, kid, alg: "ES256", use: "sig" }] }) };
    } else {
      agentToken = { issuer, signingKey, publicKeys };
    }
  }
  if (file.agentCaFile !== undefined && (typeof file.agentCaFile !== "string" || !file.agentCaFile.trim())) throw new Error("agentCaFile must be a non-empty path");
  if (file.allowedOrigins !== undefined && (typeof file.allowedOrigins !== "string" || !file.allowedOrigins.trim())) throw new Error("allowedOrigins must be a non-empty string");
  if (file.allowedHosts !== undefined && (typeof file.allowedHosts !== "string" || !file.allowedHosts.trim())) throw new Error("allowedHosts must be a non-empty string");
  const localUserId = env.KADY_LOCAL_USER_ID?.trim() || file.localUserId;
  if (localUserId !== undefined && (typeof localUserId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(localUserId))) {
    throw new Error("localUserId must be the internal user UUID returned by /auth/me");
  }
  const localStateRoot = env.KADY_LOCAL_STATE_ROOT?.trim() || file.localStateRoot || resolve("tmp/gateway-agents");
  if (typeof localStateRoot !== "string" || !localStateRoot.trim()) throw new Error("localStateRoot must be a non-empty directory");
  let kubernetes: { namespace: string; image: string; storageClass: string; storageSize: string; apiUrl?: string; apiTokenFile: string; apiCaFile: string;
    agentCaCertificateFile: string; agentCaPrivateKeyFile: string; gatewayNamespace: string; apiEgressCidr?: string; apiEgressPort?: number } | undefined;
  if (file.kubernetes !== undefined) {
    if (!file.kubernetes || Array.isArray(file.kubernetes) || typeof file.kubernetes !== "object") throw new Error("kubernetes must be an object");
    const input = file.kubernetes as Record<string, unknown>;
    const namespace = input.namespace;
    const image = input.image;
    const storageClass = input.storageClass;
    const storageSize = input.storageSize ?? "20Gi";
    if (typeof namespace !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(namespace)
      || typeof image !== "string" || !image.trim() || /\s/.test(image)
      || typeof storageClass !== "string" || !storageClass.trim()
      || typeof storageSize !== "string" || !/^\d+(?:\.\d+)?(?:Mi|Gi|Ti)$/.test(storageSize)) {
      throw new Error("kubernetes requires a valid namespace, image, storageClass and storageSize");
    }
    if (input.apiUrl !== undefined && (typeof input.apiUrl !== "string" || !URL.canParse(input.apiUrl) || new URL(input.apiUrl).protocol !== "https:")) throw new Error("kubernetes.apiUrl must use HTTPS");
    const apiTokenFile = input.apiTokenFile ?? "/var/run/secrets/kubernetes.io/serviceaccount/token";
    const apiCaFile = input.apiCaFile ?? "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt";
    const agentCaCertificateFile = input.agentCaCertificateFile;
    const agentCaPrivateKeyFile = input.agentCaPrivateKeyFile;
    const gatewayNamespace = input.gatewayNamespace ?? "kady-system";
    const apiEgressCidr = input.apiEgressCidr;
    const apiEgressPort = input.apiEgressPort;
    if (typeof apiTokenFile !== "string" || !apiTokenFile.trim() || typeof apiCaFile !== "string" || !apiCaFile.trim()
      || typeof agentCaCertificateFile !== "string" || !agentCaCertificateFile.trim()
      || typeof agentCaPrivateKeyFile !== "string" || !agentCaPrivateKeyFile.trim()) {
      throw new Error("kubernetes requires API credential paths and separate Agent CA certificate/private-key paths");
    }
    if (typeof gatewayNamespace !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(gatewayNamespace)) {
      throw new Error("kubernetes.gatewayNamespace must be a valid namespace");
    }
    if ((apiEgressCidr !== undefined && (typeof apiEgressCidr !== "string" || !apiEgressCidr.trim()))
      || (apiEgressPort !== undefined && (typeof apiEgressPort !== "number" || !Number.isInteger(apiEgressPort) || apiEgressPort < 1 || apiEgressPort > 65535))
      || ((apiEgressCidr === undefined) !== (apiEgressPort === undefined))) {
      throw new Error("kubernetes.apiEgressCidr and apiEgressPort must be configured together with a valid CIDR and port");
    }
    kubernetes = { namespace, image: image.trim(), storageClass: storageClass.trim(), storageSize,
      apiUrl: typeof input.apiUrl === "string" ? input.apiUrl : undefined,
      apiTokenFile: resolve(apiTokenFile), apiCaFile: resolve(apiCaFile),
      agentCaCertificateFile: resolve(agentCaCertificateFile), agentCaPrivateKeyFile: resolve(agentCaPrivateKeyFile), gatewayNamespace,
      apiEgressCidr: typeof apiEgressCidr === "string" ? apiEgressCidr.trim() : undefined,
      apiEgressPort: typeof apiEgressPort === "number" ? apiEgressPort : undefined };
    if (!agentToken) throw new Error("kubernetes requires agentToken");
  }
  return { database: { kind: "postgres" as const, url: database.toString(), schema: databaseSchema }, port, host: host.trim(), publicOrigin, oidc, workbench, agentToken,
    agentCaFile: typeof file.agentCaFile === "string" ? file.agentCaFile.trim() : undefined, localUserId, localStateRoot,
    allowedOrigins: typeof file.allowedOrigins === "string" ? file.allowedOrigins.trim() : undefined,
    allowedHosts: typeof file.allowedHosts === "string" ? file.allowedHosts.trim() : undefined,
    kubernetes: kubernetes ? { ...kubernetes, agentIssuer: agentToken?.issuer ?? "agent-gateway" } : undefined };
}
