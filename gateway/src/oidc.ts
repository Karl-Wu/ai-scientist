import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import * as client from "openid-client";
import type pg from "pg";
import { findOrCreateUser } from "./identity.ts";
import type { SessionService } from "./sessions.ts";

interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  scopes: string;
  allowInsecure: boolean;
  productCode?: string;
  environment?: "test";
}

interface OidcDatabase {
  connect: () => Promise<pg.PoolClient>;
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const safeReturnTo = (value: unknown) => typeof value === "string" && /^\/(?!\/)/.test(value) && !value.includes("\\") ? value : "/";

function textClaim(value: unknown, maxLength: number) {
  return typeof value === "string" && value.trim() && value.length <= maxLength ? value.trim() : null;
}

function displayProfile(claims: Record<string, unknown>) {
  const nameParts = [textClaim(claims.given_name, 100), textClaim(claims.family_name, 100)].filter(Boolean).join(" ");
  const displayName = textClaim(claims.display_name, 200) ?? textClaim(claims.name, 200) ?? (nameParts || null);
  return {
    displayName,
    email: textClaim(claims.email, 320),
    username: textClaim(claims.preferred_username, 200) ?? textClaim(claims.username, 200),
    organization: textClaim(claims.organization, 300)
      ?? textClaim(claims.org_name, 300) ?? textClaim(claims.tenant_name, 300),
  };
}

export class OidcService {
  private configuration?: Promise<client.Configuration>;
  private readonly settings: OidcSettings;
  private readonly publicOrigin: string;
  private readonly database: OidcDatabase;
  private readonly sessions: SessionService;
  private onAuthenticated?: (userId: string) => Promise<void>;
  constructor(settings: OidcSettings, publicOrigin: string, database: OidcDatabase, sessions: SessionService,
    onAuthenticated?: (userId: string) => Promise<void>) {
    this.settings = settings;
    this.publicOrigin = publicOrigin;
    this.database = database;
    this.sessions = sessions;
    this.onAuthenticated = onAuthenticated;
  }

  setAuthenticatedHandler(handler?: (userId: string) => Promise<void>) {
    this.onAuthenticated = handler;
  }

  private discover() {
    this.configuration ??= client.discovery(new URL(this.settings.issuer), this.settings.clientId, this.settings.clientSecret,
      this.settings.clientSecret ? client.ClientSecretPost(this.settings.clientSecret) : client.None(), {
        timeout: 10,
        execute: this.settings.allowInsecure ? [client.allowInsecureRequests] : [],
      });
    return this.configuration;
  }

  private async authorizationUrl(request: FastifyRequest) {
    const state = token();
    const nonce = token();
    const pkceVerifier = client.randomPKCECodeVerifier();
    const returnTo = safeReturnTo((request.query as { returnTo?: unknown }).returnTo);
    const db = await this.database.connect();
    try {
      await db.query(`INSERT INTO oidc_transactions (state_hash, nonce, pkce_verifier, return_to, expires_at)
        VALUES ($1, $2, $3, $4, now() + interval '10 minutes')`, [hash(state), nonce, pkceVerifier, returnTo]);
    } finally {
      db.release();
    }
    const redirectUri = `${this.publicOrigin}/auth/callback`;
    return client.buildAuthorizationUrl(await this.discover(), {
      redirect_uri: redirectUri,
      scope: this.settings.scopes,
      state,
      nonce,
      code_challenge: await client.calculatePKCECodeChallenge(pkceVerifier),
      code_challenge_method: "S256",
    });
  }

  async login(request: FastifyRequest, reply: FastifyReply) {
    const authorizationUrl = await this.authorizationUrl(request);
    reply.header("Cache-Control", "no-store");
    return reply.redirect(authorizationUrl.toString());
  }

  async loginUrl(request: FastifyRequest, reply: FastifyReply) {
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    return { authorizationUrl: (await this.authorizationUrl(request)).toString() };
  }

  async authorizationTarget(returnTo = "/") {
    return (await this.authorizationUrl({ query: { returnTo } } as FastifyRequest)).toString();
  }

  async callback(request: FastifyRequest, reply: FastifyReply) {
    const state = (request.query as { state?: unknown }).state;
    if (typeof state !== "string" || !state) return reply.code(400).send({ error: "invalid_login_transaction" });
    const db = await this.database.connect();
    let transaction: { nonce: string; pkce_verifier: string; return_to: string } | undefined;
    try {
      await db.query("BEGIN");
      const result = await db.query<{ nonce: string; pkce_verifier: string; return_to: string }>(`SELECT nonce, pkce_verifier, return_to FROM oidc_transactions
        WHERE state_hash = $1 AND expires_at > now() AND consumed_at IS NULL AND deleted_at IS NULL FOR UPDATE`, [hash(state)]);
      transaction = result.rows[0];
      if (!transaction) {
        await db.query("ROLLBACK");
        return reply.code(400).send({ error: "invalid_login_transaction" });
      }
      await db.query("UPDATE oidc_transactions SET consumed_at = now() WHERE state_hash = $1", [hash(state)]);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
    try {
      const tokens = await client.authorizationCodeGrant(await this.discover(), new URL(`${this.publicOrigin}${request.raw.url}`), {
        expectedState: state,
        expectedNonce: transaction.nonce,
        pkceCodeVerifier: transaction.pkce_verifier,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims) return reply.code(400).send({ error: "invalid_identity_token" });
      const userInfo = await client.fetchUserInfo(await this.discover(), tokens.access_token, claims.sub);
      const userId = await findOrCreateUser(this.database, claims.iss, claims.sub,
        displayProfile({ ...claims, ...userInfo }));
      if (this.onAuthenticated) {
        try {
          await this.onAuthenticated(userId);
        } catch (error) {
          request.log.warn({ err: error }, "Local Agent provisioning failed");
          return reply.code(503).send({ error: "agent_provisioning_failed" });
        }
      }
      await this.sessions.create(reply, userId);
      reply.header("Cache-Control", "no-store");
      return reply.redirect(transaction.return_to);
    } catch (error) {
      request.log.warn({ error: error instanceof Error ? error.name : "unknown" }, "OIDC callback failed");
      return reply.code(401).send({ error: "oidc_authentication_failed" });
    }
  }
}
