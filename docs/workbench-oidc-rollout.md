# Workbench OIDC 接入实施方案

> 当前版本只实施 P1。P1 的前置条件、模块设计、任务拆分和上线清单已细化为
> `docs/workbench-oidc-p1-implementation.md`；本文保留后续阶段的总体规划。

## 1. 目标与边界

将 Deepexios Workbench 作为 ai-scientist 的统一身份提供方（IdP），使用 **OIDC Authorization Code + PKCE**。Workbench 负责账号、密码、短信和空间身份；ai-scientist 负责授权回调、令牌校验、应用会话、项目授权与模型凭据。

实施顺序固定为：

1. **P1：单组织、单实例、共享工作区**打通登录，不宣称用户数据隔离。
2. **P2：多用户、项目归属与访问控制**，完成服务端数据隔离。
3. **P3：多空间、多租户与个人凭据隔离**，达到正式多用户运行条件。P1 已包含两端完整退出。

每一期独立验收。P1 不可直接以“已支持多用户”发布；P2 未完成前，不得向互不信赖的用户开放同一实例。

### 非目标

- 不在 ai-scientist 内收集或保存 Workbench 密码、短信验证码。
- 不把 OIDC 登录与现有模型供应商 OAuth 混为一谈。
- 不把 Workbench 的 `role_codes` 直接等同于 ai-scientist 项目权限；ai-scientist 必须保留自己的授权判断。
- 第一期不接入“OIDC 兑换控制台 Token”，除非明确需要调用 Workbench 控制台 API。
- 不通过修改浏览器中的 `membership_id`、`tenant_id` 实现空间切换。

## 2. 上线前需要确认的事项

| 事项 | 责任方 | 完成标准 |
|---|---|---|
| 产品与环境 | Workbench 管理员 | 测试、正式环境分别启用 `oidc_authorization_code`；提供 Issuer |
| 客户端 | Workbench 管理员 | 每个环境独立 Client ID；保密客户端提供独立 Client Secret |
| 回调 | Workbench 管理员 + ai-scientist 开发 | 登记精确回调，不添加通配符、不自动规范化路径 |
| 访问准入 | Workbench 管理员 | 测试用户及租户可访问产品；需要 License 时已完成授权 |
| 空间范围 | 产品负责人 | 明确允许个人空间、企业空间，或指定租户白名单 |
| 用户映射 | 产品负责人 | 确认历史项目归谁；不能仅凭用户名自动认领 |
| 凭据策略 | 产品负责人 + 安全 | P1/P2 共享实例模型凭据，或进入 P3 后使用个人凭据 |
| 部署 | 运维 | HTTPS 域名、反向代理、密钥管理、持久卷、备份及回滚可用 |

建议的测试环境配置：

```text
Issuer:        https://workbench-test.deepexios.cn
Client ID:     <test-client-id>
Callback:      https://<ai-scientist-test-host>/api/ai-scientist/auth/oidc/callback
Logout return: https://<ai-scientist-test-host>/api/ai-scientist/auth/oidc/logout-complete
Scope:         openid profile
```

手机号不是登录标识。确有业务需要时才增加 `phone` scope，并只读取 `phone_number`、`phone_number_verified`。

## 3. 目标架构

```text
Browser
   │  HTTPS，同源 Cookie
   ▼
Reverse proxy
   ├── /                → Next.js / web/server.mjs
   └── /api/ai-scientist/* → Fastify 127.0.0.1:8000
                              │
                              ├── OIDC Discovery / Token / UserInfo / JWKS
                              │        → Workbench（仅服务端）
                              ├── 身份与授权
                              │        → AuthPrincipal + AuthSession + ACL
                              └── 项目工作区
                                       → projects/<projectId>/
```

- 公网只暴露 HTTPS 入口；Fastify 保持私网或 loopback 绑定。
- 远程部署使用 `NEXT_PUBLIC_API_URL=/api/ai-scientist`，避免浏览器请求其自身电脑的 `localhost:8000`。
- `web/server.mjs` 继续代理普通 API 与 SSE；反向代理必须关闭 SSE 缓冲、允许长连接。
- 浏览器不保存 OIDC access token、refresh token、Client Secret；仅保存 ai-scientist 的随机会话标识 Cookie。
- 保留 `server/src/request-guard.ts` 的 Host、Origin、跨站嵌入检查，认证不是它的替代品。

### 依赖建议

后端增加 `openid-client`（Discovery、PKCE、ID Token 校验）和 `@fastify/cookie`。优先使用库完成 JWT/JWKS 校验，不自行实现 JWT 验签。

P1 可以使用单进程、原子写入的 JSON 会话存储；P2 改用 SQLite（`better-sqlite3`）和迁移表。若要多副本部署，直接使用 PostgreSQL，并把会话放入 PostgreSQL 或 Redis，不依赖单机内存或本地磁盘。

## 4. 身份、会话与配置契约

### 4.1 用户标识

```ts
interface AuthPrincipal {
  userId: string;          // ai-scientist 内部不可变 ID
  unionId: string;         // UserInfo.sub；不是用户名
  membershipId: string;    // 当前空间身份
  tenantId: string;
  tenantCode?: string;
  spaceType: "personal" | "organization" | string;
  workbenchUserId: string;
  displayName: string;
  roleCodes: string[];
  sessionId: string;
}
```

- `(iss, sub)` 唯一映射自然人；文档当前 `sub == union_id`，仍保留 Issuer 维度。
- `membership_id + tenant_id` 标识当前空间；空间变化不得新建一个无法关联的自然人账号。
- `tenant_name`、`username`、手机号只用于展示或辅助信息，不作为授权主键。
- 进入 P3 后，角色授权和资源查询必须带当前 `membership_id`；不得继续沿用旧空间的权限缓存。

### 4.2 ai-scientist 会话

| 字段 | 用途 |
|---|---|
| `id_hash` | 浏览器随机会话 ID 的 SHA-256；数据库不保存原始 ID |
| `user_id` | 内部用户 ID |
| `membership_id` / `tenant_id` | 会话所属空间 |
| `oidc_refresh_token_encrypted` | 仅服务端使用， envelope 加密 |
| `expires_at` / `idle_expires_at` | 绝对过期与空闲过期 |
| `workbench_session_expires_at` | Workbench 授权仍有效的时间 |
| `created_at` / `last_seen_at` / `revoked_at` | 审计与撤销 |

Cookie：`__Host-ai_scientist_session`；`HttpOnly`、`Secure`、`Path=/`、`SameSite=Lax`。跨站 OIDC 回跳为顶层 GET，兼容该设置。生产环境不通过 URL 传递会话令牌。

P1 使用关闭浏览器即失效的 Cookie，服务端授权会话最长 8 小时；不得越过上游更早的 refresh 过期时间。刷新采用单 flight 和原子保存，失效则撤销本地会话，不并行使用旧 refresh token。后续阶段如需延长会话，必须重新评审上游授权期限。

登录时的短期事务保存 `state`、`nonce`、PKCE verifier、返回路径、Issuer 和创建时间，10 分钟后失效，成功或失败均一次性消费。它使用独立的 `__Host-ai_scientist_oidc_txn` Cookie 或短期 Cookie 中的事务 ID。

### 4.3 环境变量

```dotenv
AI_SCIENTIST_AUTH_MODE=local|workbench
AI_SCIENTIST_PUBLIC_ORIGIN=https://ai-scientist.example.com
AI_SCIENTIST_WORKBENCH_ISSUER=https://workbench.example.com
AI_SCIENTIST_WORKBENCH_CLIENT_ID=...
AI_SCIENTIST_WORKBENCH_CLIENT_SECRET=...
AI_SCIENTIST_WORKBENCH_SCOPES=openid profile
AI_SCIENTIST_AUTH_SESSION_SECRET=...
AI_SCIENTIST_AUTH_TOKEN_ENCRYPTION_KEY=...
AI_SCIENTIST_WORKBENCH_ALLOWED_TENANT_IDS=tenant-a,tenant-b
NEXT_PUBLIC_API_URL=/api/ai-scientist
```

`AI_SCIENTIST_PUBLIC_ORIGIN` 是生成 `redirect_uri` 的唯一来源，不使用请求的 `Host` 或 `X-Forwarded-Host` 动态拼接。`returnTo` 只允许本应用内以单个 `/` 开头的相对路径。

Secret 来自部署密钥管理，不写入 Settings 的通用 `.env`，不进入项目沙箱，不出现在日志。密钥版本化以支持轮换。

## 5. 后端接口与流程

| 接口 | 行为 |
|---|---|
| `GET /auth/oidc/login?returnTo=/...` | 校验返回路径；创建事务；302 到 Discovery 返回的授权端点 |
| `GET /auth/oidc/callback` | 校验事务、code、PKCE、ID Token；读取 UserInfo；建立 ai-scientist 会话 |
| `GET /auth/me` | 返回当前用户、空间、认证模式；未登录返回 401 |
| `POST /auth/logout` | 校验 CSRF；撤销本地会话、清 Cookie；返回 Workbench logout-bridge URL |
| `POST /auth/oidc/switch-account` | 创建全新 OIDC 事务，返回 Workbench `/logout-bridge` 地址 |
| `GET /auth/oidc/logout-complete` | 校验一次性退出事务，进入已退出页 |

通过 `/api/ai-scientist` 前缀代理后，Workbench 登记的回调为 `/api/ai-scientist/auth/oidc/callback`；Fastify 内路径仍为上表。

授权请求：

```text
response_type=code
client_id=<环境 Client ID>
redirect_uri=<AI_SCIENTIST_PUBLIC_ORIGIN>/api/ai-scientist/auth/oidc/callback
scope=openid profile
state=<至少 128 bit 随机值>
nonce=<至少 128 bit 随机值>
code_challenge=<S256 challenge>
code_challenge_method=S256
```

回调必须：

1. 精确匹配 `state`，一次性消费事务；拒绝重复 code。
2. 使用 confidential client 的 `client_secret_post`，同时发送 PKCE `code_verifier`。
3. 验证 ID Token 的签名、Issuer、Audience、有效期和 nonce；端点来自 Discovery，JWKS 有缓存和轮换处理。
4. 使用 OIDC **access token** 调 `UserInfo`，确认 `sub` 与 ID Token 一致。
5. 校验 ai-scientist 的租户/空间准入，创建或更新用户映射，再建立本地会话。
6. 返回前清理 OIDC 事务 Cookie。错误只显示可操作信息，不回显令牌、code 或 Secret。

### 统一认证入口

将 `registerAuth` 改为认证策略协调器，而不是继续叠加独立 401 逻辑：

- `local`：保留本机无认证和 `AI_SCIENTIST_AUTH_TOKEN` 行为。
- `workbench`：浏览器请求必须具有有效 ai-scientist Cookie；`401` 返回 `reason: "login_required"` 和登录入口。
- P1 不引入第三种浏览器认证模式；Workbench 模式不接受本地访问令牌替代登录。
- 公共路由仅 `/health`、OIDC 登录/回调和必要的静态资源；`/docs`、OpenAPI JSON、Settings、Projects、Sessions、Sandbox 等均需认证。
- 内部 Pi 子进程请求走独立 `AI_SCIENTIST_INTERNAL_SERVICE_TOKEN`，带服务端绑定的 `ownerUserId/projectId/sessionId`，不借用用户 Cookie，不继续使用共享管理员令牌。

CSRF：所有改变状态的 Cookie 认证请求校验自定义头 `X-AI-Scientist-CSRF: 1` 和严格 Origin；不支持 `Sec-Fetch-*` 的客户端使用 per-session CSRF token。SSE 的 GET 若会 claim/run，也应采用不可被跨站简单请求伪造的机制，不能只依赖 CORS。

## 6. P1：单实例登录闭环

### 目标

一个受控组织使用一个 ai-scientist 实例，登录后进入**明确标识为共享**的工作区。所有项目、模型 Key、OAuth 和 Modal 凭据仍为实例级资源。

### 改造位置

- `server/src/auth.ts`：认证模式、Cookie 会话解析、登录错误契约。
- 新增 `server/src/auth/oidc.ts`、`server/src/auth/sessions.ts`、`server/src/api/auth.ts`。
- `server/src/index.ts`：在 CORS 后注册 Cookie/OIDC 认证；公共回调先于项目作用域；业务请求继续进入项目作用域。
- `web/server.mjs`：同源转发认证路径与 Cookie，SSE 不缓冲。
- `web/src/lib/projects.ts`：生产 API 地址使用 `/api/ai-scientist`；API fetch 显式 `credentials: "same-origin"`。
- `web/src/components/api-token-gate.tsx`：按 `reason` 区分本地访问令牌与 Workbench 登录，Workbench 模式跳转登录而非要求粘贴令牌。
- 新增登录/登录错误页和共享实例提示；前端不提供伪造用户身份的输入框。

### 工作项

1. 获取 Workbench 测试环境客户端，验证 Discovery、Token、UserInfo、JWKS。
2. 完成授权码 + PKCE + confidential client 回调。
3. 完成持久会话、HttpOnly Cookie、刷新与撤销。
4. 完成反向代理、HTTPS、日志脱敏、CSRF 和 Host/Origin 配置。
5. 增加用户名片、退出按钮和“当前为共享实例，所有登录者可访问相同项目与实例凭据”的提示。
6. 用模拟 OIDC Provider 写后端测试，再使用测试环境 Workbench 做一次端到端验收。
7. 退出同时清理 ai-scientist 会话、Workbench OIDC session 和主平台登录态，再回到 ai-scientist 登录页。

### P1 验收门槛

- 未登录访问任意业务 API 均不能创建会话、执行模型、读文件或修改凭据。
- 首次登录、已登录无感授权、过期刷新、错误回调、退出均符合预期。
- 退出后再次登录不能通过 bootstrap 自动恢复旧 Workbench 账号。
- `state`、`nonce`、PKCE、Issuer/Audience、UserInfo `sub` 任一不匹配均失败。
- 原始 OIDC token、Client Secret、回调 code 不出现在浏览器存储、应用日志、SSE 或项目文件中。
- 关闭公网 Fastify 端口，浏览器仅经 HTTPS 同源入口访问。
- 明示共享边界，且实际只开放给受控的小范围用户。

## 7. P2：用户与项目归属

### 目标

每个 ai-scientist 用户只访问被授权的项目；实例模型凭据暂时仍由管理员统一配置，个人 BYOK 留到 P3。

### 数据模型

`ProjectMeta` 增加不可变 `ownerUserId` 和 `visibility: "private" | "tenant"`。使用 SQLite 关系表作为授权真相，文件中的 owner 字段用于迁移和备份，不作为唯一查询索引。

```text
users(id, issuer, subject, display_name, created_at, disabled_at)
workspaces(id, tenant_id, membership_id, display_name, UNIQUE(tenant_id, membership_id))
project_members(project_id, user_id, workspace_id, role, created_at)
projects(id, owner_user_id, workspace_id, visibility, created_at, archived_at)
auth_sessions(id_hash, user_id, workspace_id, refresh_token_encrypted, expires_at, revoked_at)
oidc_identities(user_id, issuer, subject, last_membership_id, last_tenant_id, updated_at)
```

`role` 首版仅 `owner | editor | viewer`：

| 能力 | owner | editor | viewer |
|---|---:|---:|---:|
| 查看项目、聊天、文件 | 是 | 是 | 是 |
| 新建聊天、运行模型、写文件 | 是 | 是 | 否 |
| 修改项目设置、归档、成员 | 是 | 否 | 否 |
| 删除项目、转移所有权 | 是 | 否 | 否 |

后端统一提供：

```ts
requireProjectAccess(principal, projectId, capability)
listAccessibleProjects(principal, filters)
```

在现有项目 scope hook 中，先认证，再对 `X-Project-Id`、`?project` 和 `ai-scientist-project` 的候选值做同一授权判断；任何不匹配返回 `404`，避免泄露项目是否存在。**无权项目绝不回退到 `default`，无权写操作绝不降级。**

路由层 `getProject`、`resolvePaths`、`listProjects`、`getSession` 的额外读取也使用同一授权上下文，防止遗漏 `/projects/:id/location`、导出、合并 notebook、后台任务等路径。

### 项目创建与迁移

- 创建项目时在服务端写入当前用户和当前空间，前端不能指定 owner。
- 历史项目不自动按姓名绑定；由管理员生成待迁移清单，指定 `ownerUserId`，确认后执行。
- 默认共享项目迁移成明确命名的共享项目或某一用户项目；不能继续以未知 owner 暴露给所有登录用户。
- 迁移使用 dry-run、备份、原子元数据更新和审计日志；项目目录名不变，避免破坏会话和文件路径。

### P2 工作项与验收

1. 建立数据库迁移、用户/工作区/项目 ACL、事务与审计。
2. 把项目 scope、项目 CRUD、聊天、Sandbox、导出、自动化、Modal、全局 notebook 聚合全部接入 ACL。
3. 保留进程单例 `ModelRuntime`，在 UI 明示“模型和计算凭据由实例管理员统一管理”。
4. 禁止普通用户修改实例级 `.env`、Pi OAuth、全局 MCP、全局 Skills 和内部回调设置；这些归入实例管理员权限。
5. 增加跨用户集成测试：A 使用 B 的项目 ID、会话 ID、文件名、任务 ID 均无法读取或修改。

P2 通过条件：**两个浏览器账号做全路由交叉访问矩阵全部通过**；包括 GET、写操作、SSE 重连、历史恢复、原始文件、下载、导出、删除、定时任务和后台任务。并完成备份恢复与历史项目迁移演练。

## 8. P3：多租户、个人凭据与退出换账号

### 8.1 空间切换

Workbench 返回的 `sub` 不变时，识别为同一自然人；`membership_id`、`tenant_id` 变化时，撤销或失效旧空间会话，重新建立会话并清除前端权限、项目、菜单、数据和运行状态缓存。

本地空间切换：

1. 使用具有权限的服务端流程调用 Workbench 空间接口，或清理 ai-scientist 会话后重新走 authorize。
2. 获取新空间 `UserInfo`，校验空间准入。
3. 创建新 ai-scientist 会话，轮换 Cookie。
4. 旧会话标记 `revoked_at`，正在运行的任务按策略停止，或明确绑定原空间并由服务端继续审计；不允许用新会话访问旧空间任务。

### 8.2 个人模型与计算凭据

当前 `ModelRuntime`、Pi `auth.json`、应用设置、`.env` 和子进程环境是进程共享的。不能简单在每个请求中改写 `process.env`，否则会串号。

推荐路径：**实例共享凭据模式保持现有运行时；个人 BYOK 模式采用按用户隔离的 Agent 工作进程。**

- 每个用户独立的 Pi agent 目录、模型凭据库、应用设置、MCP/OAuth 状态和受控环境变量。
- 进程 broker 按 `userId + credentialVersion` 创建、锁定、回收工作进程；同用户请求进入同一隔离上下文。
- 子进程显式获得用户/项目绑定，仅允许回调整理所属项目；内部服务令牌不授予全局 Settings 权限。
- Secret 存数据库加密字段或外部 Secret Manager；仅在进程启动时解密注入，不写入沙箱。
- 普通项目不能读取其他用户的模型 token；取消、退出、禁用用户时停止或回收相应工作进程。
- 第一阶段若不做完整进程隔离，则**禁用个人 OAuth/BYOK**，继续使用实例管理员统一凭据，不能宣称个人凭据安全。

此外，Agent shell 不是 OS 安全沙箱。对互不信任的多租户，需要进一步提供容器/独立 OS 用户、网络出口策略、项目卷挂载和资源配额；单靠项目目录 ACL 不能抵御 Agent 读取同机其他路径。

### 8.3 退出与换账号

- 普通退出：撤销 ai-scientist 会话，清理项目缓存和前端敏感状态；通过 logout-bridge 和必要的 OIDC session 注销同时退出 Workbench。
- 切换账号：创建新的 state/nonce/PKCE 事务，构造同源 `/oauth2/authorize` 作为 `/auth/oidc-login` 的 `target`，跳转 Workbench `/logout-bridge?return_to=...`。
- 不把 ai-scientist 外部 URL 塞入 Workbench `return_to`，不把 ai-scientist 回调直接作为 `target`。
- 回到自己已退出页时，使用已登记的 `post_logout_redirect_uri`；配置多个退出地址时必须显式指定。
- 普通退出与切换账号都不得仅清理 ai-scientist Cookie，否则 Workbench 可能通过 bootstrap 自动恢复旧账号。

### P3 验收门槛

- A/B 两租户的项目、会话、权限、凭据、后台任务和缓存完全隔离。
- 同一自然人切换空间后，旧空间会话及权限不可复用；`sub` 映射保持不变。
- 个人凭据不被其他用户、其他项目或普通 Agent 工具读取；子进程归属和计费归属正确。
- 禁用用户、撤销会话、退出换账号、Workbench 授权失效均会按策略停止访问。
- 多副本重启、Token/JWKS/密钥轮换、数据库恢复演练通过。

## 9. 交付拆分与测试

| 批次 | 主要交付 | 依赖 |
|---|---|---|
| 1. 部署底座 | HTTPS、同源代理、公网后端封闭、配置与 Secret 管理 | Workbench 测试环境参数 |
| 2. OIDC 核心 | Discovery、authorize、callback、token、UserInfo、会话 | 批次 1 |
| 3. 登录体验 | 登录入口、过期恢复、退出、错误页、共享实例提示 | 批次 2 |
| 4. 归属与 ACL | 数据库、项目归属、统一授权、历史迁移、审计 | P1 验收 |
| 5. 多空间 | 空间重建会话、缓存失效、租户策略 | P2 验收 |
| 6. 凭据与运行隔离 | 用户运行时/工作进程、子进程内部身份、Secret 隔离 | 凭据策略确认 |
| 7. 正式发布 | 全链路安全测试、备份回滚、监控和运维手册 | 全部验收 |

### 自动化测试

- 单元：URL 白名单、state/nonce/PKCE、Cookie 属性、claim 映射、租户准入、过期计算。
- 后端集成：模拟 Workbench Discovery/JWKS/token/UserInfo；覆盖回调重放、错误签名、refresh 轮换、撤销、CSRF。
- 权限矩阵：对所有项目作用域路由自动生成匿名/viewer/editor/owner/其他用户用例。
- 前端：登录跳转、401 恢复、换账号、用户/空间变更时重置状态。
- E2E：测试环境 Workbench 完整登录、刷新、退出、换账号、空间切换；验证刷新页面和 SSE 重连。
- 回归：默认 `local` 模式的现有启动、访问令牌和模型供应商 OAuth 测试不受影响。

## 10. 运维、审计与回滚

- 审计记录登录成功/失败、会话撤销、空间切换、项目创建/授权/删除、实例凭据修改和内部服务调用；记录内部用户 ID 和会话 ID，不记录 token。
- 监控 OIDC token/UserInfo 失败率、refresh 失败、会话撤销、ACL 拒绝、子进程归属失败和认证耗时。
- 认证存储和 `projects/` 一起备份；回滚 OIDC 版本可恢复 `local` 模式，但不能通过回滚绕过现有多用户 ACL。
- 数据库迁移必须向前兼容一个版本；先迁移、再开启授权，最后切换流量。
- 安全事件可全局撤销所有会话、轮换 ai-scientist 会话/加密密钥和内部服务令牌，并关闭个人凭据访问。

## 11. 开工决策

默认建议：

1. **P1 使用测试环境 Workbench、单实例共享工作区，仅用于受控验收。**
2. **P2 使用 PostgreSQL**（若确认永远单副本可改 SQLite），保留现有项目目录，历史项目人工确认归属。
3. **P3 先保持实例统一模型凭据；个人 BYOK 作为独立隔离项目实施。**
4. 暂不开通控制台 Token 兑换、手机号 scope、跨实例自助注册。

P1 开始编码前只需产品方确认：测试环境域名与 Client、允许的租户范围、共享实例边界，以及采用实例共享模型凭据。历史项目归属清单和个人凭据策略分别属于 P2、P3，不阻塞 P1。
