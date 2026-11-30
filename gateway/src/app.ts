import Fastify from "fastify";
import cookie from "@fastify/cookie";
import type { OidcService } from "./oidc.ts";
import type { SessionService } from "./sessions.ts";
import { RegistryError, type AgentRegistry } from "./registry.ts";

export function buildGateway(checkDatabase: () => Promise<void>, oidc?: OidcService, sessions?: SessionService, registry?: AgentRegistry) {
  const app = Fastify();
  void app.register(cookie);
  app.get("/livez", async () => ({ status: "alive" }));
  app.get("/readyz", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      await checkDatabase();
      return { status: "ready" };
    } catch {
      return reply.code(503).send({ status: "unavailable" });
    }
  });
  if (oidc) {
    app.get("/auth/login", (request, reply) => oidc.login(request, reply));
    app.get("/auth/login-url", (request, reply) => oidc.loginUrl(request, reply));
    app.get("/auth/callback", (request, reply) => oidc.callback(request, reply));
  }
  if (sessions) {
    app.get("/auth/me", (request, reply) => sessions.me(request, reply));
    app.post("/auth/logout", async (request, reply) => {
      if (!sessions.requireCsrf(request, reply)) return;
      return sessions.logout(request, reply);
    });
    app.get("/auth/logout-complete", (request, reply) => sessions.logoutComplete(request, reply));
    if (registry) {
      app.get("/auth/agent", async (request, reply) => {
        const session = await sessions.current(request);
        if (!session) return reply.code(401).header("X-Kady-Auth", "login").send({ error: "login_required" });
        reply.header("Cache-Control", "no-store");
        try {
          return await registry.readiness(session.userId);
        } catch (error) {
          if (error instanceof RegistryError) return reply.code(error.status).send({ error: error.code });
          throw error;
        }
      });
    }
  }
  return app;
}
