import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import type { AgentTokenIssuer } from "./agent-tokens.ts";
import { RegistryError, type AgentRegistry } from "./registry.ts";
import type { SessionService } from "./sessions.ts";

const API_PREFIX = "/api/kady";
export const MAX_PROXY_REQUEST_BYTES = 1024 * 1024 * 1024;
const STRIP_REQUEST_HEADERS = new Set([
  "connection", "content-length", "cookie", "host", "keep-alive", "proxy-authorization", "proxy-connection",
  "te", "trailer", "upgrade", "x-kady-gateway-token", "x-kady-token", "authorization",
  "x-user", "x-user-id", "x-username", "x-user-email", "x-auth-user", "x-auth-request-user",
  "x-auth-request-email", "x-forwarded-user", "x-forwarded-email", "x-forwarded-client-cert",
  "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "via",
]);
const STRIP_RESPONSE_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade",
  "set-cookie", "access-control-allow-origin", "access-control-allow-credentials", "access-control-allow-methods",
  "access-control-allow-headers", "access-control-expose-headers",
]);

export class AgentProxy {
  private readonly sessions: SessionService;
  private readonly registry: AgentRegistry;
  private readonly tokens: AgentTokenIssuer;
  private readonly ca?: string;
  private readonly lookup?: LookupFunction;
  private readonly ensureAgent?: (userId: string) => Promise<void>;
  constructor(sessions: SessionService, registry: AgentRegistry, tokens: AgentTokenIssuer, ca?: string, lookup?: LookupFunction,
    ensureAgent?: (userId: string) => Promise<void>) {
    this.sessions = sessions;
    this.registry = registry;
    this.tokens = tokens;
    this.ca = ca;
    this.lookup = lookup;
    this.ensureAgent = ensureAgent;
  }

  static target(endpoint: URL, requestUrl: string): URL {
    const path = requestUrl.slice(API_PREFIX.length) || "/";
    const pathname = path.split("?", 1)[0] ?? "";
    if ((!path.startsWith("/") && !path.startsWith("?")) || pathname.startsWith("//") || pathname.includes("\\")
      || /%(?:2f|5c)/i.test(pathname)) throw new Error("invalid_request_path");
    const target = new URL(path.startsWith("?") ? `/${path}` : path, endpoint);
    if (target.origin !== endpoint.origin) throw new Error("invalid_request_path");
    return target;
  }

  async forward(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    reply.header("X-Content-Type-Options", "nosniff").header("Referrer-Policy", "no-referrer");
    const session = await this.sessions.current(request);
    if (!session) {
      reply.code(401).header("X-Kady-Auth", "login").header("Cache-Control", "no-store").send({ error: "login_required" });
      return;
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(request.method)
      && (request.headers.origin !== this.sessions.publicOriginValue || request.headers["x-kady-csrf"] !== "1")) {
      reply.code(403).header("Cache-Control", "no-store").send({ error: "csrf_required" });
      return;
    }
    if (this.ensureAgent) await this.ensureAgent(session.userId);
    let agent;
    try {
      agent = await this.registry.resolve(session.userId);
    } catch (error) {
      if (error instanceof RegistryError) {
        reply.code(error.status).header("Cache-Control", "no-store").send({ error: error.code });
        return;
      }
      throw error;
    }
    let target: URL;
    try {
      target = AgentProxy.target(agent.endpoint, request.url);
    } catch {
      reply.code(400).send({ error: "invalid_request_path" });
      return;
    }
    const length = Number(request.headers["content-length"] ?? 0);
    if (!Number.isFinite(length) || length > MAX_PROXY_REQUEST_BYTES) {
      reply.code(413).send({ error: "request_too_large" });
      return;
    }
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      if (STRIP_REQUEST_HEADERS.has(name) || value === undefined) continue;
      headers[name] = Array.isArray(value) ? value.join(", ") : String(value);
    }
    if (!["GET", "HEAD"].includes(request.method) && !headers["transfer-encoding"]) {
      headers["content-length"] = String(length);
    }
    if (headers["transfer-encoding"] && headers["transfer-encoding"].toLowerCase() !== "chunked") {
      reply.code(400).send({ error: "unsupported_transfer_encoding" });
      return;
    }
    headers.host = agent.endpoint.host;
    headers.origin = this.sessions.publicOriginValue;
    headers["x-kady-gateway-token"] = await this.tokens.issue(session.userId, agent.agentId);
    headers["x-kady-csrf"] = "1";
    headers["x-accel-buffering"] = "no";
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const transport = agent.endpoint.protocol === "https:" ? https : http;
      const upstream = transport.request({
        agent: false,
        protocol: agent.endpoint.protocol, hostname: agent.endpoint.hostname, port: agent.endpoint.port,
        method: request.method, path: `${target.pathname}${target.search}`, headers, ca: this.ca,
        ...(this.ca && agent.endpoint.protocol === "https:" ? { servername: agent.endpoint.hostname, lookup: this.lookup } : {}),
      }, (response) => {
        upstream.setTimeout(0);
        upstream.socket?.setTimeout(0);
        const responseHeaders = { ...response.headers };
        for (const token of String(response.headers.connection ?? "").split(",")) delete responseHeaders[token.trim().toLowerCase()];
        for (const [name, value] of Object.entries(responseHeaders)) {
          if (value !== undefined && !STRIP_RESPONSE_HEADERS.has(name)) reply.header(name, value);
        }
        if (response.headers["content-type"]?.includes("text/event-stream")) {
          reply.header("x-accel-buffering", "no").header("cache-control", "no-cache");
        }
        reply.code(response.statusCode ?? 502).send(response);
        response.on("error", (error) => {
          request.log.warn({ err: error, agentId: agent.agentId }, "Agent response stream failed");
          reply.raw.destroy(error);
          finish();
        });
        finish();
      });
      upstream.on("socket", (socket) => socket.setTimeout(0));
      upstream.setTimeout(10_000, () => upstream.destroy(new Error("Agent connection timed out")));
      upstream.on("error", (error) => {
        request.log.warn({ err: error, agentId: agent.agentId }, "Agent request failed");
        if (reply.sent || reply.raw.headersSent) {
          reply.raw.destroy(error);
          finish();
          return;
        }
        reply.code(502).header("content-type", "application/json; charset=utf-8").header("cache-control", "no-store").send({ error: "backend_unreachable" });
        finish();
      });
      request.raw.on("aborted", () => { upstream.destroy(); finish(); });
      reply.raw.on("close", () => {
        if (!reply.raw.writableEnded) upstream.destroy();
        finish();
      });
      request.raw.on("error", (error) => { upstream.destroy(error); finish(); });
      if (["GET", "HEAD"].includes(request.method)) upstream.end();
      else request.raw.pipe(upstream);
    });
  }
}

export function registerAgentProxy(app: FastifyInstance, proxy: AgentProxy): void {
  app.server.requestTimeout = 0;
  void app.register((scope, options, done) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", (_request, _payload, complete) => complete(null, undefined));
    for (const url of [API_PREFIX, `${API_PREFIX}/*`]) {
      scope.route({ method: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"], url, handler: (request, reply) => proxy.forward(request, reply) });
    }
    done();
  });
}
