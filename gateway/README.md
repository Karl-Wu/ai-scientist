# Kady Agent Gateway

独立 Fastify 服务。当前实现提供进程探针和 PostgreSQL 连通性检查，可在开发环境单独启动。业务路由在后续任务中接入。

## 本地启动

需要 Node ≥ 22.19 和可访问的 PostgreSQL。在本目录运行：

```sh
npm ci
Copy-Item gateway.config.example.json gateway.config.json
npm run dev
```

启动前在 `gateway.config.json` 填入真实 `databaseUrl`，并按需修改 `host` 和 `port`。该文件已在 Git 中忽略，不要提交真实连接串。本地和容器默认都监听 0.0.0.0:8080；可用 `GATEWAY_CONFIG_FILE` 指定其他配置文件路径。生产容器默认读取 `/app/config/gateway.config.json`，应通过受控配置挂载提供。GET /livez 测进程，GET /readyz 执行 SELECT 1，连接或查询失败返回 503。当前就绪仅表示服务基础可用，业务上线还需完成登录、鉴权和代理验收。

检查命令为 npm run typecheck 和 npm test。容器构建上下文为本目录，使用 docker build -t kady-gateway . 构建。

## 数据库迁移

`databaseSchema` 默认为 `kady_gateway`，只接受小写 PostgreSQL 标识符。首次启动和 `npm run db:migrate` 都会执行尚未应用的 SQL 迁移；迁移在事务和数据库咨询锁内完成，版本及 SHA-256 校验值记录于 `schema_migrations`。重复启动不会重复应用，修改已应用的 SQL 会被拒绝。不要在部署后直接改写历史迁移文件。

`001_gateway.sql` 是全新数据库的完整建表定义。已应用过旧 `001`–`005` 的现有环境使用 `002_legacy_consolidation.sql` 保留数据、移除旧外键和触发器，并记录已检查的旧迁移基线；不要改写或跳过这项基线迁移。

`users`、`oidc_identities`、`login_sessions`、`agent_instances`、`agent_assignments` 分别保存内部用户、OIDC 身份、哈希会话、Agent 部署引用和用户归属。五张业务表均使用 `deleted_at` 标记软删除；`NULL` 表示有效，时间戳表示已删除，查询有效数据必须带 `deleted_at IS NULL`。OIDC 身份和归属仅对有效数据施加唯一约束，软删历史保留且不阻止重新登记。业务表不使用外键或删除触发器；关联完整性和禁止物理删除由 Gateway 事务、应用校验及运维规范负责。浏览器原始会话 ID 不写入数据库。

`npm test` 只运行不需要数据库的单元测试。`npm run test:integration` 使用配置文件连接 PostgreSQL，在随机 `gateway_test_*` schema 中验证迁移与约束，结束后删除该 schema；不要对包含重要数据且无法创建隔离 schema 的连接执行集成测试。

2026-11-30 本地验收：使用独立进程连接外部 PostgreSQL，`GET /livez` 和 `GET /readyz` 均返回 200。`npm test` 覆盖配置校验，以及模拟数据库断开时就绪返回 503、恢复后返回 200、存活始终保持 200。业务路由尚未接入，`/api/kady/projects` 返回 404 属于当前预期。此项本地验证不代替真实数据库断连及容器镜像验收。

## OIDC 登录与身份映射

`oidc` 配置 `issuer`、`clientId` 和至少含 `openid` 的 `scopes`；`publicOrigin` 是生成回调地址的唯一来源。confidential client 还配置 `clientSecret`；使用无 Secret 的公共客户端时省略该字段，以 PKCE 调用 Token Endpoint。生产环境必须配置 issuer 与公网 Origin，且两者默认必须使用 HTTPS。仅本地模拟 IdP 可增加 `oidc.allowInsecure: true` 并使用 HTTP，生产配置会拒绝。

`GET /auth/login?returnTo=/...` 通过 Discovery 发起授权码 + PKCE 流程；回调固定为 `<publicOrigin>/auth/callback`。state 的 SHA-256、nonce、PKCE verifier 和返回路径保存在 `oidc_transactions`，10 分钟有效，回调开始时即一次性消费。OIDC 库验证签名、issuer、audience、nonce 和授权码；UserInfo 的 subject 必须与 ID Token 一致。返回路径仅允许应用内绝对路径。

`GET /auth/callback` 成功后创建 8 小时登录会话，设置随机 `kady_session` Cookie，并跳回 `returnTo`。同一 `(issuer, subject)` 重复登录复用用户，不同 subject 创建不同用户；软删历史身份不会被自动绑定到新用户。Cookie 为 HttpOnly、SameSite=Lax、Path=/，HTTPS 部署启用 Secure。`GET /auth/me` 返回当前用户或 401；`POST /auth/logout` 要求 `X-Kady-CSRF: 1` 和与配置一致的 Origin，撤销会话并清除 Cookie。配置 `oidc.productCode: "DeepexiScience"` 和 `oidc.environment: "test"` 后，响应还包含 Workbench `/logout-bridge` URL。浏览器顶层跳转该地址，Workbench 完成退出后携带一次性 state 回到 `<publicOrigin>/auth/logout-complete`；Gateway 校验退出事务和 HttpOnly Cookie，再进入已退出页。退出桥失败或回跳无效时只显示 Kady 已退出，不伪报 Workbench 退出成功。Workbench 须逐字登记 `http://localhost:3000/auth/logout-complete`；是否同时清除 OIDC session 仍需真实 Workbench 联调确认。

本地统一入口为 `http://localhost:3000`。未登录或会话失效时，前端整页自动跳转 `/auth/login`，无需点击登录按钮；成功后回到原页面。Workbench 必须逐字登记 `http://localhost:3000/auth/callback`；不要从 `127.0.0.1:8080` 发起登录，否则 Cookie 主机不一致。`web/server.mjs` 将 `/auth/*` 代理到 Gateway，将 `/api/kady/*` 代理到 Kady；前端构建使用 `NEXT_PUBLIC_ADK_API_URL=/api/kady`。尚未实现 Gateway 到每用户 Agent 的动态转发，当前业务代理仍指向固定 Kady 后端。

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

默认部署引用为 `cluster: "in-cluster"`，端点为 `https://<service>.<namespace>.svc:<port>`。`GET /auth/agent` 要求有效登录会话，解析当前用户的归属后请求私有 Agent 的 `/health`；成功仅返回 `{ agentId, ready: true }`，不向浏览器泄露内部端点。未登记返回 404 `agent_not_registered`，健康检查失败返回 503 `agent_not_ready`。本地开发保留现有 Web 到固定 Kady 后端的代理，B4 不代表 C2 动态转发或多用户隔离已完成。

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
