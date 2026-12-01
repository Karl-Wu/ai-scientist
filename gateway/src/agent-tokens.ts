import { createPrivateKey, createPublicKey, randomUUID, type JsonWebKey as NodeJwk } from "node:crypto";
import { importJWK, SignJWT, type JWK, type JSONWebKeySet } from "jose";

type SigningKey = Awaited<ReturnType<typeof importJWK>>;

export interface AgentTokenSettings {
  issuer: string;
  signingKey: string;
  publicKeys: string;
}

async function privateKeyFrom(value: string): Promise<{ key: SigningKey; kid: string; publicKey: JWK }> {
  let jwk: JWK;
  try {
    jwk = JSON.parse(value) as JWK;
  } catch {
    throw new Error("agentToken.signingKey must be an EC P-256 private JWK");
  }
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.d !== "string" || !jwk.d
    || typeof jwk.kid !== "string" || !jwk.kid || jwk.alg !== "ES256" || jwk.use !== "sig") {
    throw new Error("agentToken.signingKey must be an EC P-256 private JWK with kid, alg=ES256 and use=sig");
  }
  return { key: await importJWK(jwk, "ES256"), kid: jwk.kid,
    publicKey: createPublicKey(createPrivateKey({ key: jwk as NodeJwk, format: "jwk" })).export({ format: "jwk" }) };
}

export function validatePublicKeys(value: string): JSONWebKeySet {
  let jwks: JSONWebKeySet;
  try {
    jwks = JSON.parse(value) as JSONWebKeySet;
  } catch {
    throw new Error("agentToken.publicKeys must be a public JWKS");
  }
  if (!Array.isArray(jwks.keys) || jwks.keys.length === 0 || jwks.keys.some((key) => !key
    || key.kty !== "EC" || key.crv !== "P-256" || key.d !== undefined || typeof key.kid !== "string" || !key.kid
    || key.alg !== "ES256" || key.use !== "sig") || new Set(jwks.keys.map((key) => key.kid)).size !== jwks.keys.length) {
    throw new Error("agentToken.publicKeys must contain unique EC P-256 public keys with kid, alg=ES256 and use=sig");
  }
  return jwks;
}

export class AgentTokenIssuer {
  private readonly settings: AgentTokenSettings;
  private readonly key: Promise<{ key: SigningKey; kid: string; publicKey: JWK }>;
  constructor(settings: AgentTokenSettings) {
    this.settings = settings;
    this.key = (async () => {
      const privateKey = await privateKeyFrom(settings.signingKey);
      const publicKeys = validatePublicKeys(settings.publicKeys);
      const publicKey = publicKeys.keys.find((key) => key.kid === privateKey.kid);
      if (!publicKey) {
        throw new Error("agentToken.publicKeys must contain the active signing key ID");
      }
      if (publicKey.kty !== privateKey.publicKey.kty || publicKey.crv !== privateKey.publicKey.crv
        || publicKey.x !== privateKey.publicKey.x || publicKey.y !== privateKey.publicKey.y) {
        throw new Error("agentToken.publicKeys must contain the public key matching the active signing key");
      }
      return privateKey;
    })();
  }

  async issue(userId: string, agentId: string): Promise<string> {
    const active = await this.key;
    return new SignJWT({}).setProtectedHeader({ alg: "ES256", kid: active.kid })
      .setIssuer(this.settings.issuer).setSubject(userId).setAudience(agentId)
      .setIssuedAt().setExpirationTime("1 minute").setJti(randomUUID()).sign(active.key);
  }
}
