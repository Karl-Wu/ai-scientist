import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { localAgentEnvironment } from "./local-agent-config.ts";
import { RegistryError, type AgentRegistry } from "./registry.ts";
import type { readConfig } from "./config.ts";

type AgentTokenSettings = NonNullable<ReturnType<typeof readConfig>["agentToken"]>;
type Registration = Awaited<ReturnType<AgentRegistry["localRegistrations"]>>[number];
interface State { port: number; child?: ChildProcess; starting?: Promise<void>; legacy: boolean }

export class LocalAgentManager {
  private readonly states = new Map<string, State>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly reservedPorts = new Set<number>();
  private stopping = false;
  private readonly registry: AgentRegistry;
  private readonly token: AgentTokenSettings;
  private readonly config: ReturnType<typeof readConfig>;
  private readonly root: string;
  private readonly basePort: number;
  constructor(registry: AgentRegistry, token: AgentTokenSettings, config: ReturnType<typeof readConfig>,
    root = resolve(config.localStateRoot), basePort = Number(process.env.KADY_PORT?.trim() || "8000")) {
    this.registry = registry;
    this.token = token;
    this.config = config;
    this.root = root;
    this.basePort = basePort;
    mkdirSync(this.root, { recursive: true });
  }

  async restore() {
    const existing = await this.registry.localRegistrations();
    for (const agent of existing) {
      const endpoint = new URL(agent.endpoint);
      if (endpoint.hostname !== "127.0.0.1") continue;
      const port = Number(endpoint.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid registered local Agent port");
      this.reservedPorts.add(port);
      this.states.set(agent.userId, { port, legacy: agent.agentId === "agent-local" && agent.userId === this.config.localUserId });
    }
    for (const agent of existing) {
      if (this.states.has(agent.userId)) await this.start(agent);
    }
  }

  async ensure(userId: string): Promise<void> {
    const operation = this.queue.then(async () => {
      if (this.stopping) throw new Error("Local Agent manager is stopping");
      let agent: Registration;
      try {
        agent = await this.registry.resolve(userId);
      } catch (error) {
        if (!(error instanceof RegistryError) || error.code !== "agent_not_registered") throw error;
        const agentId = `agent-${userId.replaceAll("-", "").slice(0, 12)}`;
        const port = this.allocatePort();
        agent = { agentId, userId, endpoint: new URL(`http://127.0.0.1:${port}`) };
        await this.registry.register({ agentId, userId, endpoint: agent.endpoint.toString(), provider: "local", deploymentRef: {} });
        this.states.set(userId, { port, legacy: false });
        this.reservedPorts.add(port);
      }
      await this.start(agent);
    });
    this.queue = operation.catch(() => {});
    return operation;
  }

  private allocatePort(): number {
    for (let port = this.basePort; port < this.basePort + 100; port++) if (!this.reservedPorts.has(port)) return port;
    throw new Error("No local Agent port is available");
  }

  private dataRoot(userId: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) throw new Error("Invalid local user ID");
    return resolve(this.root, userId);
  }

  private async start(agent: Registration) {
    const state = this.states.get(agent.userId) ?? { port: Number(new URL(agent.endpoint).port), legacy: false };
    this.states.set(agent.userId, state);
    this.reservedPorts.add(state.port);
    if (state.child && state.child.exitCode === null) return;
    if (state.starting) return state.starting;
    if (await this.healthy(agent.endpoint)) return;
    state.starting = this.spawn(agent, state);
    try { await state.starting; }
    finally { state.starting = undefined; }
  }

  private async spawn(agent: Registration, state: State) {
    const environment = localAgentEnvironment(agent.agentId, agent.userId, state.port, this.token);
    const dataRoot = state.legacy ? undefined : this.dataRoot(agent.userId);
    if (dataRoot) mkdirSync(dataRoot, { recursive: true });
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: resolve(import.meta.dirname, "../../server"), stdio: "inherit",
      env: {
        ...process.env,
        KADY_AGENT_ID: environment.KADY_AGENT_ID,
        KADY_OWNER_USER_ID: environment.KADY_OWNER_USER_ID,
        KADY_GATEWAY_ISSUER: environment.KADY_GATEWAY_ISSUER,
        KADY_GATEWAY_PUBLIC_KEYS: environment.KADY_GATEWAY_PUBLIC_KEYS,
        KADY_HOST: "127.0.0.1",
        KADY_PORT: String(state.port),
        KADY_AUTH_TOKEN: randomBytes(32).toString("base64url"),
        KADY_ALLOWED_ORIGINS: this.config.publicOrigin ?? "http://localhost:3000",
        ...(dataRoot ? {
          KADY_ENV_FILE: resolve(dataRoot, ".env"),
          KADY_PROJECTS_ROOT: resolve(dataRoot, "projects"),
          KADY_PI_AGENT_DIR: resolve(dataRoot, "pi-agent"),
        } : {}),
      },
    });
    state.child = child;
    child.once("exit", (code, signal) => {
      if (state.child === child) state.child = undefined;
      if (!this.stopping) console.error(`Local Agent ${agent.agentId} exited (code=${code}, signal=${signal}); the next sign-in will restart it`);
    });
    try {
      await this.waitUntilReady(agent.endpoint, child);
      console.info(`Local Agent ${agent.agentId} is ready for user ${agent.userId}`);
    } catch (error) {
      child.kill("SIGTERM");
      if (state.child === child) state.child = undefined;
      throw error;
    }
  }

  private async healthy(endpoint: URL) {
    try {
      const response = await fetch(new URL("/health", endpoint), { signal: AbortSignal.timeout(1000), cache: "no-store" });
      return response.ok;
    } catch { return false; }
  }

  private async waitUntilReady(endpoint: URL, child: ChildProcess) {
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`Local Agent exited with code ${child.exitCode}`);
      if (await this.healthy(endpoint)) return;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error("Local Agent did not become ready within 45 seconds");
  }

  stop() {
    this.stopping = true;
    for (const state of this.states.values()) state.child?.kill("SIGTERM");
  }
}
