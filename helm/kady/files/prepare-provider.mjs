import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const runtime = resolve(process.env.KADY_INIT_RUNTIME ?? import.meta.dirname);
for (const name of ["agent-ca.key", "agent-ca.crt", "gateway.kubernetes.config.json"]) {
  if (existsSync(resolve(runtime, name))) throw new Error(`Refusing to overwrite existing deployment credential: ${name}`);
}
execFileSync("openssl", ["genrsa", "-out", resolve(runtime, "agent-ca.key"), "3072"], { stdio: "ignore" });
execFileSync("openssl", ["req", "-x509", "-new", "-sha256", "-days", "3650", "-key", resolve(runtime, "agent-ca.key"),
  "-out", resolve(runtime, "agent-ca.crt"), "-subj", "/CN=Kady Agent Internal CA"], { stdio: "ignore" });
const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
const kid = randomUUID();
const privateJwk = keys.privateKey.export({ format: "jwk" });
const publicJwk = keys.publicKey.export({ format: "jwk" });
const config = JSON.parse(readFileSync(resolve(process.env.KADY_INIT_INPUT ?? runtime, "gateway.config.json"), "utf8"));
config.allowedOrigins = config.publicOrigin;
config.allowedHosts = new URL(config.publicOrigin).hostname;
config.kubernetes = {
  ...config.kubernetes,
  namespace: process.env.KADY_AGENTS_NAMESPACE ?? "kady-agents", gatewayNamespace: process.env.KADY_GATEWAY_NAMESPACE ?? "kady-system",
  image: process.env.KADY_AGENT_IMAGE ?? config.kubernetes?.image ?? "deploy.deepexi.com/onefastdata/kady-agent@sha256:baba1abc92452182dffab3211c079f05f002bc7a59bb38156d8207a609120142",
  storageClass: process.env.KADY_STORAGE_CLASS ?? "managed-nfs-storage", storageSize: process.env.KADY_STORAGE_SIZE ?? "20Gi", agentCaCertificateFile: "/app/runtime/agent-ca.crt",
  agentCaPrivateKeyFile: "/app/runtime/agent-ca.key",
};
writeFileSync(resolve(runtime, "gateway.kubernetes.config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
writeFileSync(resolve(runtime, "gateway.secrets.json"), `${JSON.stringify({ agentToken: { issuer: "agent-gateway",
  signingKey: JSON.stringify({ ...privateJwk, kid, alg: "ES256", use: "sig" }),
  publicKeys: JSON.stringify({ keys: [{ ...publicJwk, kid, alg: "ES256", use: "sig" }] }) } }, null, 2)}\n`, { mode: 0o600 });
