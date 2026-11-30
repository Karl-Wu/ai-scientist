import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import pg from "pg";
import test from "node:test";
import { buildGateway } from "../src/app.ts";
import { readConfig } from "../src/config.ts";
import { runMigrations } from "../src/migrations.ts";
import { OidcService } from "../src/oidc.ts";
import { SessionService } from "../src/sessions.ts";

const keyPair = await generateKeyPair("RS256", { extractable: true });
const publicJwk = await exportJWK(keyPair.publicKey);
publicJwk.kid = "test-key";
publicJwk.alg = "RS256";
publicJwk.use = "sig";
const issuedCodes = new Map<string, { state: string; nonce: string; challenge: string; subject: string }>();
let subject = "user-a";
let userInfoSubject = subject;
let issuer = "";
let rejectToken = false;

async function idp(request: IncomingMessage, response: ServerResponse) {
  const url = new URL(request.url ?? "/", issuer);
  response.setHeader("Content-Type", "application/json");
  if (url.pathname === "/.well-known/openid-configuration") {
    response.end(JSON.stringify({
      issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
      userinfo_endpoint: `${issuer}/userinfo`, jwks_uri: `${issuer}/jwks`,
    }));
  } else if (url.pathname === "/jwks") {
    response.end(JSON.stringify({ keys: [publicJwk] }));
  } else if (url.pathname === "/authorize") {
    const authorization = { state: url.searchParams.get("state") ?? "", nonce: url.searchParams.get("nonce") ?? "", challenge: url.searchParams.get("code_challenge") ?? "", subject };
    const code = randomBytes(12).toString("base64url");
    issuedCodes.set(code, authorization);
    response.writeHead(302, { Location: `${url.searchParams.get("redirect_uri")}?code=${code}&state=${encodeURIComponent(url.searchParams.get("state") ?? "")}` });
    response.end();
  } else if (url.pathname === "/token" && request.method === "POST") {
    let body = "";
    for await (const chunk of request) body += chunk;
    const parameters = new URLSearchParams(body);
    const code = parameters.get("code") ?? "";
    const authorization = issuedCodes.get(code);
    const challenge = createHash("sha256").update(parameters.get("code_verifier") ?? "").digest("base64url");
    const auth = request.headers.authorization;
    const clientAuthenticated = parameters.get("client_id") === "test-client" && parameters.get("client_secret") === "test-secret";
    if (rejectToken || !authorization || (!clientAuthenticated && auth !== `Basic ${Buffer.from("test-client:test-secret").toString("base64")}`) || challenge !== authorization.challenge) {
      response.writeHead(400).end(JSON.stringify({ error: "invalid_grant" }));
      return;
    }
    issuedCodes.delete(code);
    const idToken = await new SignJWT({ nonce: authorization.nonce }).setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(issuer).setSubject(authorization.subject).setAudience("test-client").setIssuedAt().setExpirationTime("5m").sign(keyPair.privateKey);
    response.end(JSON.stringify({ access_token: "test-access-token", token_type: "Bearer", id_token: idToken }));
  } else if (url.pathname === "/userinfo") {
    if (request.headers.authorization !== "Bearer test-access-token") response.writeHead(401).end("{}");
    else response.end(JSON.stringify({ sub: userInfoSubject, display_name: "Research User", email: "research@example.com", username: "researcher", tenant_name: "Research Lab" }));
  } else response.writeHead(404).end("{}");
}

test("OIDC code and PKCE flow maps issuer and subject to a stable user", async (t) => {
  const idpServer = createServer(idp);
  await new Promise<void>((resolve) => idpServer.listen(0, "127.0.0.1", resolve));
  const address = idpServer.address();
  if (!address || typeof address === "string") throw new Error("Missing IdP port");
  issuer = `http://127.0.0.1:${address.port}`;
  const config = readConfig(process.env);
  const schema = `gateway_test_${randomBytes(8).toString("hex")}`;
  const pool = new pg.Pool({ connectionString: config.database.url, options: `-c search_path=${JSON.stringify(schema)}`, max: 3 });
  const admin = new pg.Client({ connectionString: config.database.url });
  await admin.connect();
  await runMigrations(pool, schema);
  const sessions = new SessionService(pool, true, "https://agent.example.com", {
    productCode: "DeepexiScience", logoutBridgeUrl: "https://workbench-test.deepexios.cn/logout-bridge", environment: "test",
  });
  const app = buildGateway(async () => {}, new OidcService({
    issuer, clientId: "test-client", clientSecret: "test-secret", scopes: "openid profile", allowInsecure: true,
  }, "https://agent.example.com", pool, sessions), sessions);
  sessions.setLoginTargetProvider(async () => {
    const login = await app.inject("/auth/login-url?returnTo=/");
    return login.json().authorizationUrl;
  });
  t.after(async () => {
    await app.close();
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
    await new Promise<void>((resolve, reject) => idpServer.close((error) => error ? reject(error) : resolve()));
  });

  async function loginAndCallback() {
    const login = await app.inject("/auth/login?returnTo=/projects/demo");
    assert.equal(login.statusCode, 302, login.body);
    const authorizationUrl = new URL(login.headers.location ?? "");
    assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorizationUrl.searchParams.get("scope"), "openid profile");
    const authorizationResponse = await fetch(authorizationUrl, { redirect: "manual" });
    assert.equal(authorizationResponse.status, 302);
    const callbackUrl = new URL(authorizationResponse.headers.get("location") ?? "");
    return app.inject(`${callbackUrl.pathname}${callbackUrl.search}`);
  }

  async function replayCallback() {
    const login = await app.inject("/auth/login");
    const authorizationResponse = await fetch(new URL(login.headers.location ?? ""), { redirect: "manual" });
    const callback = new URL(authorizationResponse.headers.get("location") ?? "");
    const path = `${callback.pathname}${callback.search}`;
    return { first: await app.inject(path), replay: await app.inject(path) };
  }

  const loginUrl = await app.inject("/auth/login-url?returnTo=/");
  assert.equal(loginUrl.statusCode, 200);
  assert.equal(new URL(loginUrl.json().authorizationUrl).pathname, "/authorize");
  assert.equal(new URL(loginUrl.json().authorizationUrl).searchParams.get("code_challenge_method"), "S256");

  const first = await loginAndCallback();
  assert.equal(first.statusCode, 302, first.body);
  assert.equal(first.headers.location, "/projects/demo");
  const cookie = first.cookies.find((entry) => entry.name === "kady_session");
  assert.ok(cookie);
  const cookieHeader = `${cookie.name}=${cookie.value}`;
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.secure, true);
  assert.equal(cookie.sameSite, "Lax");
  const me = await app.inject({ method: "GET", url: "/auth/me", headers: { cookie: cookieHeader } });
  assert.equal(me.statusCode, 200);
  const firstBody = me.json();
  assert.equal(firstBody.authenticated, true);
  assert.equal(firstBody.userId.length, 36);
  assert.equal(firstBody.displayName, "Research User");
  assert.equal(firstBody.email, "research@example.com");
  assert.equal(firstBody.username, "researcher");
  assert.equal(firstBody.organization, "Research Lab");
  const second = await loginAndCallback();
  const secondMe = await app.inject({ method: "GET", url: "/auth/me", cookies: { kady_session: second.cookies.find((entry) => entry.name === "kady_session")?.value ?? "" } });
  assert.equal(secondMe.json().userId, firstBody.userId);
  const replay = await replayCallback();
  assert.equal(replay.first.statusCode, 302);
  assert.equal(replay.replay.statusCode, 400);
  rejectToken = true;
  assert.equal((await loginAndCallback()).statusCode, 401);
  rejectToken = false;
  assert.equal((await app.inject("/auth/callback?code=one-time-code&state=unknown")).statusCode, 400);

  userInfoSubject = "different-user";
  assert.equal((await loginAndCallback()).statusCode, 401);
  userInfoSubject = "user-a";
  subject = "user-b";
  userInfoSubject = "user-b";
  const other = await loginAndCallback();
  assert.equal(other.statusCode, 302, other.body);
  const otherMe = await app.inject({ method: "GET", url: "/auth/me", cookies: { kady_session: other.cookies.find((entry) => entry.name === "kady_session")?.value ?? "" } });
  assert.notEqual(otherMe.json().userId, firstBody.userId);
  const users = await admin.query(`SELECT count(*)::int AS count FROM "${schema}".users`);
  assert.equal(users.rows[0].count, 2);
  const transactions = await admin.query(`SELECT pkce_verifier FROM "${schema}".oidc_transactions LIMIT 1`);
  assert.notEqual(transactions.rows[0].pkce_verifier, createHash("sha256").update(transactions.rows[0].pkce_verifier).digest("hex"));
  assert.equal((await app.inject({ method: "POST", url: "/auth/logout", headers: { cookie: cookieHeader } })).statusCode, 403);
  assert.equal((await app.inject({ method: "POST", url: "/auth/logout", headers: { cookie: cookieHeader, origin: "https://attacker.example", "x-kady-csrf": "1" } })).statusCode, 403);
  const logout = await app.inject({ method: "POST", url: "/auth/logout", headers: { cookie: cookieHeader, origin: "https://agent.example.com", "x-kady-csrf": "1" } });
  assert.equal(logout.statusCode, 200);
  const logoutBridge = new URL(logout.json().workbenchLogoutUrl);
  const target = new URL(logoutBridge.searchParams.get("return_to") ?? "", logoutBridge.origin).searchParams.get("target") ?? "";
  assert.equal(new URL(target).searchParams.get("code_challenge_method"), "S256");
  assert.equal(new URL(target).searchParams.get("redirect_uri"), "https://agent.example.com/auth/callback");
  assert.equal((await app.inject({ method: "GET", url: "/auth/me", headers: { cookie: cookieHeader } })).statusCode, 401);
  assert.equal((await app.inject("/auth/logout-complete")).statusCode, 400);
});

test("Workbench logout bridge returns to a one-time logout completion", async (t) => {
  const config = readConfig(process.env);
  const schema = `gateway_test_${randomBytes(8).toString("hex")}`;
  const pool = new pg.Pool({ connectionString: config.database.url, options: `-c search_path=${JSON.stringify(schema)}`, max: 3 });
  const admin = new pg.Client({ connectionString: config.database.url });
  await admin.connect();
  await runMigrations(pool, schema);
  const sessions = new SessionService(pool, true, "https://agent.example.com", {
    productCode: "DeepexiScience", logoutBridgeUrl: "https://workbench-test.deepexios.cn/logout-bridge", environment: "test",
  });
  sessions.setLoginTargetProvider(async () => "https://workbench-test.deepexios.cn/oauth2/authorize?client_id=DeepexiScience&state=fresh-state");
  const app = buildGateway(async () => {}, undefined, sessions);
  t.after(async () => {
    await app.close();
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.end();
  });
  const first = await app.inject({ method: "POST", url: "/auth/logout", headers: { origin: "https://agent.example.com", "x-kady-csrf": "1" } });
  assert.equal(first.statusCode, 200);
  const bridge = new URL(first.json().workbenchLogoutUrl);
  assert.equal(bridge.origin + bridge.pathname, "https://workbench-test.deepexios.cn/logout-bridge");
  assert.equal(bridge.searchParams.get("productCode"), "DeepexiScience");
  assert.equal(bridge.searchParams.get("env"), "test");
  const reloginTarget = new URL(bridge.searchParams.get("return_to") ?? "", bridge.origin).searchParams.get("target");
  assert.equal(reloginTarget, "https://workbench-test.deepexios.cn/oauth2/authorize?client_id=DeepexiScience&state=fresh-state");
  const callback = new URL(bridge.searchParams.get("post_logout_redirect_uri") ?? "");
  assert.equal(callback.origin + callback.pathname, "https://agent.example.com/auth/logout-complete");
  const state = callback.searchParams.get("state") ?? "";
  assert.ok(state.length >= 40);
  const logoutCookie = first.cookies.find((entry) => entry.name === "kady_logout");
  assert.ok(logoutCookie);
  assert.equal(logoutCookie.httpOnly, true);
  assert.equal(logoutCookie.sameSite, "Lax");
  const retry = await app.inject({ method: "POST", url: "/auth/logout", headers: { origin: "https://agent.example.com", "x-kady-csrf": "1", cookie: `kady_logout=${state}` } });
  assert.equal(retry.json().workbenchLogoutUrl, first.json().workbenchLogoutUrl);
  const completed = await app.inject({ method: "GET", url: callback.pathname + callback.search, headers: { cookie: `kady_logout=${state}` } });
  assert.equal(completed.statusCode, 302);
  assert.equal(completed.headers.location, "https://agent.example.com/?logged_out=1");
  assert.equal((await app.inject({ method: "GET", url: callback.pathname + callback.search, headers: { cookie: `kady_logout=${state}` } })).statusCode, 400);
  const mismatch = await app.inject({ method: "POST", url: "/auth/logout", headers: { origin: "https://agent.example.com", "x-kady-csrf": "1" } });
  const mismatchCallback = new URL(new URL(mismatch.json().workbenchLogoutUrl).searchParams.get("post_logout_redirect_uri") ?? "");
  assert.equal((await app.inject({ method: "GET", url: mismatchCallback.pathname + mismatchCallback.search, headers: { cookie: "kady_logout=wrong" } })).statusCode, 400);
  assert.equal((await app.inject({ method: "GET", url: "/auth/logout-complete?state=unknown" })).headers.location, "https://agent.example.com/?logout_incomplete=1");
});
