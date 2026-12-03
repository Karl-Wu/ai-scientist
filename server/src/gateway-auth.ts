import { createHash } from "node:crypto";
import { createLocalJWKSet, jwtVerify, type JWTPayload, type JSONWebKeySet } from "jose";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { authTokenMatches } from "./auth.ts";

export interface GatewayAuthSettings {
  agentId: string;
  userId: string;
  publicKeys: JSONWebKeySet;
  issuer: string;
}

export function gatewayAuthSettings(env: NodeJS.ProcessEnv = process.env): GatewayAuthSettings | undefined {
  const agentId = env.KADY_AGENT_ID?.trim();
  const userId = env.KADY_OWNER_USER_ID?.trim();
  const keys = env.KADY_GATEWAY_PUBLIC_KEYS?.trim();
  const issuer = env.KADY_GATEWAY_ISSUER?.trim() || "agent-gateway";
  if (!agentId && !userId && !keys) return undefined;
  if (!agentId || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(agentId)
    || !userId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)
    || !keys || !issuer) {
    throw new Error("KADY_AGENT_ID, KADY_OWNER_USER_ID and KADY_GATEWAY_PUBLIC_KEYS must be configured together");
  }
  let publicKeys: JSONWebKeySet;
  try {
    publicKeys = JSON.parse(keys) as JSONWebKeySet;
  } catch {
    throw new Error("KADY_GATEWAY_PUBLIC_KEYS must be a JSON Web Key Set");
  }
  if (!Array.isArray(publicKeys.keys) || publicKeys.keys.length === 0
    || publicKeys.keys.some((key) => !key || typeof key !== "object" || key.kty !== "EC"
      || key.crv !== "P-256" || typeof key.x !== "string" || !key.x || typeof key.y !== "string" || !key.y
      || key.d !== undefined || typeof key.kid !== "string" || !key.kid
      || (key.alg !== undefined && key.alg !== "ES256") || (key.use !== undefined && key.use !== "sig"))
    || new Set(publicKeys.keys.map((key) => key.kid)).size !== publicKeys.keys.length) {
    throw new Error("KADY_GATEWAY_PUBLIC_KEYS must contain only EC P-256 public keys with key IDs");
  }
  return { agentId, userId, publicKeys, issuer };
}

export async function verifyGatewayToken(token: string, settings: GatewayAuthSettings): Promise<JWTPayload> {
  const { payload } = await jwtVerify(token, createLocalJWKSet(settings.publicKeys), {
    algorithms: ["ES256"],
    issuer: settings.issuer,
    audience: settings.agentId,
    requiredClaims: ["sub", "exp", "iat", "jti"],
    maxTokenAge: "2 minutes",
    clockTolerance: 5,
  });
  if (typeof payload.sub !== "string" || !payload.sub) throw new Error("missing_subject");
  return payload;
}

function tokenFrom(request: FastifyRequest) {
  const value = request.headers["x-kady-gateway-token"];
  return typeof value === "string" && value ? value : undefined;
}

export function registerGatewayAuth(app: FastifyInstance, settings = gatewayAuthSettings()): void {
  if (!settings) return;
  const internalToken = process.env.KADY_AUTH_TOKEN?.trim();
  if (internalToken && internalToken.length < 16) throw new Error("KADY_AUTH_TOKEN must contain at least 16 characters in Gateway-managed mode");
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.url.split("?", 1)[0] === "/health") return;
    const path = request.url.split("?", 1)[0];
    const callbackPath = path === "/subagents/meter/admit" || path === "/subagents/meter/usage"
      || /^\/projects\/[^/]+\/notebook\/memory\/(?:search|record|tool)$/.test(path)
      || /^\/modal\/jobs(?:\/[^/]+(?:\/(?:cancel|results))?)?$/.test(path);
    const address = request.socket.remoteAddress?.toLowerCase();
    const loopback = address === "::1" || address === "::ffff:127.0.0.1" || address?.startsWith("127.");
    if (internalToken && loopback && callbackPath && authTokenMatches(request, internalToken)) return;
    const token = tokenFrom(request);
    if (!token) {
      reply.header("X-Kady-Auth", "gateway").code(401).send({ reason: "gateway_token_required" });
      return;
    }
    try {
      const payload = await verifyGatewayToken(token, settings);
      if (payload.sub !== settings.userId) {
        reply.header("X-Kady-Auth", "gateway").code(403).send({ reason: "user_mismatch" });
        return;
      }
      request.log.debug({ tokenIdHash: createHash("sha256").update(String(payload.jti)).digest("hex").slice(0, 16) }, "Gateway request authenticated");
    } catch {
      reply.header("X-Kady-Auth", "gateway").code(401).send({ reason: "gateway_token_invalid" });
    }
  });
}
