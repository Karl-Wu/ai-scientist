import type pg from "pg";

interface RegistryDatabase {
  connect: () => Promise<pg.PoolClient>;
  query: <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params?: unknown[]) => Promise<pg.QueryResult<T>>;
}

export interface AgentRegistration {
  agentId: string;
  userId: string;
  endpoint: string;
  provider: "kubernetes" | "local";
  deploymentRef: Record<string, unknown>;
}

export class RegistryError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export class AgentRegistry {
  private readonly database: RegistryDatabase;
  constructor(database: RegistryDatabase) {
    this.database = database;
  }

  async register(input: AgentRegistration) {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(input.agentId)) throw new RegistryError("invalid_agent_id", 400, "Agent ID is invalid");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.userId)) {
      throw new RegistryError("invalid_user_id", 400, "User ID is invalid");
    }
    const endpoint = parseEndpoint(input.endpoint, input.provider);
    const deploymentRef = input.provider === "kubernetes" ? validateKubernetesRef(input.deploymentRef) : { endpoint: endpoint.toString() };
    const db = await this.database.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(hashtext($1)), pg_advisory_xact_lock(hashtext($2))",
        [`agent:${input.agentId}`, `user:${input.userId}`]);
      const user = await db.query("SELECT id FROM users WHERE id = $1 AND deleted_at IS NULL AND disabled_at IS NULL FOR UPDATE", [input.userId]);
      if (!user.rowCount) throw new RegistryError("user_unavailable", 404, "The user must sign in before an Agent is assigned");
      const instance = await db.query<{
        endpoint: string; provider: string; deployment_ref: Record<string, unknown>; deleted_at: Date | null;
      }>("SELECT endpoint, provider, deployment_ref, deleted_at FROM agent_instances WHERE id = $1 FOR UPDATE", [input.agentId]);
      const existing = instance.rows[0];
      if (existing && !existing.deleted_at && (existing.endpoint !== endpoint.toString()
        || existing.provider !== input.provider || JSON.stringify(existing.deployment_ref) !== JSON.stringify(deploymentRef))) {
        throw new RegistryError("agent_exists", 409, "The Agent is already registered; retire it before changing its deployment");
      }
      if (existing?.deleted_at) throw new RegistryError("agent_retired", 409, "The retired Agent ID must be explicitly restored before reuse");
      if (!existing) {
        await db.query(`INSERT INTO agent_instances (id, provider, deployment_ref, endpoint)
          VALUES ($1, $2, $3, $4)`, [input.agentId, input.provider, JSON.stringify(deploymentRef), endpoint.toString()]);
      }
      const assignment = await db.query<{ agent_id: string }>(
        "SELECT agent_id FROM agent_assignments WHERE user_id = $1 AND deleted_at IS NULL FOR UPDATE", [input.userId]);
      if (assignment.rows[0] && assignment.rows[0].agent_id !== input.agentId) {
        throw new RegistryError("user_already_assigned", 409, "The user already has a different Agent");
      }
      const assignedUser = await db.query("SELECT user_id FROM agent_assignments WHERE agent_id = $1 AND deleted_at IS NULL", [input.agentId]);
      if (assignedUser.rows[0] && assignedUser.rows[0].user_id !== input.userId) {
        throw new RegistryError("agent_already_assigned", 409, "The Agent already belongs to another user");
      }
      if (!assignment.rowCount) await db.query("INSERT INTO agent_assignments (user_id, agent_id) VALUES ($1, $2)", [input.userId, input.agentId]);
      await db.query("COMMIT");
      return { agentId: input.agentId, userId: input.userId };
    } catch (error) {
      await db.query("ROLLBACK");
      if (error instanceof RegistryError) throw error;
      throw error;
    } finally {
      db.release();
    }
  }

  async resolve(userId: string) {
    const result = await this.database.query<{ agent_id: string; provider: "kubernetes" | "local"; deployment_ref: Record<string, unknown> }>(`
      SELECT a.agent_id, i.provider, i.deployment_ref FROM agent_assignments a
      JOIN agent_instances i ON i.id = a.agent_id
      JOIN users u ON u.id = a.user_id
      WHERE a.user_id = $1 AND a.deleted_at IS NULL AND i.deleted_at IS NULL
        AND u.deleted_at IS NULL AND u.disabled_at IS NULL`, [userId]);
    if (!result.rows[0]) throw new RegistryError("agent_not_registered", 404, "No Agent is assigned to this user");
    const agent = result.rows[0];
    const endpoint = agent.provider === "local" && typeof agent.deployment_ref.endpoint === "string"
      ? parseEndpoint(agent.deployment_ref.endpoint, agent.provider)
      : endpointForDeployment(agent.provider, agent.deployment_ref);
    return { agentId: agent.agent_id, userId, endpoint };
  }

  async localRegistrations() {
    const result = await this.database.query<{ agent_id: string; user_id: string; deployment_ref: Record<string, unknown> }>(`
      SELECT a.agent_id, a.user_id, i.deployment_ref FROM agent_assignments a
      JOIN agent_instances i ON i.id = a.agent_id
      JOIN users u ON u.id = a.user_id
      WHERE i.provider = 'local' AND a.deleted_at IS NULL AND i.deleted_at IS NULL
        AND u.deleted_at IS NULL AND u.disabled_at IS NULL`);
    return result.rows.map((agent) => ({ agentId: agent.agent_id, userId: agent.user_id,
      endpoint: endpointForDeployment("local", agent.deployment_ref) }));
  }

  async readiness(userId: string) {
    const agent = await this.resolve(userId);
    try {
      const response = await fetch(new URL("/health", agent.endpoint), {
        cache: "no-store", redirect: "error", signal: AbortSignal.timeout(3000), headers: { accept: "application/json" },
      });
      const body = await response.json() as { status?: unknown };
      if (!response.ok || body.status !== "ok") throw new Error("Agent is not ready");
      return { agentId: agent.agentId, ready: true as const };
    } catch {
      throw new RegistryError("agent_not_ready", 503, "The assigned Agent is not ready");
    }
  }
}

export function parseEndpoint(value: string, provider: string) {
  if (!URL.canParse(value)) throw new RegistryError("invalid_endpoint", 400, "Agent endpoint must be a valid URL");
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(provider === "local" && url.protocol === "http:" && local)) {
    throw new RegistryError("invalid_endpoint", 400, "Only local loopback Agents may use HTTP");
  }
  if (provider === "local" && !local) {
    throw new RegistryError("invalid_endpoint", 400, "Local Agents must use a loopback hostname");
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" && url.pathname !== "") {
    throw new RegistryError("invalid_endpoint", 400, "Agent endpoint must be an origin without credentials, path or query");
  }
  return new URL(url.origin);
}

export function endpointForDeployment(provider: "kubernetes" | "local", ref: Record<string, unknown>) {
  if (provider === "local") return parseEndpoint(String(ref.endpoint ?? ""), provider);
  const deployment = validateKubernetesRef(ref);
  const cluster = deployment.cluster === "in-cluster" ? "" : `.${deployment.cluster}`;
  return parseEndpoint(`https://${deployment.service}.${deployment.namespace}.svc${cluster}:${deployment.port}`, provider);
}

function validateKubernetesRef(ref: Record<string, unknown>) {
  const allowed = ["cluster", "namespace", "service", "port"];
  if (Object.keys(ref).some((key) => !allowed.includes(key))) throw new RegistryError("invalid_deployment_ref", 400, "Unknown Kubernetes deployment field");
  const cluster = ref.cluster ?? "in-cluster";
  const namespace = ref.namespace;
  const service = ref.service;
  if (typeof cluster !== "string" || typeof namespace !== "string" || typeof service !== "string"
    || ![cluster, namespace, service].every((value) => /^[a-z0-9][a-z0-9.-]{0,252}$/.test(value))) {
    throw new RegistryError("invalid_deployment_ref", 400, "Kubernetes cluster, namespace and Service names are invalid");
  }
  if (!Number.isInteger(ref.port) || Number(ref.port) < 1 || Number(ref.port) > 65535) {
    throw new RegistryError("invalid_deployment_ref", 400, "Kubernetes Service port is invalid");
  }
  return { cluster, namespace, service, port: Number(ref.port) };
}
