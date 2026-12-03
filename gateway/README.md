# Kady Agent Gateway

独立 Fastify 服务。提供进程探针、PostgreSQL 连通性检查、Workbench OIDC 登录、实例登记，以及按登录用户转发到私有 Agent 的 HTTP/SSE 代理。

## 本地启动

需要 Node ≥ 22.19 和可访问的 PostgreSQL。在本目录运行：

```sh
npm ci
Copy-Item gateway.config.example.json gateway.config.json
npm run dev
```

启动前在 `gateway.config.json` 填入 `databaseUrl`，并按需修改 `host` 和 `port`。该文件已在 Git 中忽略，不要提交真实连接串。本地和容器默认都监听 0.0.0.0:8080；可用 `GATEWAY_CONFIG_FILE` 指定其他配置文件路径。生产容器默认读取 `/app/config/gateway.config.json` 和 `/app/runtime/gateway.secrets.json`；后者只包含 `agentToken`。数据库密码和可选 OIDC 客户端密钥分别由 `KADY_DATABASE_PASSWORD`、`KADY_OIDC_CLIENT_SECRET` 注入，优先于配置文件。GET /livez 测进程，GET /readyz 执行 SELECT 1，连接或查询失败返回 503。

检查命令为 npm run typecheck 和 npm test。容器构建上下文为本目录，使用 docker build -t kady-gateway . 构建。

## 数据库迁移

`databaseSchema` 默认为 `kady_gateway`，只接受小写 PostgreSQL 标识符。首次启动和 `npm run db:migrate` 都会执行尚未应用的 SQL 迁移；迁移在事务和数据库咨询锁内完成，版本及 SHA-256 校验值记录于 `schema_migrations`。重复启动不会重复应用，修改已应用的 SQL 会被拒绝。不要在部署后直接改写历史迁移文件。

`001_gateway.sql` 是全新数据库的完整建表定义。已应用过旧 `001`–`005` 的现有环境使用 `002_legacy_consolidation.sql` 保留数据、移除旧外键和触发器，并记录已检查的旧迁移基线；不要改写或跳过这项基线迁移。

`users`、`oidc_identities`、`login_sessions`、`agent_instances`、`agent_assignments` 分别保存内部用户、OIDC 身份、哈希会话、Agent 部署引用和用户归属。五张业务表均使用 `deleted_at` 标记软删除；`NULL` 表示有效，时间戳表示已删除，查询有效数据必须带 `deleted_at IS NULL`。OIDC 身份和归属仅对有效数据施加唯一约束，软删历史保留且不阻止重新登记。业务表不使用外键或删除触发器；关联完整性和禁止物理删除由 Gateway 事务、应用校验及运维规范负责。浏览器原始会话 ID 不写入数据库。

`npm test` 只运行不需要数据库的单元测试。`npm run test:integration` 使用配置文件连接 PostgreSQL，在随机 `gateway_test_*` schema 中验证迁移与约束，结束后删除该 schema；不要对包含重要数据且无法创建隔离 schema 的连接执行集成测试。

2026-11-30 本地验收：使用独立进程连接外部 PostgreSQL，`GET /livez` 和 `GET /readyz` 均返回 200。此项本地验证不代替真实数据库断连及容器镜像验收。

## OIDC 登录与身份映射

`oidc` 配置 `issuer`、`clientId` 和至少含 `openid` 的 `scopes`；`publicOrigin` 是生成回调地址的唯一来源。confidential client 还配置 `clientSecret`；使用无 Secret 的公共客户端时省略该字段，以 PKCE 调用 Token Endpoint。生产环境必须配置 issuer 与公网 Origin，且两者默认必须使用 HTTPS。仅本地模拟 IdP 可增加 `oidc.allowInsecure: true` 并使用 HTTP，生产配置会拒绝。

`GET /auth/login?returnTo=/...` 通过 Discovery 发起授权码 + PKCE 流程；回调固定为 `<publicOrigin>/auth/callback`。state 的 SHA-256、nonce、PKCE verifier 和返回路径保存在 `oidc_transactions`，10 分钟有效，回调开始时即一次性消费。OIDC 库验证签名、issuer、audience、nonce 和授权码；UserInfo 的 subject 必须与 ID Token 一致。返回路径仅允许应用内绝对路径。

`GET /auth/callback` 成功后创建 8 小时登录会话，设置随机 `kady_session` Cookie，并跳回 `returnTo`。同一 `(issuer, subject)` 重复登录复用用户，不同 subject 创建不同用户；软删历史身份不会被自动绑定到新用户。Cookie 为 HttpOnly、SameSite=Lax、Path=/，HTTPS 部署启用 Secure。`GET /auth/me` 返回当前用户或 401；`POST /auth/logout` 要求 `X-Kady-CSRF: 1` 和与配置一致的 Origin，撤销会话并清除 Cookie。配置 `oidc.productCode: "DeepexiScience"` 和 `oidc.environment: "test"` 后，响应还包含 Workbench `/logout-bridge` URL。浏览器顶层跳转该地址，Workbench 完成退出后携带一次性 state 回到 `<publicOrigin>/auth/logout-complete`；Gateway 校验退出事务和 HttpOnly Cookie，再进入已退出页。退出桥失败或回跳无效时只显示 Kady 已退出，不伪报 Workbench 退出成功。Workbench 须逐字登记 `http://localhost:3000/auth/logout-complete`；是否同时清除 OIDC session 仍需真实 Workbench 联调确认。

本地统一入口为 `http://localhost:3000`。未登录或会话失效时，前端整页自动跳转 `/auth/login`，无需点击登录按钮；成功后回到原页面。Workbench 必须逐字登记 `http://localhost:3000/auth/callback`；不要从 `127.0.0.1:8080` 发起登录，否则 Cookie 主机不一致。托管模式的前端构建使用 `NEXT_PUBLIC_ADK_API_URL=/api/kady`，`web/server.mjs` 在 `KADY_WEB_USE_GATEWAY=1` 时将 `/auth/*` 和 `/api/kady/*` 都交给 Gateway；普通单机启动保持 `/api/kady/*` 直连 Kady。

Workbench 退出服务未提供外部回跳时，`/auth/logout-complete` 会将浏览器带到 Kady 的退出未完成状态。前端随后通过 `GET /auth/login-url` 创建新的授权码 + PKCE 事务，再访问 Workbench `/logout-bridge?return_to=/auth/oidc-login?target=<授权地址>`。该入口是 Workbench 官方 OIDC 登录，会在当前标签页完成回调；不要使用 `targetProduct` 产品入口代替，它可能新开标签页且不会建立 Kady 的 OIDC 会话。

集成测试使用本地 RSA 签名模拟 IdP 和随机 PostgreSQL schema，覆盖完整 Discovery、授权跳转、Token、UserInfo 与身份映射；不访问真实企业 IdP。真实 IdP 上线前仍须登记回调并做一次浏览器联调。

## Agent 实例登记与解析（B4）

先让用户至少完成一次 Workbench 登录，再通过 `/auth/me` 获取内部 `userId`。登记由运维在本机执行独立命令，不开放公网管理 API。相同输入重复执行是幂等的；修改已登记部署、一个用户绑定另一个 Agent、一个 Agent 绑定另一用户都会被拒绝。更换部署需先执行明确的退役和重新登记流程，不能静默覆盖。

本地 Agent 仅允许 loopback HTTP：

```sh
node src/register-agent.ts agent-local <user-id> http://127.0.0.1:8000
```

Kubernetes Agent 使用 Service DNS 和 HTTPS：

```sh
node src/register-agent.ts agent-a <user-id> --namespace agents --service agent-a --port 8000
```

默认部署引用为 `cluster: "in-cluster"`，端点为 `https://<service>.<namespace>.svc:<port>`。`GET /auth/agent` 要求有效登录会话，解析当前用户的归属后请求私有 Agent 的 `/health`；成功仅返回 `{ agentId, ready: true }`，不向浏览器泄露内部端点。未登记返回 404 `agent_not_registered`，健康检查失败返回 503 `agent_not_ready`。

## 动态代理与本地托管验收（C2）

生产配置 `agentToken.issuer`、`agentToken.signingKey` 和 `agentToken.publicKeys`。Gateway 只持有 ES256 P-256 私钥，启动及首次签发时校验它与公开 JWKS 中同 `kid` 的公钥实际匹配；不能把私钥配置给 Agent。每次转发从已验证的登录会话和受控注册表取得用户与 Agent，签发一分钟 JWT，再使用 `X-Kady-Gateway-Token` 发给私有实例。`agentCaFile` 可指定内部 CA，默认保持 TLS 证书与主机名校验。

代理保留查询、multipart 请求体、二进制下载与 SSE，剥离浏览器 Cookie、旧 API Token、外部身份头与转发头，不转发 Agent 的 Set-Cookie。写操作必须带与 `publicOrigin` 匹配的 Origin 和 `X-Kady-CSRF: 1`；Gateway 不自动重发启动 Run 的 POST。普通前端 `apiFetch` 已自动带同源 CSRF 标记。

本地开发复用同一份 `gateway/gateway.config.json`，在 `gateway/` 运行 `npm run dev:managed`。每次 OIDC 登录确认身份后，本地管理器会为该内部用户检查或创建一对一 Agent 归属，分配稳定的回环端口并启动进程；已有会话首次访问业务 API 时也会自动补齐。首次分配使用 `tmp/gateway-agents/<userId>/` 下独立的 `projects/`、`pi-agent/` 和 `.env`，不会共用其他用户的项目、模型设置或凭证。启动时按注册表恢复所有本地 Agent。生产环境没有此自动创建入口，仍由受控部署与登记流程负责。

旧单用户配置中的 `localUserId` 只用于识别此前的 `agent-local`，使该用户继续使用原仓库 `projects/` 和 Pi 用户目录，不会迁移或复制到其他用户。新用户不再需要配置 `localUserId`。自动创建仅在 `KADY_LOCAL_AGENT_MANAGER=1` 的本地启动器启用，Agent 仅监听回环地址。

验收时打开 `http://localhost:3000`，应自动进入 Workbench 登录，再返回项目空间。直接访问用户的 Agent 业务端口应返回 401 `gateway_token_required`；`/health` 保持 200。2026-12-01 已验证两个真实 Workbench 用户：赵扬名恢复原 `agent-local:8000` 及原项目，foil 的现有会话自动创建 `agent-1366d7f372ff:8001`，项目列表返回独立默认项目。此前的 multipart 二进制上传下载也已验证并清理测试文件。实际模型聊天仍需要用户可用模型凭证。

`server/test/gateway-integration.test.ts` 已验收双 Agent 错路由拒绝和三步密钥轮换；`gateway/test/proxy.test.ts` 验证断线后使用原 `runId` 与游标接回，启动 Run 的 POST 仅执行一次。真实模型 SSE、公网断线、集群证书轮换与 Pod 重建仍属于上线验收，不由本地模拟测试替代。Kubernetes Provider 会在到期前 30 天续签叶证书，更新 Secret 并重建单副本 Agent Pod 加载新证书；测试覆盖临近到期和缺失策略的重试，真实集群中断仍需上线验收。

## 托管接口契约

| 项目 | 首期约定 | 配置责任 |
|---|---|---|
| 公网域名与路径 | 试点以 https://agent.example.com 为示例。页面到共享 Next.js，/auth/* 与 /api/kady/* 到 Gateway；探针仅供集群访问。 | 平台运维配置 DNS、入口证书与路由 |
| 企业登录 | 同源回调 /auth/callback；用配置的企业 issuer 和该 issuer 下的 subject 映射内部用户。 | IdP 管理员登记回调与客户端；平台运维注入凭证 |
| 登录与实例映射 | Gateway 独占服务数据库账号。登录 Cookie 限定主站；托管 Web 构建时设置 NEXT_PUBLIC_ADK_API_URL=/api/kady。 | 平台运维提供 PostgreSQL、测试账号和备份；前端维护托管构建 |
| 内部身份 | Gateway 使用专属私钥签发短期令牌，issuer 约定 agent-gateway。每个托管 Agent 单独配置预期的 owner 与 agent ID 及受信公钥。 | 平台运维签发、分发及轮换密钥；私钥仅交给 Gateway |
| 内部 TLS | 私有 Agent Service 使用与其 DNS 匹配的证书；Gateway 信任平台分发的 CA。 | 集群运维负责内部证书、CA 与续期 |
| 归属示例 | A 和 B 各自访问 /api/kady/projects。登录会话分别定位到 agent-a、agent-b，对应的 Agent 校验自身实例与用户后处理 /projects。 | 运维登记绑定，Agent 部署独立注入归属 |

真实域名、IdP 客户端与集群证书在试点部署时填写。开发者本地双服务启动流程独立于 Gateway。

## Agent 托管验签（C1）

在 Agent Server 的环境配置中同时设置 `KADY_AGENT_ID`、`KADY_OWNER_USER_ID` 和 `KADY_GATEWAY_PUBLIC_KEYS`，即启用托管验签。只配置其中一部分会拒绝启动；三者都不设置时保留原单机 Token 鉴权行为。`KADY_GATEWAY_ISSUER` 可选，默认 `agent-gateway`，必须与 Gateway 令牌的 `iss` 完全一致。

- `KADY_AGENT_ID` 使用注册表中的小写 Agent ID，并与令牌的 `aud` 比对。
- `KADY_OWNER_USER_ID` 使用注册表中的内部用户 UUID，并与令牌的 `sub` 比对。
- `KADY_GATEWAY_PUBLIC_KEYS` 是只含公钥的 JWKS JSON 字符串。每个密钥必须是带唯一 `kid` 的 EC P-256 公钥，禁止包含私钥字段 `d`。通过密钥配置挂载，不要把真实密钥写入仓库或镜像。
- Gateway 请求通过 `X-Kady-Gateway-Token` 携带 ES256 JWT。Agent 校验 `iss`、`aud`、`sub`、`iat`、`exp`、`jti` 和签名，最长接受 2 分钟令牌年龄，允许 5 秒时钟偏差。`/health` 只对私有探针开放，其他接口均需验签。

`KADY_AUTH_TOKEN` 仍由 Agent 注入本地子进程，用于研究记忆、Modal 作业和子 Agent 计量回调。托管模式下该令牌不授权普通项目、对话或文件接口：只有真实回环连接、白名单回调路径及正确令牌同时满足时才接受。这个路径不是公网或跨 Agent 的备用鉴权方式。

密钥轮换时先把新公钥追加到所有目标 Agent 的 JWKS 并完成重启或配置加载，再切换 Gateway 的签名 `kid` 和私钥，确认新请求成功后移除旧公钥。Agent 的公钥校验支持多密钥，完整三步轮换已有集成测试；生产集群中的证书及配置发布仍在试点部署时验收。
