import { createHash, randomBytes } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";

export const SESSION_COOKIE = "kady_session";
export const LOGOUT_COOKIE = "kady_logout";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const cookieOptions = (secure: boolean) => ({ httpOnly: true, sameSite: "lax" as const, secure, path: "/" });

interface WorkbenchLogoutSettings {
  productCode: string;
  logoutBridgeUrl: string;
  environment: string;
}

interface SessionDatabase {
  query: <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params?: unknown[]) => Promise<pg.QueryResult<T>>;
}

export class SessionService {
  private readonly database: SessionDatabase;
  private readonly secure: boolean;
  private readonly publicOrigin: string;
  private readonly workbench?: WorkbenchLogoutSettings;
  private loginTargetProvider?: () => Promise<string>;
  constructor(database: SessionDatabase, secure: boolean, publicOrigin: string, workbench?: WorkbenchLogoutSettings) {
    this.database = database;
    this.secure = secure;
    this.publicOrigin = publicOrigin;
    this.workbench = workbench;
  }

  get publicOriginValue(): string {
    return this.publicOrigin;
  }

  setLoginTargetProvider(provider?: () => Promise<string>) {
    this.loginTargetProvider = provider;
  }

  async create(reply: FastifyReply, userId: string) {
    const value = randomBytes(32).toString("base64url");
    await this.database.query("INSERT INTO login_sessions (id_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '8 hours')", [hash(value), userId]);
    reply.setCookie(SESSION_COOKIE, value, { ...cookieOptions(this.secure), maxAge: 8 * 3600 });
  }

  async current(request: FastifyRequest) {
    const value = request.cookies[SESSION_COOKIE];
    if (!value) return undefined;
    const result = await this.database.query<{ user_id: string }>(`SELECT s.user_id FROM login_sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.id_hash = $1 AND s.expires_at > now() AND s.revoked_at IS NULL AND s.deleted_at IS NULL
        AND u.deleted_at IS NULL AND u.disabled_at IS NULL`, [hash(value)]);
    if (!result.rows[0]) return undefined;
    await this.database.query("UPDATE login_sessions SET last_seen_at = now() WHERE id_hash = $1", [hash(value)]);
    return { userId: result.rows[0].user_id };
  }

  async me(request: FastifyRequest, reply: FastifyReply) {
    const session = await this.current(request);
    if (!session) return reply.code(401).header("X-Kady-Auth", "login").send({ error: "login_required" });
    reply.header("Cache-Control", "no-store");
    const profile = await this.database.query<{
      display_name: string | null;
      email: string | null;
      username: string | null;
      organization: string | null;
    }>(`SELECT display_name, email, username, organization FROM oidc_identities
      WHERE user_id = $1 AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 1`, [session.userId]);
    const identity = profile.rows[0];
    return {
      userId: session.userId,
      authenticated: true,
      displayName: identity?.display_name ?? null,
      email: identity?.email ?? null,
      username: identity?.username ?? null,
      organization: identity?.organization ?? null,
    };
  }

  async logout(request: FastifyRequest, reply: FastifyReply) {
    const value = request.cookies[SESSION_COOKIE];
    if (value) await this.database.query("UPDATE login_sessions SET revoked_at = now() WHERE id_hash = $1 AND revoked_at IS NULL", [hash(value)]);
    reply.clearCookie(SESSION_COOKIE, cookieOptions(this.secure));
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    if (!this.workbench || !this.publicOrigin) return { loggedOut: true };
    const authorizationUrl = await this.loginTargetProvider?.();
    if (!authorizationUrl) throw new Error("Workbench logout requires OIDC");

    let state: string | undefined = request.cookies[LOGOUT_COOKIE];
    const current = state && (await this.database.query(`SELECT 1 FROM logout_transactions
      WHERE state_hash = $1 AND consumed_at IS NULL AND deleted_at IS NULL AND expires_at > now()`, [hash(state)])).rowCount;
    if (!state || !current) {
      state = randomBytes(32).toString("base64url");
      await this.database.query("INSERT INTO logout_transactions (state_hash, expires_at) VALUES ($1, now() + interval '5 minutes')", [hash(state)]);
      reply.setCookie(LOGOUT_COOKIE, state, { ...cookieOptions(this.secure), maxAge: 5 * 60 });
    }
    const callback = new URL(`${this.publicOrigin}/auth/logout-complete`);
    callback.searchParams.set("state", state);
    const bridge = new URL(this.workbench.logoutBridgeUrl);
    bridge.searchParams.set("productCode", this.workbench.productCode);
    bridge.searchParams.set("env", this.workbench.environment);
    bridge.searchParams.set("post_logout_redirect_uri", callback.toString());
    bridge.searchParams.set("return_to", `/auth/oidc-login?target=${encodeURIComponent(authorizationUrl)}`);
    return { loggedOut: true, workbenchLogoutUrl: bridge.toString() };
  }

  async logoutComplete(request: FastifyRequest, reply: FastifyReply) {
    const state = (request.query as { state?: unknown }).state;
    const cookieState = request.cookies[LOGOUT_COOKIE];
    reply.header("Cache-Control", "no-store").header("Referrer-Policy", "no-referrer");
    const valid = typeof state === "string" && state !== "" && cookieState === state
      ? await this.database.query(`UPDATE logout_transactions SET consumed_at = now()
        WHERE state_hash = $1 AND consumed_at IS NULL AND deleted_at IS NULL AND expires_at > now() RETURNING state_hash`, [hash(state)])
      : undefined;
    if (!valid?.rowCount) return reply.code(400).redirect(`${this.publicOrigin}/?logout_incomplete=1`);
    reply.clearCookie(LOGOUT_COOKIE, cookieOptions(this.secure));
    return reply.redirect(`${this.publicOrigin}/?logged_out=1`);
  }

  requireCsrf(request: FastifyRequest, reply: FastifyReply) {
    if (request.headers["x-kady-csrf"] !== "1" || request.headers.origin !== this.publicOrigin) {
      reply.code(403).send({ error: "csrf_required" });
      return false;
    }
    return true;
  }
}
