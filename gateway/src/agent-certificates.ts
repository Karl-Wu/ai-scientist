import { generateKeyPairSync, createPublicKey, X509Certificate } from "node:crypto";
import forge from "node-forge";
import { request } from "node:https";

export interface AgentCertificateAuthority {
  certificatePem: string;
  privateKeyPem: string;
}

const RENEW_BEFORE_MS = 30 * 86_400_000;

export function agentCertificateNeedsRenewal(cert: string, service: string, authority: string, now = new Date()) {
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(cert);
  } catch {
    return true;
  }
  let trusted = false;
  try {
    trusted = !leaf.ca && leaf.verify(new X509Certificate(authority).publicKey);
  } catch {
    return true;
  }
  return !trusted || leaf.validToDate.getTime() - now.getTime() <= RENEW_BEFORE_MS
    || leaf.validFromDate.getTime() > now.getTime()
    || !leaf.checkHost(service);
}

export function issueAgentCertificate(authority: AgentCertificateAuthority, service: string,
  now = new Date(), serial = BigInt(`0x${cryptoRandomHex()}`)) {
  const ca = forge.pki.certificateFromPem(authority.certificatePem);
  const caKey = forge.pki.privateKeyFromPem(authority.privateKeyPem);
  if (!caKey.n) throw new Error("Agent CA private key must be RSA");
  const caPublicKey = createPublicKey(authority.certificatePem);
  const privatePublicKey = forge.pki.publicKeyToPem(forge.pki.setRsaPublicKey(caKey.n, caKey.e));
  if (caPublicKey.asymmetricKeyType !== "rsa" || !createPublicKey(privatePublicKey).equals(caPublicKey)) {
    throw new Error("Agent CA certificate does not match its private key");
  }
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = forge.pki.publicKeyFromPem(keys.publicKey.export({ format: "pem", type: "spki" }).toString());
  certificate.serialNumber = serial.toString(16).padStart(16, "0");
  certificate.validity.notBefore = new Date(now.getTime() - 5 * 60_000);
  certificate.validity.notAfter = new Date(now.getTime() + 90 * 86_400_000);
  certificate.setSubject([{ name: "commonName", value: service }]);
  certificate.setIssuer(ca.subject.attributes);
  certificate.setExtensions([
    { name: "basicConstraints", cA: false, critical: true },
    { name: "keyUsage", digitalSignature: true, keyEncipherment: true, critical: true },
    { name: "extKeyUsage", serverAuth: true },
    { name: "subjectAltName", altNames: [{ type: 2, value: service }] },
  ]);
  certificate.sign(caKey, forge.md.sha256.create());
  return {
    cert: `${forge.pki.certificateToPem(certificate)}${authority.certificatePem}`,
    key: keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
}

function cryptoRandomHex() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}

export function trustedCaCertificate(value: string) {
  const parsed = new X509Certificate(value);
  if (!parsed.ca) throw new Error("Agent signing certificate authority must have CA=true");
}

export async function waitForAgentReady(endpoint: URL, ca: string, timeoutMs = 180_000, certificateFingerprint?: string) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await agentReady(endpoint, ca, certificateFingerprint)) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("Agent did not become HTTPS-ready before the provisioning deadline");
}

function agentReady(endpoint: URL, ca: string, certificateFingerprint?: string) {
  return new Promise<boolean>((resolve) => {
    const req = request({ protocol: endpoint.protocol, hostname: endpoint.hostname, port: endpoint.port,
      path: "/health", method: "GET", ca, servername: endpoint.hostname, signal: AbortSignal.timeout(3000) }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { status?: unknown };
          const peer = response.socket && "getPeerCertificate" in response.socket
            ? (response.socket as import("node:tls").TLSSocket).getPeerCertificate() : undefined;
          resolve(response.statusCode === 200 && body.status === "ok"
            && (!certificateFingerprint || peer?.fingerprint256 === certificateFingerprint));
        } catch {
          resolve(false);
        }
      });
      response.on("error", () => resolve(false));
    });
    req.on("error", () => resolve(false));
    req.end();
  });
}
