# P1 单实例登录：前置条件与实施手册

> 当前版本只实施本文的 P1。用户/项目 ACL、多租户隔离、个人模型凭据均不在本期范围内。
>
> 总体路线见 `docs/workbench-oidc-rollout.md`。本文可直接用于需求评审、任务拆分、开发联调和上线验收。

## 1. 本期定义

### 1.1 要交付什么

在未登录时，ai-scientist 将用户浏览器跳转至 Deepexios Workbench。用户完成 Workbench 登录和授权后，ai-scientist 后端通过 **OIDC Authorization Code + PKCE** 换取令牌，验证用户身份并建立自己的 Cookie 会话。之后，浏览器通过 ai-scientist 会话访问现有应用。

```text
浏览器 → ai-scientist 登录入口 → Workbench 登录页
      ← Workbench 授权回调 ← 用户登录/授权
ai-scientist 后端 → Token + UserInfo → 创建 ai-scientist 会话
浏览器 → 携带 ai-scientist Cookie → 使用现有共享工作区
浏览器退出 → 撤销 ai-scientist 会话 → Workbench logout-bridge
          → 清理 OIDC 会话和主平台登录态 → ai-scientist 登录页
```

### 1.2 “单实例”不代表“单账号”

本期允许多个受控用户分别使用自己的 Workbench 账号登录，但他们进入的是**同一套 ai-scientist 共享工作区**：

- 项目、聊天、上传文件、实验结果、运行任务对所有已登录用户可见、可操作。
- 模型 API Key、Pi OAuth、MCP、Modal 和全局设置均为实例共享。
- 不根据 `sub`、`membership_id`、`tenant_id` 分配项目，也不限制某个用户只能访问某个项目。
- 登录用户身份仅用于认证、显示、审计和可选准入，不是数据隔离边界。

因此本期仅面向同一受控团队。页面必须持续展示：

> 当前为共享实例：登录用户可访问和操作本实例的全部项目、文件及实例级设置。

### 1.3 本期不做

| 不做事项 | 本期处理方式 |
|---|---|
| 项目 owner、角色、成员 ACL | 保持现有项目模型，登录即进入共享实例 |
| 个人模型 Key/OAuth | 使用实例管理员预先配置的模型访问 |
| 用户自助注册、改密码、短信登录 | 全部交给 Workbench 页面 |
| 自己实现登录页账号密码表单 | 使用 Workbench `/auth/oidc-login`，不嵌入 iframe |
| Workbench 控制台 Token 兑换 | 不启用、不调用 |
| 退出后保留 Workbench 主平台登录态 | 不允许；退出必须同时清理 OIDC 会话和主平台登录态 |
| Workbench 空间切换 | 检测到空间变化时使会话失效，要求重新登录 |
| 多副本负载均衡 | 单个后端进程、单个持久化认证数据目录 |
| 用户/租户数据隔离 | 明确标记为后续 P2/P3 工作 |

## 2. 开工前置条件

### 2.1 前置条件总表

| 编号 | 前置条件 | 负责人 | 验收证据 | 缺失影响 |
|---|---|---|---|---|
| W-01 | Workbench 产品及测试环境已创建 | Workbench 管理员 | 产品 Code、环境标识 `test`、启用状态 | 无法注册客户端 |
| W-02 | 认证方式为 `oidc_authorization_code` | Workbench 管理员 | 配置截图或导出值 | 无法进入授权码流程 |
| W-03 | 取得 Issuer 和 Discovery 地址 | Workbench 管理员 | Discovery 可返回 JSON | 无法发现端点 |
| W-04 | 创建 confidential client | Workbench 管理员 | 独立 Client ID、Client Secret | 不能安全保存服务端客户端凭据 |
| W-05 | 登记精确登录回调 | Workbench 管理员 + 开发 | 回调字符串逐字一致 | 授权或换 token 失败 |
| W-05A | 明确测试环境入口的 `env=test` 使用位置 | Workbench 管理员 + 开发 | 一次真实 authorize 请求进入 test 客户端 | 误用默认环境客户端 |
| W-05B | 提供产品 Code 并登记退出回调 | Workbench 管理员 + 开发 | `/logout-bridge` 回跳 logout-complete 成功 | 无法清理 Workbench 主平台登录态 |
| W-05C | 验证 Workbench 两类登录态的退出 | Workbench 管理员 + 开发 | OIDC session 与主平台 token 均清除 | 再次登录可能自动恢复旧账号 |
| W-06 | 测试用户可访问产品 | Workbench 管理员 | 测试账号及租户授权结果 | 出现 `access_denied` |
| W-07 | 明确空间准入策略 | 产品负责人 | 允许 tenant ID 列表，或书面接受所有产品用户 | 无法限制实例使用范围 |
| W-08 | ai-scientist 测试环境域名和受信 HTTPS 证书 | 运维 | 浏览器访问无证书警告 | 无法使用生产 Cookie 策略 |
| W-09 | 网络、DNS、代理和时间同步 | 运维 | 后端能访问 Discovery/Token/UserInfo/JWKS；NTP 正常 | 请求失败或 JWT 时间校验失败 |
| W-09A | 验证 OIDC refresh token 刷新 | Workbench 管理员 + 开发 | `grant_type=refresh_token` 返回新令牌；记录轮换和过期语义 | 60 秒令牌到期后无法保持会话 |
| W-10 | 持久化认证目录与加密密钥 | 运维 | 私有目录、密钥挂载、备份策略 | 重启丢会话或令牌泄露 |
| W-11 | 实例模型访问已配置 | ai-scientist 管理员 | 登录前在受控环境运行一条测试聊天成功 | 登录成功但无法使用产品 |
| W-12 | 至少两个测试身份 | 产品 + 测试 | 一个允许用户；一个拒绝/无产品权限用户 | 不能验证准入和异常路径 |

### 2.2 需要 Workbench 管理员提供的值

测试环境候选 Issuer 为 `https://workbench-test.deepexios.cn`。其余 ai-scientist 专属参数仍需 Workbench 管理员提供：

```text
productCode:            <ai-scientist 的 Workbench 产品 Code>
environment:            test
Issuer:                 https://workbench-test.deepexios.cn
Discovery:              https://workbench-test.deepexios.cn/.well-known/openid-configuration
Client ID:              <ai-scientist-test-client-id>
Client Secret:          <通过安全渠道交付，不通过聊天记录或工单正文>
OIDC callback:          https://<ai-scientist-test-host>/api/ai-scientist/auth/oidc/callback
Post-logout callback:   https://<ai-scientist-test-host>/api/ai-scientist/auth/oidc/logout-complete
Scopes:                 openid profile
Allowed test tenant:    <tenant-id>
```

注意事项：

1. 上述 Discovery 地址是按标准路径得到的**待验证地址**，不是已经成功调用的证据。开工时必须实际读取并保存脱敏后的元数据快照。
2. Discovery 返回的 `issuer` 必须与配置的 Issuer 完全一致；`authorization_endpoint`、`token_endpoint`、`userinfo_endpoint`、`jwks_uri` 以 Discovery 为准，不在代码中写死。
3. Workbench 文档示例的 `localhost:8082` 只是示例。应使用测试环境实际地址。
4. ai-scientist 的 Workbench 环境标识为 `test`。测试部署目录只能证明应用部署环境，**不能证明 OIDC 请求已经携带 `env=test`**。开工联调时确认该参数应添加到产品入口还是 authorize 请求；不得自行拼到 Discovery、Token、UserInfo 或 JWKS URL 上。
5. 登录和退出回调均包含协议、域名、端口（如有）、路径、结尾斜杠等完整字符串。禁止通配符。
6. 不需要 `phone` scope；不需要 Workbench 平台 Bearer Token；不需要开启控制台 Token 兑换。
7. 产品 `license_policy = NOT_REQUIRED` 时无需租户 License 才能进入授权；否则先为测试租户完成 License 授权。菜单权限不等同于产品访问权。
8. Client ID、产品标识和服务密钥均使用 ai-scientist 的独立配置。

### 2.2.1 参数确认清单

| 参数 | P1 配置规则 | 验证要求 |
|---|---|---|
| Issuer | 固定测试环境候选地址 | 验证 Discovery 中的 Issuer 完全一致 |
| Discovery | 按标准路径生成，不自行拼接业务端点 | 实际读取并保存脱敏元数据 |
| Client ID / Secret | 使用 ai-scientist 独立的保密客户端凭据 | Secret 仅存服务端部署 Secret |
| Scopes | 固定最小值 `openid profile` | UserInfo 返回必需身份字段 |
| OIDC callback | 从固定 `AI_SCIENTIST_PUBLIC_ORIGIN` 生成 | 与 Workbench 登记值逐字一致 |
| productCode / `env=test` | 使用管理员提供的 ai-scientist 产品标识 | 验证 test 环境和退出桥 |
| Post-logout callback | 使用 ai-scientist logout-complete | 登记并验证完整退出回跳 |
| Allowed test tenant | 配置明确的租户或用户白名单 | 允许与拒绝账号各验证一次 |
| Token 生命周期 | access token 60 秒，本地授权会话最长 8 小时 | 验证 OIDC 刷新、轮换、过期和撤销 |

未显式配置的值不得猜测。Client、产品、租户和刷新语义必须逐项确认；回调地址只能由固定公网 Origin 生成。

### 2.3 ai-scientist 部署前置条件

- 公网只开放 ai-scientist 前端 HTTPS 入口；Fastify 保持 `127.0.0.1:8000` 或私网地址，防火墙不得直接暴露 8000。
- 浏览器统一访问 `https://<ai-scientist-test-host>`，不使用 IP + 端口作为正式回调域名。
- 使用项目的打包部署路径：`web/server.mjs` 将 `/api/ai-scientist/*` 同源代理到后端；生产构建使用 `NEXT_PUBLIC_API_URL=/api/ai-scientist`。
- 反向代理保留 Cookie、`Set-Cookie` 和 302 `Location`，关闭 SSE 缓冲，不因默认超时而中断长任务。同源代理转发后 Fastify 收到的是内部 Host，代理必须把原始公网 Origin 作为独立、受信任的内部元数据传递；CSRF 校验仍以固定 `AI_SCIENTIST_PUBLIC_ORIGIN` 为准。
- 认证请求与回调响应设置 `Cache-Control: no-store`；代理和浏览器不得缓存 code 回调、会话信息或登录错误。
- ai-scientist 后端到 Workbench 的 HTTPS 请求允许出网；若使用企业代理，验证 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY` 配置和 CA 信任。
- 服务器时间同步，避免 ID Token 的 `iat`、`exp` 校验出现误拒绝。
- 只有一个后端写认证存储。部署重启不删除认证目录，更新程序不覆盖密钥。

### 2.4 开工评审的通过条件

以下问题全部有答案后才进入开发：

- [ ] 测试环境 ai-scientist 完整公网 Origin 已确定。
- [ ] Workbench 测试环境 Client ID/Secret 已取得并存入密钥管理。
- [ ] 登录回调已逐字登记。
- [ ] 产品 Code、`env=test` 和退出回调已确认，真实退出不会自动恢复旧账号。
- [ ] Discovery 已能返回五个必需端点和签名算法信息，且 `issuer` 与预期完全一致。
- [ ] 已验证 OIDC refresh token 的轮换、过期、失效和客户端认证方式。
- [ ] 已用真实浏览器请求确认 test 环境选择方式，未误用默认环境。
- [ ] 测试用户所在租户已通过产品准入。
- [ ] 已决定允许所有产品用户，还是使用 tenant/union ID 白名单。
- [ ] 团队已确认接受“所有登录用户共享全部数据与设置”。
- [ ] 已确定实例模型凭据和持久化存储位置。

## 3. P1 目标架构与请求边界

```text
                       HTTPS / 同源 Cookie
Browser  ───────────────────────────────────────►  ai-scientist HTTPS 入口
                                                        │
                              /api/ai-scientist/*       │       /*
                                                        ▼       ▼
                                                Fastify :8000   Next.js
                                                   │   │
                       OIDC 服务端请求               │   └── 项目、聊天、文件、实例设置
                                                   ▼
                                             Workbench IdP

Pi 子进程 ── loopback + 内部服务令牌 ──► /subagents/meter/*
```

认证后的信任边界：

| 请求类型 | 认证方式 | 能否访问业务 |
|---|---|---|
| 浏览器 ai-scientist 页面 | `__Host-ai_scientist_session` Cookie | 登录后访问共享实例 |
| OIDC 登录/回调 | state、nonce、PKCE、一次性事务 | 仅完成登录，不附带业务权限 |
| Pi 子进程计量回调 | 独立内部服务令牌 + loopback | 仅 `/subagents/meter/*` |
| ai-scientist 启动、定时任务 | 后端进程内部调用 | 不伪造浏览器用户会话 |
| 匿名请求 | 无 | 除明确公共端点外全部拒绝 |

P1 不引入 `hybrid` 认证模式。只保留：

- `local`：现有本机行为，不影响普通开发。
- `workbench`：浏览器只接受 ai-scientist OIDC 会话，不接受粘贴共享 ai-scientist Token 代替登录。

## 4. 登录链路

本章给出从打开页面到退出账号的端到端时序。登录凭证只在 Workbench 页面输入；ai-scientist 后端只处理授权码、OIDC 令牌和自身会话。

### 4.1 登录链路总览

```text
┌──────────┐  1. 打开受保护页面   ┌─────────────────────────────┐
│ 浏览器   │ ───────────────────► │ ai-scientist 前端/认证引导 │
│          │ ◄─────────────────── │                             │
└────┬─────┘  2. 显示登录页       └──────────────┬──────────────┘
     │                                            │
     │ 3. GET /auth/oidc/login                    │ 检查 /auth/mode、/auth/me
     ▼                                            ▼
┌─────────────────────────────────────────────────────────────┐
│ ai-scientist 后端：Discovery + 创建 state/nonce/PKCE 事务   │
└───────────────────────────┬─────────────────────────────────┘
                            │ 4. 302 到 Workbench authorization_endpoint
                            ▼
┌─────────────────────────────────────────────────────────────┐
│ Workbench：用户登录、授权，或使用仍有效的 Workbench SSO     │
└───────────────────────────┬─────────────────────────────────┘
                            │ 5. 302 code + state 到 ai-scientist 回调
                            ▼
┌─────────────────────────────────────────────────────────────┐
│ ai-scientist 后端：一次性事务 → Token → ID Token → UserInfo │
│ 校验签名、Issuer、Audience、nonce、sub、租户/用户准入       │
└───────────────────────────┬─────────────────────────────────┘
                            │ 6. 创建本地会话，Set-Cookie，返回原页面
                            ▼
┌─────────────────────────────────────────────────────────────┐
│ 浏览器业务请求：自动携带 Cookie → 全局认证钩子 → 共享工作区 │
└─────────────────────────────────────────────────────────────┘
```

### 4.2 登录链路时序图

以下时序展开 Workbench 内部的登录跳转。生产实现的端点以 Discovery 为准，图中路径用于说明协议关系；ai-scientist 使用保密客户端，同时发送 Client Secret 和 PKCE verifier。

```mermaid
sequenceDiagram
  autonumber
  participant B as 浏览器
  participant A as ai-scientist 前端
  participant C as ai-scientist 后端
  participant W as Workbench OIDC Provider

  B->>A: 打开 ai-scientist 产品入口
  A->>C: GET /auth/mode + GET /auth/me
  C-->>A: 未登录时返回 401 login_required
  A-->>B: 显示登录页，不挂载业务请求
  B->>C: GET /api/ai-scientist/auth/oidc/login?returnTo=/...
  C->>W: GET /.well-known/openid-configuration（可使用受控缓存）
  W-->>C: 返回授权、Token、UserInfo、JWKS 端点
  C->>C: 创建 state、nonce、S256 PKCE 和一次性登录事务
  C-->>B: 302 /oauth2/authorize
  B->>W: authorize(client_id, redirect_uri, scope, state, nonce, PKCE)
  W->>W: 校验 Client、回调、产品访问权限和登录态

  alt Workbench 未登录或缺少 OIDC session
    W-->>B: 302 /oidc-login
    B->>W: GET /oidc-login
    W-->>B: 302 /auth/oidc-login?target=原始 authorize
    B->>W: 在前端登录页登录，或通过 bootstrap 建立 OIDC session
    B->>W: 回到原始 /oauth2/authorize
    W->>W: 再次校验原始授权请求和产品访问权限
  else Workbench 已有有效登录态
    W->>W: 允许无感继续授权
  end

  W-->>B: 302 redirect_uri?code=...&state=...
  B->>C: GET /api/ai-scientist/auth/oidc/callback?code=...&state=...
  C->>C: 按 state 找到并消费一次性事务
  C->>W: POST /oauth2/token（client_secret_post + code_verifier）
  W-->>C: access_token + id_token + refresh_token
  C->>C: 验证 ID Token 签名、Issuer、Audience、有效期和 nonce
  C->>W: GET /userinfo（Bearer access_token）
  W-->>C: 用户、空间和角色 claims
  C->>C: 校验 sub、tenant/union 准入和空间一致性
  C-->>B: Set-Cookie + 302 到安全 returnTo
  B->>C: 后续业务请求自动携带 ai-scientist Cookie
  C->>C: 根认证钩子校验会话，再进入共享项目作用域
```

关键路径说明：

- `redirect_uri` 固定为 `https://<ai-scientist-test-host>/api/ai-scientist/auth/oidc/callback`，并逐字登记到 Workbench。
- `/oidc-login` 是 Workbench 后端登录入口；`/auth/oidc-login` 是 Workbench 前端登录页。它们都不是 ai-scientist 的路由。
- `target` 只能指向 Workbench 站内原始 `/oauth2/authorize` 请求，不能传 ai-scientist 回调或任意外部 URL。
- bootstrap 使用的是 Workbench 页面自身的登录态和 Workbench Cookie。ai-scientist 不接收、保存或模拟该平台 Bearer Token。
- 即使 Workbench 无感授权成功，ai-scientist 仍需完整执行回调验签、UserInfo 和准入检查，不能将 Workbench 的登录页面跳转视为本地登录成功。
- 已具备 ai-scientist 有效会话时，`/auth/me` 成功，浏览器不进入上述授权链路。

### 4.3 分步请求与响应

| 阶段 | 请求 | 服务端动作 | 成功结果 | 失败结果 |
|---|---|---|---|---|
| 1. 访问页面 | `GET /<受保护页面>` | 前端只读取认证模式，不先挂载业务请求 | 展示应用或登录页 | 认证服务异常时显示可重试错误 |
| 2. 判断会话 | `GET /api/ai-scientist/auth/me` | 校验 Cookie、会话和准入 | 返回当前身份 | 401 `login_required`，进入登录页 |
| 3. 发起登录 | `GET /api/ai-scientist/auth/oidc/login?returnTo=/...` | 校验安全返回路径，读取 Discovery，创建 10 分钟事务 | 302 到 Workbench | 登录页显示稳定错误码 |
| 4. 完成授权 | Workbench `authorization_endpoint` | Workbench 验证 Client、回调、产品准入和用户身份 | 302 携带 `code + state` | `error + state` 回到登录页 |
| 5. 换令牌 | 后端 POST Discovery `token_endpoint` | 校验 state、消费事务，使用 `client_secret_post + PKCE verifier` | 返回 access/ID/refresh token | 不创建会话，事务不可重放 |
| 6. 验证身份 | 后端读取 JWKS、调用 `userinfo_endpoint` | 验证 ID Token、nonce、UserInfo `sub` 和白名单 | 得到受信身份 | 403 或登录失败，无业务 Cookie |
| 7. 建立会话 | 后端写认证存储并响应回调 | 加密保存 refresh token，创建随机会话 ID | `Set-Cookie`，302 到安全 `returnTo` | 存储失败则登录失败，不留半会话 |
| 8. 业务访问 | `GET/POST /api/ai-scientist/*` | 全局 `onRequest` 验证 Cookie，再进入项目作用域 | 业务处理函数执行 | 401/403，无业务副作用 |
| 9. 保持登录 | 定期 `/auth/me`，服务端按需刷新 | 单 flight 刷新，复核身份和空间，更新令牌密文 | 会话持续但不超过硬上限 | 永久失效则撤销；临时故障有限重试 |
| 10. 完整退出 | `POST /auth/logout` → Workbench `/logout-bridge` | 先撤销本地会话，再清 Workbench 两类登录态 | logout-complete 后回登录页 | 标记 Workbench 未退出，禁止旧账号无感恢复 |

### 4.4 各阶段保存什么、由谁读取

| 数据 | 产生方 | 保存位置 | 谁可以读取 |
|---|---|---|---|
| Workbench 密码/验证码 | 用户 | 仅 Workbench 登录页面 | Workbench；ai-scientist 不接收 |
| `state`、`nonce`、PKCE verifier | ai-scientist 后端 | 一次性登录事务存储 | 仅 ai-scientist 后端 |
| 登录事务 ID | ai-scientist 后端 | 短期 HttpOnly Cookie | 浏览器只负责携带，JavaScript 不可读 |
| authorization code | Workbench | 仅回调 URL，短期一次性使用 | ai-scientist 后端用于换 token；不写日志 |
| access/refresh token、Client Secret | Workbench / 管理员 | 后端加密存储或部署 Secret | 仅 ai-scientist 后端 |
| ai-scientist 会话 ID | ai-scientist 后端 | HttpOnly Cookie + 服务端哈希索引 | 浏览器自动携带；后端校验 |
| `X-Project-Id` | ai-scientist 前端 | 请求头 | 用于项目选择，不代表用户身份或权限 |
| 用户显示信息 | ai-scientist 后端 | `/auth/me` 响应和会话存储 | 前端展示，不允许客户端反向指定身份 |

### 4.5 首次登录、已登录和异常分支

- **首次登录**：完整执行第 1–8 阶段。登录页只提供跳转 Workbench 的按钮，不提供账号密码表单。
- **Workbench 已登录**：Workbench 可以无感完成授权，ai-scientist 仍必须执行 Token、ID Token、UserInfo 和准入校验。
- **ai-scientist 已登录**：刷新页面时通过 `/auth/me` 恢复身份，不重新跳转 Workbench；业务请求只依赖 ai-scientist Cookie。
- **登录失败**：不创建业务 Cookie，不自动改回 `local` 模式，不把原始上游错误、code 或令牌展示给用户。
- **同时打开多个登录标签页**：每个标签页持有独立事务；回调按 state 消费对应事务，不覆盖其他事务。

### 4.6 链路上的强制安全断言

1. Workbench 只回调 ai-scientist 后端固定地址，不回调浏览器页面处理 PKCE。
2. 后端从 Discovery 获取端点，不接受浏览器传入 Client、Secret、redirect URI、Origin 或 verifier。
3. 只有通过全部身份与准入校验后才创建 ai-scientist 会话。
4. 登录 Cookie 不等于项目授权凭证；P1 登录后进入明确标识的共享实例，不宣称用户数据隔离。
5. 所有业务请求先通过根认证钩子，再进入项目作用域；直接访问后端私有端口在部署层不可达。
6. 退出必须先撤销本地会话，再完成 Workbench 退出；仅清 Cookie 不算完成。

## 5. 配置契约

### 5.1 新增配置

```dotenv
# 默认 local，保持现有本机安装行为
AI_SCIENTIST_AUTH_MODE=workbench

# 浏览器访问 ai-scientist 的唯一公网 Origin，不带末尾斜杠
AI_SCIENTIST_PUBLIC_ORIGIN=https://ai-scientist-test.example.com

# 由 Workbench 提供
AI_SCIENTIST_WORKBENCH_ISSUER=https://workbench-test.deepexios.cn
AI_SCIENTIST_WORKBENCH_CLIENT_ID=<ai-scientist-test-client-id>
AI_SCIENTIST_WORKBENCH_CLIENT_SECRET=<test-client-secret>
AI_SCIENTIST_WORKBENCH_SCOPES=openid profile
# 默认与 Issuer 相同；集群内网外呼地址只有完成第 5.3 节评审后才允许配置
AI_SCIENTIST_WORKBENCH_SERVER_BASE_URL=
AI_SCIENTIST_WORKBENCH_REQUEST_TIMEOUT_MS=10000
AI_SCIENTIST_WORKBENCH_CONNECT_TIMEOUT_MS=3000
AI_SCIENTIST_WORKBENCH_DISCOVERY_CACHE_SECONDS=300

# 可选：进一步限制本实例的用户范围
AI_SCIENTIST_WORKBENCH_ALLOWED_TENANT_IDS=tenant-a
AI_SCIENTIST_WORKBENCH_ALLOWED_UNION_IDS=

# 私有不随应用包覆盖的认证数据目录
AI_SCIENTIST_AUTH_DATA_DIR=/data/ai-scientist-private/auth
# base64 编码的 32 字节密钥，通过 Secret 文件/密钥管理注入
AI_SCIENTIST_AUTH_TOKEN_ENCRYPTION_KEY=<base64-32-byte-key>
AI_SCIENTIST_AUTH_TOKEN_ENCRYPTION_KEY_VERSION=1

# 单实例内部调用使用独立的随机令牌；由启动器生成，不在 UI 展示
AI_SCIENTIST_INTERNAL_SERVICE_TOKEN=<random-at-least-32-bytes>

# 同时退出 Workbench 的必需配置
AI_SCIENTIST_WORKBENCH_PRODUCT_CODE=<product-code>
AI_SCIENTIST_WORKBENCH_ENV=test
AI_SCIENTIST_WORKBENCH_POST_LOGOUT_REDIRECT_URI=https://ai-scientist-test.example.com/api/ai-scientist/auth/oidc/logout-complete

# 生产构建必须同源，构建时已确定，不是运行时可改的配置
NEXT_PUBLIC_API_URL=/api/ai-scientist

# 现有网络与访问防护
AI_SCIENTIST_HOST=127.0.0.1
AI_SCIENTIST_ALLOWED_ORIGINS=https://ai-scientist-test.example.com
```

### 5.2 配置规则

- 本方案统一使用 `AI_SCIENTIST_*` 环境变量、`/api/ai-scientist` 接口前缀、`ai_scientist_*` Cookie/参数和 `X-AI-Scientist-*` 请求头；不引入旧名称的兼容别名。
- 同步重命名代理入口、项目选择 Cookie、本地存储键、认证事件、前端环境变量和启动脚本中的相关标识；前端构建与后端部署必须使用同一份命名契约。
- 从 `AI_SCIENTIST_PUBLIC_ORIGIN` 生成唯一回调：`<origin>/api/ai-scientist/auth/oidc/callback`。
- 从同一 Origin 生成唯一退出回调：`<origin>/api/ai-scientist/auth/oidc/logout-complete`。`AI_SCIENTIST_WORKBENCH_PRODUCT_CODE`、`AI_SCIENTIST_WORKBENCH_ENV=test` 和该回调在 `workbench` 模式下均为必填，不允许省略后退化为仅本地退出。
- 不信任浏览器 `Host`、`X-Forwarded-Host` 或任意 `redirect_uri` 参数生成回调。
- `returnTo` 只接受 `/path?query` 形式；拒绝 `//evil.example`、`https://...`、反斜杠和编码后外部地址；非法时回退 `/`。
- Client Secret、加密密钥、内部令牌由部署 Secret 管理，**不能通过 Settings → Services 写入项目可读的 `.env`**。
- `AI_SCIENTIST_AUTH_TOKEN_ENCRYPTION_KEY` 解码后必须恰好 32 字节；缺失、格式错误或认证目录不可写时，`workbench` 模式启动失败，不静默降级为匿名访问。
- `AI_SCIENTIST_AUTH_TOKEN_ENCRYPTION_KEY_VERSION` 是正整数。轮换期间通过部署 Secret 同时提供当前及历史版本，不进入 Settings 或项目沙箱。
- P1 默认只允许 HTTPS。本地 HTTP 联调必须使用显式测试配置，不能在生产关闭 `Secure` Cookie。
- 打包配置补充到 `.env.example`、`build/platform.env.example` 和部署文档；启动器需生成并向后端/子进程传递内部服务令牌。

### 5.3 内外网地址与 Issuer 校验

后端可以使用集群内部服务地址，浏览器使用公网地址。不能为了让内网 Token 请求通过而关闭 Issuer、Audience 或签名验证。

P1 默认采用**单一公网 Issuer**：Discovery、Token、UserInfo、JWKS 都通过公网 HTTPS 访问。确需集群内网优化时：

1. `AI_SCIENTIST_WORKBENCH_ISSUER` 始终表示 Workbench 元数据和 ID Token 中的逻辑 Issuer。
2. `AI_SCIENTIST_WORKBENCH_SERVER_BASE_URL` 仅用于后端服务端 HTTP 连接；浏览器始终使用 Discovery 的公网 `authorization_endpoint`。
3. 从内部 Discovery 取得元数据后，仍要求 `issuer` 等于逻辑 Issuer；对 Token/UserInfo/JWKS 的 host 替换采用显式、可审计的 URL 映射，禁止接受任意第三方 endpoint。
4. 如果库不能在保持逻辑 Issuer 校验的同时覆盖传输地址，就实现受限的服务端 HTTP 客户端；仍由 OIDC 库完成 ID Token/JWKS 校验。
5. 不允许因内外网地址不同而跳过 TLS、ID Token、nonce、Audience 或 UserInfo `sub` 校验。
6. 联调记录实际公网/内网地址、证书链、DNS、代理和 Discovery 快照；未完成该验证前不配置内网覆盖。

### 5.4 外呼、缓存与日志基线

- Token、UserInfo、Discovery 和 JWKS 请求采用总超时 10 秒、连接超时 3 秒；支持环境变量调整，但不允许无超时。
- 复用受限的 HTTP 客户端/连接池，自动遵循现有 HTTP 代理和 CA 配置；Discovery 默认缓存 5 分钟，失败时不无限期使用旧元数据。
- Token 交换失败不重放 authorization code；refresh 仅允许单 flight，网络错误采用有上限的短重试，不做无条件循环重试。
- OIDC 刷新只调用 Discovery 的 `token_endpoint`：`grant_type=refresh_token`、OIDC refresh token、Client ID 和 `client_secret_post`。禁止误用控制台 `refreshToken` JSON 接口。
- Token/refresh 响应必须包含非空 access token；首次登录还必须有 ID Token 和 OIDC refresh token。若 refresh 不返回新 refresh token，则沿用未过期旧值；不得把空值覆盖为有效凭据。该保留策略必须通过真实 E2E 验证。
- `expires_in` 只决定 access token 剩余秒数。refresh token 的绝对过期时间须由 Workbench 明确提供或书面确认；拿不到时以本地 8 小时会话上限为硬限制，并在到期前提示重新登录，不声称能无限续期。
- 日志只记录稳定的错误码、HTTP 状态、耗时、session ID 哈希和事务 ID 哈希；不记录 `state`、code、token、Secret、Cookie、PKCE、完整回调 URL 或上游响应正文。

## 6. 后端详细设计

### 6.1 建议模块

| 文件 | 责任 |
|---|---|
| `server/src/auth/config.ts` | 读取、校验认证配置，生成固定回调地址 |
| `server/src/auth/oidc.ts` | Discovery、授权 URL、code 换 token、ID Token、UserInfo、refresh |
| `server/src/auth/store.ts` | OIDC 事务和 ai-scientist 会话的持久化、加密、轮换、撤销 |
| `server/src/auth/principal.ts` | claims 标准化、tenant/union 准入、空间一致性检查 |
| `server/src/api/auth.ts` | login/callback/me/logout 路由及错误映射 |
| `server/src/auth.ts` | `local`/`workbench` 统一认证钩子和内部服务认证 |
| `server/src/index.ts` | 插件注册、公共路由和项目作用域的顺序 |

新增依赖建议：`openid-client`、`@fastify/cookie`；锁定版本并更新 lockfile。JWT/JWKS 使用 OIDC 库校验，不自行拆分 JWT 后信任其 claims。

### 6.2 登录事务

每个登录事务保存：

```ts
interface OidcTransaction {
  idHash: string;
  stateHash: string;
  nonce: string;
  codeVerifier: string;
  returnTo: string;
  createdAt: number;
  expiresAt: number;       // createdAt + 10 分钟
}
```

- state、nonce、verifier 至少 128 bit 随机熵，使用 `crypto.randomBytes`。
- PKCE verifier 使用 32–64 随机字节的 base64url 编码，并满足 RFC 7636 的 43–128 字符长度要求。
- PKCE 只使用 `S256`。
- 使用固定上限的 `HttpOnly` Cookie 保存事务 ID 列表（最多 5 个，逐个设置或合并为不可读随机 ID 列表），不能只用一个 key 覆盖当前事务。
- 回调只取走命中 `state` 的事务，其他标签页事务继续有效；成功、失败、超时均消费命中事务。
- 回调成功、失败、超时均消费事务；同一 state/code 重放不能再次创建会话。
- 事务存储和会话存储都只允许当前服务账户读写，日志不记录原始值。

### 6.3 ai-scientist 会话

```ts
interface AiScientistSession {
  id: string;                    // 服务端随机 ID；文件中可以保存，用于索引
  sessionTokenHash: string;      // Cookie 原始值只出现在浏览器
  subject: string;               // UserInfo.sub / union_id
  issuer: string;                // 固定测试 Issuer，与 sub 共同确定身份
  membershipId: string;
  tenantId: string;
  tenantCode?: string;
  spaceType: string;
  workbenchUserId: string;
  displayName: string;
  roleCodes: string[];           // 展示/审计，不作为 ai-scientist ACL
  refreshTokenCiphertext: string;
  encryptionKeyVersion: number;
  accessTokenCache?: { ciphertext: string; expiresAt: number };
  refreshExpiresAt?: number;      // 仅在上游提供真实过期时间时填写
  authorizationExpiresAt: number; // P1 本地硬上限：首次授权后最长 8 小时
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
  revokedAt?: number;
}
```

存储约定：

- `AI_SCIENTIST_AUTH_DATA_DIR/sessions.json` 和 `transactions.json` 使用进程内互斥锁、独立临时文件、`fsync` 后原子替换。
- 文件位于项目沙箱之外；目录权限 `0700`、文件权限 `0600`（Windows 使用服务账户 ACL）。
- 启动时读取并清理过期事务；无法读取/解密时启动失败或使相关会话失效，**不当作空存储放行**。
- refresh token 和可选短期 access token cache 使用 AES-256-GCM 加密；每条记录独立随机 nonce，并绑定 session ID 作为附加认证数据。
- P1 只在单进程使用 JSON；不承诺多进程锁、多副本或水平扩展。
- 原始会话 ID 使用 256 bit 随机值。Cookie 为 `__Host-ai_scientist_session`，`HttpOnly`、`Secure`、`SameSite=Lax`、`Path=/`，不使用 `Domain`。
- Cookie 默认浏览器关闭即清除；服务端最长 8 小时且不得超过 Workbench refresh token 的有效期。
- `__Host-` Cookie 仅在 HTTPS 生效。本地模拟 Provider 的 HTTP 测试改用不带 `__Host-` 前缀的专用测试 Cookie 名，配置与生产严格隔离；测试环境仍必须使用标准 `__Host-` 名称和 HTTPS。
- 事务 Cookie 同样为 `HttpOnly`、`Secure`、`SameSite=Lax`、`Path=/api/ai-scientist/auth/oidc`，不设 Domain；事务 ID 使用随机值，保存于服务端哈希索引。
- Cookie 列表最多 5 项；单项和总长度必须受控。超出上限时拒绝新事务并提示关闭多余登录页，不静默挤掉其他标签页。
- 会话过期、刷新失败、空间改变或撤销后，删除/标记记录，并使浏览器 Cookie 失效。

密钥与撤销：

- 加密密钥使用 `AI_SCIENTIST_AUTH_TOKEN_ENCRYPTION_KEY` 和 `AI_SCIENTIST_AUTH_TOKEN_ENCRYPTION_KEY_VERSION` 标识当前版本；历史密钥仅通过部署 Secret 保留，用于解密后逐条重加密。
- 轮换不能中断写入或让旧密文被当作空会话。轮换后验证旧会话恢复、撤销和全量登出。
- 加密认证目录中的 token，不代表目录可以放宽访问权限；会话 ID 哈希、用户身份和操作审计仍按私有数据处理。
- P1 必须提供一个服务端“撤销全部会话”运维操作，执行后所有浏览器请求均返回 401，且不删除项目数据。

### 6.4 access token 只有 60 秒时的处理

不能只在登录时调用一次 UserInfo，然后让本地会话永久有效，也不能每个静态资源请求都刷新令牌。

采用以下规则：

1. 登录时保存 refresh token，并用短期 access token 获取 UserInfo。
2. 默认 access token 有效期为 60 秒，无法预留 120 秒。采用“过期前 20 秒刷新”的阈值，实际为 `min(20 秒, 有效期的 1/3)`；有效期不明时立即刷新。
3. 前端 `auth/me` 主动续期的最短间隔为 45 秒；其他业务请求只使用服务端现有会话，不在每个静态资源或文件 GET 上触发刷新。
4. 会话开始 7.5 小时执行一次强制性身份复核；任何刷新、退出、禁用检查都不能使会话超过 8 小时本地硬上限。若 Workbench 给出更早的 refresh 过期时间，以更早者为准。
5. 同一会话的 refresh 使用单 flight 互斥；其他需要刷新的请求等待同一次结果，不能并行用旧 refresh token 重复刷新。
6. 刷新时保存返回的新 refresh token、ID Token 和过期时间；旧值立即替换。
7. 刷新后重新获取 UserInfo，校验 `(iss, sub)` 不变、`membership_id + tenant_id` 不变、用户仍符合准入。
8. refresh token 失效、Workbench 产品环境被禁用、用户失去访问权或空间变化时，撤销本地会话并返回 `401 login_required`。
9. 刷新临时网络错误返回 `503 auth_unavailable`，采用带抖动的有限退避；不要把它等同于退出，也不要无限延长会话。
10. Token 刷新成功但 UserInfo 失败时不覆盖身份快照；已临近硬过期或身份复核点时暂停业务访问，不能无限使用旧身份继续操作。

Workbench refresh token 的有效期是外部授权生命周期，不等于 ai-scientist 自身 Cookie 的固定有效期。上游提供过期时间时，会话存根记录真实 `refreshExpiresAt`，每次刷新重新计算；未提供时保留 `authorizationExpiresAt` 硬上限，不能假定 8 小时内永远无需重新登录。

### 6.5 身份与准入

```ts
interface WorkbenchIdentity {
  subject: string;
  membershipId: string;
  tenantId: string;
  tenantCode?: string;
  tenantName?: string;
  spaceType: string;
  workbenchUserId: string;
  displayName: string;
  roleCodes: string[];
}
```

- `sub` 必须存在，且与 ID Token 的 `sub` 一致。
- `membership_id`、`tenant_id` 必须存在；缺少时登录失败并提示联系管理员。
- `tenant_name`、`display_name` 仅用于显示。
- 配置 tenant 白名单时，任一请求发现 tenant 不在列表内即拒绝。
- 配置 union ID 白名单时，用 `sub` 判断，不用用户名/手机号。
- P1 不做用户表、项目归属或 Workbench role 到 ai-scientist role 的映射。

## 7. API 契约与完整流程

### 7.1 路由

| 方法及路径 | 是否公共 | 成功响应 | 说明 |
|---|---|---|---|
| `GET /health` | 是 | `{ "status": "ok" }` | 不暴露认证配置或用户 |
| `GET /auth/mode` | 是 | `{ "mode": "workbench", "loginUrl": "..." }` | 前端首次渲染判断认证方式 |
| `GET /auth/oidc/login` | 是 | 302 Workbench | 创建 OIDC 事务 |
| `GET /auth/oidc/callback` | 是 | 302 ai-scientist 页面 | 验证并建立会话 |
| `GET /auth/me` | 否 | 当前身份 | 可触发受控刷新 |
| `POST /auth/logout` | Cookie + CSRF | 本地撤销结果 + Workbench logout-bridge URL | 必须同时退出两端 |
| `POST /auth/oidc/switch-account` | Cookie + CSRF | Workbench bridge URL | 使用统一退出；本期不提供独立 UI |
| `GET /auth/oidc/logout-complete` | 一次性退出事务 | 302 登录页 | 必须实现，不能撤销其他标签页新会话 |

除此之外，Projects、Sessions、Sandbox、Settings、Providers、Credentials、MCP、Modal、Swagger/OpenAPI 等都需要登录。不能只保护页面而漏掉 API。

### 7.1.1 每个接口如何获得并校验登录信息

**不是逐个接口手工添加登录参数。** 浏览器负责自动携带 Cookie，Fastify 根实例负责在业务处理函数运行前统一验证：

```text
登录成功
  → 后端 Set-Cookie: __Host-ai_scientist_session=<随机会话 ID>
浏览器请求 /api/ai-scientist/projects、sessions、sandbox...
  → 同源请求自动携带 Cookie（包括 fetch、SSE、图片和下载）
web/server.mjs 同源代理
  → 去掉 /api/ai-scientist 前缀，原样转发 Cookie 到 Fastify
Fastify 根实例 onRequest 认证钩子
  → 读取 Cookie → 哈希查会话 → 检查撤销、过期、身份和准入
  → 成功：写入请求认证上下文，再进入项目作用域和业务路由
  → 失败：返回 401，业务处理函数不会执行
```

实现规则：

1. `registerAuth(app)` 注册在 Fastify **根实例**上，顺序在请求防护和 CORS 之后、项目作用域和全部业务路由之前。业务路由插件不能自行决定是否登录。
2. 默认拒绝。只有 `/health`、`/auth/mode`、OIDC 登录/回调和 logout-complete 在明确的公共白名单内；其他路径，包括 `/config`、`/version/latest`、Swagger/OpenAPI 和新增接口，均要求有效会话。
3. 认证成功后仅将规范化后的身份放入 `request.authPrincipal` 或请求级 `AsyncLocalStorage`；业务代码不能从客户端接收 `userId`、`tenantId` 或登录标记。
4. `apiFetch` 对同源请求显式设置 `credentials: "same-origin"`。普通表单、SSE、图片、PDF 和下载由浏览器按 Cookie 规则自动携带；不能让 JavaScript 读取 HttpOnly Cookie 后再附加令牌。
5. `web/server.mjs` 保留请求的 `cookie` 头和响应的 `Set-Cookie`，Fastify 只监听私网或 loopback。这样即使有人手动调用接口，也无法绕过根认证钩子。
6. 写请求除 Cookie 外还校验 CSRF 头和严格 Origin；它解决跨站伪造，不替代登录校验。
7. Pi 子进程计量请求是唯一的内部服务例外：独立内部令牌 + loopback + 项目一致性校验，且只允许 `/subagents/meter/*`。它不是匿名白名单。

认证钩子骨架如下，实际实现需接入会话存储和错误契约：

```ts title="server/src/auth.ts · sketch"
app.addHook("onRequest", async (request, reply) => {
  if (isPublicAuthRoute(request.url)) return;
  if (isAuthenticatedInternalMeterRequest(request)) return;

  const principal = await sessionStore.authenticate(request);
  if (!principal) {
    reply.header("X-AI-Scientist-Auth", "required");
    return reply.code(401).send({ reason: "login_required" });
  }
  request.authPrincipal = principal;
});
```

#### 覆盖矩阵：如何证明没有漏接口

不能只抽查几组 URL。测试应遍历 Fastify `app.ready()` 后的 `app.printRoutes()` 或统一路由登记表，并对每条路由执行匿名请求：

| 路由分类 | 匿名预期 | 登录后预期 | 额外校验 |
|---|---|---|---|
| 健康检查、认证入口、OIDC 回调 | 仅允许白名单路径 | 按各自契约执行 | state、nonce、退出事务 |
| Projects、Sessions、Sandbox、Skills、Prompts、Agents、Automation | 401 | 进入共享项目作用域 | 项目 ID 与 CSRF |
| Settings、Providers、Credentials、MCP、Modal、系统与自定义模型 | 401 | 返回实例级数据 | 不泄露 Secret |
| Swagger/OpenAPI | 401 | 可读取接口文档 | 无匿名文档 |
| `/subagents/meter/*` | 401 | 浏览器 Cookie 不作为内部身份 | 独立内部令牌 + loopback |
| 新增或遗漏分类的路由 | 401 | 按业务规则执行 | 默认拒绝，测试不得自动放行 |

测试需同时断言：响应状态正确、没有项目/文件/会话副作用、没有自动回退默认项目。每次新增路由都必须进入覆盖矩阵；直接访问 Fastify 私有地址的部署测试也必须失败。

统一错误契约：

| 场景 | HTTP / 页面 | `reason` | 前端行为 |
|---|---|---|---|
| 无会话、会话撤销、refresh 永久失效 | 401 | `login_required` | 清本地页面状态，跳转登录 |
| 已认证但 tenant/union 不准入 | 403 | `identity_forbidden` | 提示联系管理员，不进入共享实例 |
| CSRF/Origin 失败 | 403 | `csrf_rejected` | 提示刷新页面重试 |
| Workbench 临时网络或 5xx | 503 | `auth_unavailable` | 保留未过期会话，有限重试 |
| 登录事务过期/重放 | 登录页 | `oidc_transaction_expired` | 允许重新发起登录 |
| 无产品权限/授权拒绝 | 登录页 | `oidc_access_denied` | 提示产品授权，不反复自动跳转 |

`X-AI-Scientist-Auth: required` 仅表示需要 ai-scientist 登录，不表示需要模型供应商 OAuth，也不表示需要输入本地访问 Token。401/403 响应及认证页面统一 `Cache-Control: no-store`。

### 7.2 登录：逐步实现

`GET /auth/oidc/login?returnTo=/...`：

1. 校验并规范化 `returnTo`。
2. 调用/读取缓存的 Discovery，确认配置 Issuer 一致。
3. 创建事务、state、nonce、PKCE verifier/challenge。
4. 持久化事务，并设置短期事务 Cookie。
5. 302 到 Discovery 的 `authorization_endpoint`，参数为：

```text
response_type=code
client_id=<AI_SCIENTIST_WORKBENCH_CLIENT_ID>
redirect_uri=https://<ai-scientist-host>/api/ai-scientist/auth/oidc/callback
scope=openid profile
state=<random>
nonce=<random>
code_challenge=<BASE64URL(SHA256(verifier))>
code_challenge_method=S256
```

如果用户已经登录 Workbench，允许其无感完成授权。这是正常 SSO，不应每次强制重新输密码。

### 7.3 回调：逐步校验

`GET /auth/oidc/callback?code=...&state=...`：

1. 支持 `error`、`error_description`：先消费匹配的事务，再显示稳定错误码；只有 `code/state` 分支可以交换 Token。
2. 读取事务 Cookie 和 `state`，查找未过期事务；不存在则显示 `登录已过期，请重试`。
3. 立即消费事务，阻止重放。
4. 使用 `client_secret_post` 和 `code_verifier` 调用 Token Endpoint，redirect URI 必须与登录时一致。
5. 校验 ID Token 签名、Issuer、Audience、`exp`/`iat`、nonce；JWKS 支持缓存和 key rotation。
6. 使用返回的 **OIDC access_token** 调用 UserInfo，检查 HTTP 状态和必需 claims。
7. 校验 ID Token 与 UserInfo 的 `sub` 一致，执行 tenant/union 白名单准入。
8. 保存 refresh token，创建 ai-scientist 会话并设置会话 Cookie。
9. 清除命中事务 Cookie，302 到事务中的安全 `returnTo`。
10. 任一步骤失败均不创建业务会话；跳转 `/login?error=<stable-code>`。

回调只接受上述 OIDC 标准参数。**不得接收或信任浏览器传入的 `clientId`、`clientSecret`、`redirectUri`、`codeVerifier`、`origin` 或 refresh token**；这些值来自服务端事务、环境配置和持久会话。

### 7.4 前端路由保护

- 在 `web/src/app/layout.tsx` 的 `ProjectProvider` 之前增加认证引导组件。
- 首屏读取 `/auth/mode` 和 `/auth/me`；`local` 模式保持原逻辑。
- Workbench 模式未登录时渲染登录页，不挂载项目、聊天和文件请求，避免大量无意义 401。
- 登录按钮跳转 `/api/ai-scientist/auth/oidc/login?returnTo=<当前站内路径>`。
- 业务请求收到 `401 + X-AI-Scientist-Auth: required + reason=login_required` 时跳转登录，不再弹出本地 Token 输入框。
- 登录页包含：Workbench 登录按钮、共享实例说明、稳定错误码对应的用户提示；不显示原始 OIDC 错误响应。
- 顶栏显示 `displayName`、当前 `tenantName`（如有）、共享实例标记和退出按钮。

### 7.5 API 请求与 CSRF

- 生产请求统一走同源 `/api/ai-scientist`，Cookie 由浏览器自动携带。
- `web/src/lib/projects.ts` 显式设置 `credentials: "same-origin"`；绝对第三方 URL 不得附带 ai-scientist Cookie 或 Token。
- 普通业务 POST/PUT/PATCH/DELETE 添加 `X-AI-Scientist-CSRF: 1`。
- 后端在 Cookie 认证的写请求中校验该头和严格 Origin；`Origin === AI_SCIENTIST_PUBLIC_ORIGIN`，缺失或不符返回 403。
- 保留现有 `request-guard.ts`；CORS 不是 CSRF 的替代品。
- 图片、PDF、下载等 GET 由 Cookie 认证，不再要求 `ai_scientist_token` query 参数；不得把会话 ID 放入 URL。
- 运行中的 SSE 可继续保持到本次运行结束；过期或退出后不允许创建新运行、重新连接或读取历史。定时/后台任务是否继续由现有任务策略决定，退出页面需说明“后台任务不会自动取消”。

### 7.5.1 当前项目的请求改造清单

不能只修改登录页和 `apiFetch`。以下现有调用方式必须在 P1 一并回归：

| 调用方式 | P1 改造 |
|---|---|
| `web/src/lib/projects.ts` 的统一 `apiFetch` | 同源请求统一 `credentials: "same-origin"`，写请求添加 CSRF 头，按认证模式处理 401 |
| 直接 `fetch` 的文件预览、科学格式摘要、语言设置 | 改为统一 `apiFetch`，或显式带同源 Cookie 和 401 分流 |
| 图片、PDF、原始文件、目录下载的 `<img>`、`<a>` URL | 移除 URL Token 拼接，依赖同源 HttpOnly Cookie；禁止将会话 ID 放进 query |
| 运行与恢复的 SSE 请求 | 走同源代理，携带 Cookie；退出或 401 后禁止继续轮询和重连 |
| Workbench 统一退出 | 服务端返回固定退出 URL，前端执行顶层跳转，不在 iframe 内完成 |
| 模型供应商 OAuth 弹窗 | 与 ai-scientist 登录分开处理，401 不得误清模型供应商凭据 |
| 登录页静态资源与 Next.js 路由 | 仅页面和必要静态资源可匿名；不能因此放行任何 `/api/ai-scientist` 业务接口 |

多标签页要求：退出后清理本标签页内存状态；其他标签页通过 `BroadcastChannel` 或下一次 `/auth/me`/业务 401 进入登录页，不能继续展示共享项目内容。不能用一个标签页的退出回调撤销另一标签页新建立的会话。

### 7.6 内部子进程不能被登录拦截

Workbench 模式下，不允许子进程使用浏览器 Cookie，也不向用户浏览器下发内部令牌。

1. 启动器生成至少 32 字节随机 `AI_SCIENTIST_INTERNAL_SERVICE_TOKEN`，仅注入后端及其子进程。
2. `/subagents/meter/:action` 接受 `X-AI-Scientist-Internal-Token`，使用常量时间比较。
3. 还要求请求来自 loopback，且保留 `X-Project-Id` 与 body `projectId` 一致性检查。
4. 此令牌不能访问其他业务路由，不能从 Settings 查询，不能作为 `ai_scientist_token` query 参数使用。
5. 其他内部请求若非必要，不新增令牌旁路；确有需求必须逐路由评审。

当前子进程回调继承的是通用 API 访问令牌。P1 要将其改为只够访问计量路由的独立内部令牌，并同步修改 `server/src/agent/subagent-host.mjs`。启动器须把同一份令牌传给后端与 detached 子进程。令牌通过继承的私有文件描述符或一次性启动握手传递，不导入通用 Agent shell 环境，也不进入浏览器、项目沙箱或日志。

## 8. 退出设计

### 8.1 必须交付：同时退出 ai-scientist 和 Workbench

点击“退出登录”：

1. 前端 POST `/api/ai-scientist/auth/logout`，携带 CSRF 头。
2. 后端立即撤销会话、删除保存的 refresh token、清除 ai-scientist Cookie，创建 5 分钟有效的一次性退出事务。
3. 后端返回由固定配置生成的 `/logout-bridge` URL；前端清空项目/聊天等内存状态，并在顶层窗口跳转该 URL。
4. Workbench `/logout-bridge` 使用 `productCode + env=test + post_logout_redirect_uri` 清理主平台登录态，并进入已登记的 ai-scientist logout-complete。
5. logout-complete 校验一次性退出事务，清除事务 Cookie，302 到 `/login?logged_out=1`。
6. 再访问 ai-scientist 业务 API 返回 401；重新点击登录必须进入 Workbench 登录页，不能通过 bootstrap 无感恢复旧账号。

退出事务只包含随机 ID、过期时间和固定回跳目的，不包含 token。固定退出 URL 为：

```text
https://workbench-test.deepexios.cn/logout-bridge
  ?productCode=<ai-scientist-product-code>
  &env=test
  &post_logout_redirect_uri=https%3A%2F%2F<ai-scientist-test-host>%2Fapi%2Fai-scientist%2Fauth%2Foidc%2Flogout-complete
```

### 8.2 Workbench 两类登录态与失败处理

`/logout-bridge` 负责主平台登录态。Workbench 的 OIDC Provider session 是独立状态，仅清理主平台 token 不足以证明 OIDC session 已失效。因此 S0 必须确认 logout-bridge 是否同时清理 OIDC session：

- 若已同时清理，直接使用上述固定流程。
- 若未同时清理，需由 Workbench 提供可完成服务端注销的凭据交换方式，或在浏览器端增加其官方支持的 OIDC session logout 步骤，再回到 logout-bridge。不能把控制台 Token 兑换作为默认解决方案。
- 不得只调用控制台 `/api/v1/auth/logout`；该接口不会撤销独立的 OIDC access token。
- 不得由 ai-scientist 后端跨域伪造浏览器 POST 或读取 Workbench Cookie。

Workbench 环境未启用、回调未登记、logout-bridge 失败或回跳超时时，ai-scientist 本地会话仍已退出。页面显示“已退出 ai-scientist，Workbench 退出未完成”，提供“重试 Workbench 退出”入口，并提示暂时不要共用浏览器；不能把该状态标记为完整退出成功。在此状态清除前，登录页禁止直接发起普通 authorize，以免旧账号被无感恢复。运维故障期间应通过受控网络限制访问，而不是放开匿名模式。

### 8.3 多标签页和重复退出

- 当前标签页点击退出后，撤销的是服务端当前会话。其他标签页通过广播或下一次请求进入登录页，不继续展示共享数据。
- logout-complete 只消费匹配的退出事务，不能凭匿名 GET 撤销另一标签页已经建立的新会话。
- 重复提交退出时保持幂等；本地已退出但 Workbench 未完成退出时，允许使用有效退出事务重试，不能重复生成无上限事务。
- 所有认证、退出和回跳响应均为 `Cache-Control: no-store`，并保留 `Referrer-Policy: no-referrer`。

### 8.4 换账号能力

P1 不单独提供“切换账号”按钮。用户在完整退出后重新登录，即可使用另一个 Workbench 账号。若以后增加一键换账号，应使用新的 state/nonce/PKCE 登录事务和 Workbench 站内 `return_to=/auth/oidc-login?target=...`，不能把 ai-scientist 外部 URL 填入 `return_to` 或 `target`。

## 9. 实施步骤与任务拆分

以下为顺序依赖，不建议跳过前面的安全底座直接做页面。

### S0：确认输入与搭建测试环境客户端

**动作**

- 固定 ai-scientist 公网 Origin、回调地址、Workbench 环境。
- 按第 2 节获取 Client、测试用户和租户准入。
- 在受控环境请求 Discovery，记录五个端点和支持的签名算法。
- 确认 Workbench 测试环境参数的使用方式。
- 取得产品 Code，登记退出回调，验证 logout-bridge 对 OIDC session 和主平台登录态的清理范围。
- 对测试 Client 完成 OIDC refresh 验证，区分 OIDC `/oauth2/token` 与控制台刷新接口；记录脱敏请求字段、返回字段和令牌生命周期。

**产出**：不含 Secret 的《联调配置表》；Secret 已存入部署密钥管理。

**完成标准**：第 2.4 节清单全部勾选。

### S1：配置与部署底座

**动作**

- 按第 5.2 节同步重命名前后端 API 前缀、环境变量、请求头、Cookie 和本地存储键；不提供旧名称兼容别名。
- 新增认证配置校验和启动失败机制。
- 配置同源 API、HTTPS、私有后端、认证目录、Secret、内部服务令牌。
- 检查代理转发 `Set-Cookie` 和 SSE。
- 保留 `local` 模式默认行为。

**涉及文件**：`.env.example`、`build/platform.env.example`、`build/platform.sh`、`build/build.sh`、`start.mjs`、`web/server.mjs`、`web/src/lib/projects.ts`、`web/src/lib/api-auth.ts`、`server/src/index.ts`、`server/src/config.ts`、`server/src/auth/config.ts`。

**完成标准**：未配置完整时服务明确报配置错误；配置完整时匿名访问页面能看到登录入口，业务 API 返回 401。

### S2：事务与会话存储

**动作**

- 实现事务、会话数据结构，原子文件读写和进程内互斥。
- 实现 refresh token 加密、会话轮换、过期清理、撤销。
- 实现密钥版本与在线重加密，并提供撤销全部会话的运维操作。
- 实现 Cookie 写入/清除和日志脱敏。

**产出**：`server/src/auth/store.ts` 及单元测试。

**完成标准**：重启后端会话仍有效；删除/撤销会话后请求被拒绝；磁盘文件无可读 token；并发刷新只有一个 Token 请求。

### S3：OIDC 登录与回调

**动作**

- 实现 Discovery、授权 URL、一次性回调、Token、ID Token 和 UserInfo 校验。
- 实现身份映射、白名单准入和空间一致性检查。
- 实现 refresh 单 flight、会话续期与失败撤销。
- 验证 OIDC 标准刷新表单，不使用控制台刷新接口。

**产出**：`server/src/auth/oidc.ts`、`server/src/api/auth.ts` 及模拟 Provider 集成测试。

**完成标准**：正确 Provider 可登录；签名、nonce、state、PKCE、sub、租户任一错误都不能登录。

### S4：统一认证与内部请求

**动作**

- 改造 `registerAuth`，保护全部业务路由，公共路由最小化。
- 加入写请求 CSRF/Origin 校验。
- 为子进程计量路由增加独立内部认证。
- 回归现有本地 Token 和模型 OAuth，二者不混用。

**完成标准**：匿名请求不能调用 shell 相关能力、修改凭据或读取 Swagger；登录用户可正常聊天、委派子任务、查看文件。

### S5：前端登录态与退出

**动作**

- 新增认证引导、登录页、共享实例提示、用户名片、退出按钮。
- 退出时先撤销本地会话，再顶层跳转 Workbench logout-bridge，最后回到 ai-scientist 登录页。
- 调整 401 分流，Workbench 模式不再要求粘贴 ai-scientist Token。
- 改造直接 `fetch`、文件下载、图片/PDF URL 和 SSE 的认证行为。
- 确保登录前不发起业务请求，退出后清空页面状态。

**涉及文件**：`web/src/app/layout.tsx`、`web/src/lib/api-auth.ts`、`web/src/lib/projects.ts`、`web/src/components/api-token-gate.tsx`，新增 auth gate/login 组件。

**完成标准**：首次登录、刷新页面、登录过期、完整退出均有明确界面；浏览器存储和页面源码中无 OIDC token/Secret。重新登录不会无感恢复已退出的 Workbench 旧账号。

### S6：自动化测试与安全回归

**动作**：完成第 10 节测试，修复问题后重新跑后端、前端测试和类型检查。

**完成标准**：P1 阻断级用例全部通过，现有 local 模式回归通过。

### S7：测试环境联调、上线与回滚演练

**动作**：使用真实测试环境 Workbench 走完整浏览器流程，执行上线检查、备份和回滚。

**完成标准**：第 11 节发布清单签字；记录上线版本、配置版本、回滚版本和验收证据。

## 10. 测试与验收明细

### 10.1 自动化测试

| 类别 | 必测用例 | 预期 |
|---|---|---|
| 配置 | 缺 Issuer/Client/密钥/公网 Origin | workbench 模式启动失败，不降级匿名 |
| Discovery | Issuer 不一致、端点不可用 | 拒绝登录，显示可重试错误 |
| 授权 URL | response_type/scope/redirect/PKCE | 参数正确，PKCE 为 S256 |
| returnTo | 外域、双斜杠、反斜杠、编码外域 | 拒绝并回退 `/` |
| state | 错误、缺失、过期、重放、多标签页并发 | 不创建会话；只消费匹配事务 |
| PKCE | verifier 错误或缺失 | Token 失败，不创建会话 |
| ID Token | 错误签名/iss/aud/exp/nonce | 不创建会话 |
| UserInfo | 缺 sub/membership/tenant、sub 不一致 | 不创建会话 |
| 准入 | tenant/union 不在白名单 | 403 登录失败页，无业务 Cookie |
| Cookie | 属性、Path、Domain | 符合 `__Host-` 约束，JS 不可读 |
| 持久化 | 进程重启、过期清理、文件损坏 | 有效会话恢复；损坏时 fail closed |
| refresh | 60 秒过期、轮换、并发、失效 | 单 flight；新 token 保存；失败撤销 |
| 刷新协议 | OIDC 与控制台刷新接口的字段差异 | 只调用 OIDC token endpoint；控制台 token 不参与 P1 |
| 密钥 | 新旧密钥轮换、全量会话撤销 | 旧会话安全恢复；撤销后全部 401 |
| 空间 | membership/tenant 改变 | 会话失效，要求重新授权 |
| 认证 | 匿名访问每个业务路由组 | 401，无业务副作用 |
| 路由覆盖 | 遍历全部已注册路由，含新增路由和 `/config` | 仅白名单可匿名；其余均经过认证钩子 |
| CSRF | 无自定义头、外域 Origin 的写请求 | 403 |
| 内部回调 | 正确/错误内部令牌、非 loopback | 仅正确 loopback 请求可计量 |
| 退出 | 本地撤销、logout-bridge、回跳、重复退出 | ai-scientist 返回 401；Workbench 两类登录态均清除 |
| 退出失败 | 回调未登记、Workbench 不可用、回跳超时 | 明确提示未完整退出，允许重试，不伪报成功 |
| 日志 | 登录/回调/异常日志、代理访问日志 | 无 state、code、token、Secret、Cookie、PKCE、上游响应正文 |
| 网络 | 公网/内网拆分、超时、Discovery/JWKS 缓存 | 逻辑 Issuer 不变；任何传输优化不跳过校验 |
| 兼容性 | `local` 模式现有测试 | 原行为不变 |

测试使用本地模拟 OIDC Provider 动态签发 RSA 密钥和 JWT，覆盖 JWKS 轮换；真实 Workbench 只用于最终 E2E，不让单元测试依赖外部网络。

### 10.2 真实测试环境 E2E

1. 无痕窗口访问 ai-scientist 深层链接 → 显示登录页，无业务数据闪现。
2. 点击登录 → Workbench 登录 → 授权 → 回到原深层链接。
3. 刷新页面、新开标签 → ai-scientist 会话有效。
4. 创建项目、发送聊天、读取文件、下载、使用子任务和 SSE 重连 → 均正常。
5. 暂停至 access token 过期（或在测试环境缩短其有效期）→ 自动刷新，用户无需重新登录。
6. Workbench 撤销测试用户产品权限 → 刷新后 ai-scientist 会话失效。
7. 无产品权限的账号登录 → 明确拒绝，不进入共享工作区。
8. 点击退出 → ai-scientist 业务 API 为 401，经 `/logout-bridge` 和 logout-complete 返回登录页，页面无共享数据残留。
9. 再次点击登录 → 出现 Workbench 登录页，不能通过 bootstrap 自动恢复旧账号；使用另一测试账号可成功登录。
10. 验证 Workbench OIDC session 与主平台 token 均已失效；另一标签页不能继续操作，匿名回跳不能撤销其新建立的会话。
11. 检查浏览器 Application/Storage、后端/代理日志 → 无敏感令牌。
12. 打开两个登录事务标签页，分别完成回调 → 各自按 state 完成，不互相覆盖；同时登录不同账号时禁止进入同一共享工作区造成身份混用。
13. 验证密钥轮换和全量撤销 → 不丢项目文件，旧会话按策略恢复或全部失效。

## 11. 上线与回滚

### 11.1 上线步骤

1. 备份 `projects/`、实例凭据和认证配置；确认恢复负责人。
2. 构建包含同源 API 地址的生产包，保留版本号。
3. 配置 HTTPS、私有后端、认证目录、密钥及 Workbench 测试环境客户端。
4. 先以 `local` 模式验证部署本身，再切换 `AI_SCIENTIST_AUTH_MODE=workbench`。
5. 启动后端和前端，验证健康检查、匿名 401、登录入口。
6. 使用两个测试身份执行 E2E，并观察 Token/Refresh/ACL 拒绝日志。
7. 小范围开放给受控团队；保留共享实例提示。
8. 记录实际版本、配置项和验收结果，不记录 Secret。

### 11.2 发布阻断条件

- 未登录仍能读取/修改任何项目、聊天、文件、设置或 API 文档。
- 公网能绕过前端直接访问 Fastify。
- Secret、token 或会话 ID 出现在 URL、浏览器 localStorage、项目沙箱或日志。
- 匿名/无权限租户可进入共享工作区。
- 子任务因认证全部失败，或为了修复子任务而向浏览器暴露内部令牌。
- 登录失败后自动退回 `local` 匿名模式。
- 退出只清 ai-scientist Cookie，或退出后再次登录仍无感恢复 Workbench 旧账号。
- 尚未向使用者明确共享数据和共享凭据边界。

### 11.3 回滚

1. 停止接收新流量，保留日志和审计证据。
2. 切回上一应用版本，或临时恢复 `AI_SCIENTIST_AUTH_MODE=local` 并限制为受控网络。
3. 不在公网用 `AI_SCIENTIST_REQUIRE_AUTH=0` 作为回滚方案。
4. 认证故障排查期间可全量撤销 `sessions.json` 中的会话，要求用户重新登录；项目文件无需回滚。
5. 如疑似密钥泄露，轮换 Client Secret、认证加密密钥和内部令牌，撤销全部 ai-scientist 会话。
6. 回滚后验证原有模型访问、项目数据和本机认证模式，记录事件原因。

## 12. 常见联调问题

| 现象 | 优先检查 | 处理 |
|---|---|---|
| 跳到 `/undefined?...` | Issuer/Discovery/endpoint | 以 Discovery 返回地址为准 |
| 回调 `access_denied` | 产品访问范围、License、租户授权 | 由 Workbench 管理员修正准入 |
| Token 交换失败 | redirect URI、Secret、PKCE | 确保与授权请求逐字一致 |
| 一直停留在 Workbench 登录页 | target、OIDC session bootstrap | 检查原始 authorize 是否同源完整 |
| 登录成功但立即退出 | 60 秒 token、refresh、空间变化 | 检查单 flight 和 refresh 响应保存 |
| 登录后 API 全 401 | Cookie、同源代理、Secure/Domain | 使用 HTTPS 同源；检查 Set-Cookie |
| 写请求 403 | Origin/CSRF | 统一同源 API，并添加 CSRF 头 |
| 子任务失败 | 内部服务令牌、loopback、项目 ID | 不使用浏览器 Cookie 作为子进程认证 |
| 退出后又自动登录旧账号 | 主平台 token 或 OIDC session 未清理 | 检查 logout-bridge 参数与 OIDC session 注销，未修复前禁止验收 |
| 退出后无法回到 ai-scientist | 退出回调未登记或逐字不一致 | 检查 productCode、env=test 和 post_logout_redirect_uri |
| 多标签页一个成功、其他失效 | 单事务 Cookie 被覆盖 | 按 state 消费对应事务，保留其他事务 |
| 每分钟有大量 Token 请求 | 所有资源请求都触发刷新 | 前端 45 秒续期，后端单 flight，资源 GET 不刷新 |
| 内外网 Issuer 校验失败 | 把内部服务地址误当逻辑 Issuer | 逻辑 Issuer 与传输地址分离，仍校验元数据/JWT |
| 偶发 JWT 过期/未生效 | 服务器时间 | 配置 NTP，检查合理 clock tolerance |

## 13. 本期交付物清单

- [ ] 认证配置、启动校验、部署示例。
- [ ] OIDC Discovery/authorize/callback/token/UserInfo/refresh。
- [ ] 持久化加密会话、一次性事务、Cookie、撤销。
- [ ] 全业务 API 认证、CSRF、内部子进程认证。
- [ ] 登录页、认证引导、用户名片、共享实例提示、ai-scientist 与 Workbench 完整退出。
- [ ] 单元/集成/前端/E2E 测试和 local 回归结果。
- [ ] 测试环境配置表、上线检查表、回滚记录和运维说明。
- [ ] 明确不包含项目 ACL、用户数据隔离和个人 BYOK 的发布说明。
