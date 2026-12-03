# Agent Gateway 当前实现技术方案

## 1. 文档范围

本文依据当前 `gateway` 分支的实际实现，说明共享 Web、Agent Gateway、每用户 Agent Server 和 PostgreSQL 的协作方式。它不是未来功能承诺，也不把“单元测试通过”视为“生产验收通过”。

当前目标是单 Kubernetes 集群的多用户试点：所有用户使用同一个 Web 页面和 Gateway；首次成功登录后，每位用户获得一个私有、常驻的 Agent Server 和独立持久卷。原单机 local 模式保留。

相关操作文档：

- [当前 K8s 部署手册](kubernetes-deployment.md)：从零部署、配置、升级和回退。
- [117 实施记录](deployment-centos7-docker.md)：实际执行、故障和已完成的验证。
- [Gateway 接口与配置](../gateway/README.md)：认证、代理和本地托管模式。

## 2. 总体拓扑

```text
浏览器
  │ http://10.201.0.117:31300
  ▼
K8s NodePort Service：kady-web:31300
  ▼
共享 Web Deployment（Next.js）
  ├─ 页面请求：Next.js 处理
  └─ /auth/*、/api/kady/*：转发到 kady-gateway:8080
                                      │
                                      ├─ OIDC、登录会话、CSRF、实例注册表
                                      │
                                      ├─ PostgreSQL（当前在独立 Docker 容器）
                                      │
                                      └─ 内部 HTTPS + 短期签名 JWT
                                             ▼
                       每用户 ClusterIP Service / StatefulSet / PVC
```

| 组件 | 当前实现 | 职责 | 状态 |
|---|---|---|---|
| Web | `web/`，Node 22 容器 | 提供界面；同源转发认证和 API | 共享单副本，无持久化 |
| Gateway | `gateway/`，Fastify + TypeScript | OIDC、会话、授权、按需 Agent 创建、HTTP/SSE 代理 | 共享单副本，状态在 PostgreSQL |
| Agent Provider | `gateway/src/kubernetes-agents.ts` | 按用户创建或复用 Kubernetes 资源，等待 HTTPS 就绪后登记 | Gateway 进程内的最小 Provider，非独立 worker |
| Agent Server | `server/`，HTTPS + 签名验签 | 项目、对话、工具执行、文件、模型凭证和个人配置 | 每用户一个 StatefulSet/Pod |
| PostgreSQL | 当前为外部 Docker 容器 | 身份、登录会话、OIDC 事务、Agent 注册和归属 | 独立于 K8s 生命周期 |

Service 负责稳定 DNS 和流量转发，**不提供传输加密**。Gateway 到 Agent 始终使用 HTTPS；当前没有为了使用 Service 而改成明文 HTTP。

## 3. 一次登录与请求

### 3.1 首次登录和 Agent 创建

1. 浏览器从 `http://10.201.0.117:31300` 打开共享 Web；未登录时自动进入 `/auth/login`。
2. Gateway 通过 Workbench OIDC 发起授权码 + PKCE，保存一次性 `state`、`nonce`、PKCE verifier 和应用内返回路径。
3. Workbench 回调到 `/auth/callback`；Gateway 校验授权码、state、nonce 和身份，使用 `(issuer, subject)` 映射稳定的内部用户 UUID。
4. 身份确认后，Kubernetes Provider 先检查用户是否已有 Agent 注册。已注册则直接检查 HTTPS `/health`；未注册则使用 `agent-<用户UUID前12位>` 作为稳定 Agent ID。
5. Provider 为用户创建或复用叶子证书 Secret、公钥 Secret、20Gi PVC、ClusterIP Service、StatefulSet 和 NetworkPolicy。
6. 只有 `https://<agent-id>.kady-agents.svc:8000/health` 返回 200 且 `status=ok`，才登记 Agent 实例和用户归属。
7. Gateway 创建 8 小时登录会话，返回主站 Cookie，并跳回项目空间。

因此，未登录用户不会预建 Agent。失败创建留下的资源会在用户下次登录或已有会话访问 API 时复用并补齐，不按登录次数创建多个 Agent。

### 3.2 业务请求

```text
GET /api/kady/projects
  → Web 同源转发
  → Gateway 校验登录 Cookie
  → 从注册表取当前用户的 Agent
  → 移除 Cookie、旧身份头和代理头
  → 签发一分钟 ES256 JWT
  → 内部 CA 校验 Agent HTTPS 证书
  → GET /projects + X-Kady-Gateway-Token
  → Agent 校验 iss、aud、sub、签名和时效
```

Gateway 不接受浏览器提供的目标 Agent、用户身份头或注册表之外的端点。Agent 还要求：

- `aud` 等于自身 `KADY_AGENT_ID`。
- `sub` 等于自身 `KADY_OWNER_USER_ID`。
- 签名来自配置的公钥 JWKS，签发者、时效和 `jti` 符合约定。

即使数据库路由误把 A 指向 B，B 也会因用户或实例不匹配拒绝请求。`/health` 仅用于私有探针，其他业务接口均需要 Gateway 令牌。

## 4. 状态与持久化

### 4.1 Gateway 状态

`users`、`oidc_identities`、`login_sessions`、`agent_instances` 和 `agent_assignments` 分别管理用户、外部身份、登录会话、Agent 部署引用和一对一归属。有效归属具有双向唯一约束。

`oidc_transactions` 和 `logout_transactions` 保存一次性登录/退出事务，不保存模型令牌。业务表使用软删除标记；应用层维护关联，不依赖外键或删除触发器。浏览器 Cookie 的原值不写入数据库，只保存 SHA-256 哈希。

Gateway 重启不清除数据库中的有效会话。`/livez` 检查进程，`/readyz` 实际执行数据库查询；数据库不可用时存活仍可成功，但就绪返回 503。

### 4.2 Agent 用户状态

| 配置 | Pod 内路径 | 保存内容 |
|---|---|---|
| `KADY_PROJECTS_ROOT` | `/data/projects` | 项目、对话、产物、执行和成本记录 |
| `KADY_PI_AGENT_DIR` | `/data/pi-agent` | Pi 供应商授权、个人默认配置和用户级技能 |
| `KADY_ENV_FILE` | `/data/config/.env` | Settings 保存的模型密钥和服务配置 |
| `KADY_SKILLS_CACHE_DIR` | `/data/skills-cache` | 技能下载暂存缓存 |
| 临时目录 | `/tmp/kady` | 进程临时文件，Pod 重建时不保留 |

`/data` 来自该用户唯一的 PVC。重建 Pod 应能恢复已落盘的项目和用户配置；正在执行且仅在内存中的 Run 可能中断，不承诺自动继续。

## 5. 安全边界

- 主站 Cookie 为 HttpOnly、SameSite=Lax、Path=/；HTTPS 生产部署启用 Secure。写请求必须同源并携带 `X-Kady-CSRF: 1`。
- Gateway 不向 Agent 转发浏览器 Cookie、外部身份头或旧 API Token；也不把 Agent 的 Set-Cookie 返回浏览器。
- Gateway 独占 ES256 私钥；Agent 只获得公钥 JWKS。
- 内部 CA 私钥仅 Provider 持有；每个 Agent 获得自己的叶子证书，SAN 为私有 Service DNS。叶子证书当前有效期 90 天，证书轮换和到期告警尚待补齐。
- Agent 监听 `0.0.0.0:8000`，但仅使用 ClusterIP，没有宿主机端口、NodePort 或公网路由。
- Agent 不自动挂载 Kubernetes ServiceAccount Token，容器非 root、只读根文件系统、禁止提权并移除 capabilities。
- 用户生成的 HTML/SVG 使用禁用脚本的沙箱响应策略，不能借主站会话调用科研 API。

**当前限制：** 117 集群的 Flannel VXLAN 不执行 NetworkPolicy。部署了策略对象不等于网络隔离生效。当前 HTTP NodePort 也仅是受控内网试点，不能作为生产安全验收。

## 6. 实例生命周期与升级

Agent StatefulSet 为一个副本，使用 `OnDelete`。StatefulSet 不支持 Deployment 的 `Recreate`；选择 `OnDelete` 后，更新镜像不会自动替换 Pod，而是等待运维删除旧 Pod，再创建一个新 Pod。

当前升级需要：

1. 构建、实际启动验证并推送新 Agent 镜像，固定不可变 digest。
2. 确认没有必须保留的运行中 Run 或后台任务；当前尚未实现完整排空协议。
3. 更新目标 StatefulSet 的镜像，删除其旧 Pod。
4. 等待 HTTPS 探针就绪，通过 Gateway 验证项目、旧对话和用户配置。

修改 Gateway 的 `kubernetes.image` 只影响未来新建的 Agent；已有 Agent 必须更新自己的 StatefulSet。删除 Pod 不会删除 PVC；删除计算实例与清除用户数据必须保持不同语义。

## 7. local 模式兼容

Windows 本机继续使用 `start.cmd`，macOS/Linux 使用 `./start.sh`。普通 local 模式仍由 Web 直连本机 Agent，无需 Gateway 或 PostgreSQL。

仅当同时配置 Agent ID、用户 ID 和 Gateway 公钥时，Agent 才启用托管验签；仅当 Web 设置 `KADY_WEB_USE_GATEWAY=1` 时才把认证和 API 转发到 Gateway。

`npm run dev:managed` 是另一套用于开发的本地每用户 Agent 管理器，会使用回环端口和 `tmp/gateway-agents/<userId>/`。它不是 K8s Provider，不应把本地端口方案搬到生产。

## 8. 当前验证与未完成事项

已验证共享 Web/Gateway 在 K8s 运行、数据库连通、OIDC 地址、受限 RBAC、两个用户的 Agent 就绪、内部 HTTPS 和第二个用户的项目列表 200。故障详情见 117 实施记录。

尚未完成的生产验收：

- 两用户同名项目隔离、错误路由的真实集群验证。
- 文件上传下载、真实模型 SSE、浏览器断线接回原 Run。
- Pod 重建后的旧对话、OAuth、默认模型、技能和密钥更新/清除。
- Gateway 重启后浏览器登录状态、真实退出和会话过期。
- 网络策略实际执行、HTTPS 公网入口、备份恢复和升级回退演练。
- 自动证书轮换、完整排空、独立 worker、配额和按需启停。

