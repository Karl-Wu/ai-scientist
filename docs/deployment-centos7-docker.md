# CentOS 7 多用户容器部署记录

状态：部署进行中。本文记录实际操作，不把计划或模板检查写成已通过的部署验收。每个执行步骤须经部署负责人确认后执行，并在完成后补记结果。

## 目标与边界

- 目标服务器：`10.201.0.117`，项目目录 `/home/zym/ai-scientist`。
- 代码分支：`gateway`，目标提交 `6159134`。
- 运行组件：共享 Next.js、Agent Gateway、每用户独立 Agent Server，以及 Gateway 专用 PostgreSQL。
- 数据库计划使用新建的独立容器、网络和数据卷，不复用现有 `my-postgres`，不连接此前 Windows 开发环境的数据库。
- 不替换宿主机的 Node，不修改系统 glibc 或 libstdc++，不操作无关容器、命名空间和数据。
- 本文不记录真实密码、私钥、登录 Cookie、模型凭证或完整数据库连接串。

## 已确认的环境检查

检查日期：2026-12-01。仅执行只读命令。

| 项目 | 实际结果 |
|---|---|
| Git | `gateway` 与 `origin/gateway` 对齐，HEAD 为 `6159134`，工作区干净 |
| 操作系统 | CentOS Linux 7 Core，x86_64 |
| 宿主机 Node | `/usr/local/bin/node` 无法运行，缺少新版 glibc、libstdc++、CXXABI 符号 |
| Docker | Server `25.0.4` |
| Kubernetes | v1.25.13，`10-201-0-117`、`10-201-0-91`、`10-201-0-92` 均为 Ready |
| 存储类 | `managed-nfs-storage`（默认，Retain），另有 `local-path` |
| 项目应用容器 | 尚未创建 |
| 项目应用端口 | 检查时未发现 3000、8000、8001、8080 的本项目监听 |
| 磁盘 | `/dev/vda1` 使用率 98%，约 12GB 可用；构建期间须持续关注，禁止清理无关镜像或数据 |

服务器既有容器 `new-api`、`my-postgres`、`cranky_shaw`、Trino 等不属于本次部署，不能修改、停止或删除。

## 步骤 1：验证容器内 Node（已完成）

**确认内容：** 采用容器提供 Node 及兼容运行库，不升级宿主机 Node。

执行：

```sh
docker run --rm node:22-bookworm-slim node --version
```

结果：镜像拉取成功，容器输出 `v22.23.5`。镜像摘要：

```text
sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
```

结论：宿主机运行库过旧不妨碍容器化部署。

## 步骤 2：创建 Gateway 专用 PostgreSQL（已完成）

**拟执行：** 创建以下全新资源，不映射数据库公网端口：

- 容器：`kady-gateway-postgres`
- 数据库：`kady_gateway`
- 数据卷：`kady-gateway-postgres-data`
- 网络：`kady-gateway`
- 凭据：现场生成随机值，写入服务器受限权限的部署配置文件，不写入本文或 Git。

```sh
docker network create kady-gateway
docker volume create kady-gateway-postgres-data
docker run -d \
  --name kady-gateway-postgres \
  --network kady-gateway \
  --restart unless-stopped \
  --env-file /home/zym/ai-scientist/deploy/runtime/postgres.env \
  -v kady-gateway-postgres-data:/var/lib/postgresql/data \
  postgres:17
```

执行前已确认同名容器、网络、数据卷和 `postgres.env` 均不存在，没有覆盖任何已有资源。随机密码只在服务器现场生成，未输出到终端、本文或 Git。

**实际验收：** 2026-12-01 执行 `pg_isready` 就绪检查通过，使用独立账号 `kady_gateway` 登录数据库 `kady_gateway` 成功，服务器为 PostgreSQL `17.9`。容器网络内地址为 `kady-gateway-postgres:5432`。

```text
重启策略：unless-stopped
端口：5432/tcp 仅在容器网络开放，无宿主机端口映射
挂载：kady-gateway-postgres-data → /var/lib/postgresql/data
网络：kady-gateway（bridge）
配置文件：deploy/runtime/postgres.env，权限 600，root:root
```

**回退：** 仅停止并删除本次新建的容器。数据卷默认保留；删除数据卷属于另行确认的数据清除操作。

## 步骤 3：构建 Gateway 镜像并验证探针（已完成，临时探针模式）

拟以 `/home/zym/ai-scientist/gateway` 为构建上下文，生成独立镜像；配置以只读文件挂载，不写进镜像。`/livez` 应不依赖数据库，`/readyz` 在数据库异常时返回 503。

本步骤只验证 Gateway 与数据库容器，不代表登录、前端、每用户 Agent 或 Kubernetes 试点已完成。

**构建：** 以 `/home/zym/ai-scientist/gateway` 为上下文执行 `docker build -t kady-gateway:6159134 .`，依赖安装及镜像构建成功。

```text
镜像：kady-gateway:6159134
镜像 ID：sha256:0f660053502239a9e39e8ef78212604e3ed2398f73d0bef6e931096db434f472
容器：kady-gateway
运行用户：node（非 root）
监听：0.0.0.0:8080 → 容器 8080
配置：deploy/runtime/gateway.config.json → /app/config/gateway.config.json（只读）
```

### 实际发现与修复

1. 初次创建配置为 `root:root 600`，容器内的非 root `node` 用户无法读取，启动报错 `GATEWAY_CONFIG_FILE ... readable JSON`。将单个 Gateway 配置改为 `1000:1000 400` 后权限问题解决。数据库密码文件仍保持 `root:root 600`，不对容器外的用户开放。
2. Dockerfile 默认 `NODE_ENV=production`，没有 OIDC 时按设计拒绝启动。为完成单独的容器探针验收，本次明确添加 `NODE_ENV=development` 和 `kady.deployment=probe-only` 标签。**这只是临时验收配置，不可作为正式登录部署。**步骤 4 补齐 OIDC 后必须移除临时模式，以生产配置重新验收。

临时验收容器启动命令：

```sh
docker run -d \
  --name kady-gateway \
  --network kady-gateway \
  --restart unless-stopped \
  --label kady.deployment=probe-only \
  -e NODE_ENV=development \
  -p 8080:8080 \
  -v /home/zym/ai-scientist/deploy/runtime/gateway.config.json:/app/config/gateway.config.json:ro \
  kady-gateway:6159134
```

### 验收结果

- 首次启动成功执行 `001_gateway.sql` 和 `002_legacy_consolidation.sql` 两个迁移。
- `/livez` 返回 200 `{"status":"alive"}`；`/readyz` 返回 200 `{"status":"ready"}`。
- 仅执行 `docker pause kady-gateway-postgres` 模拟数据库故障：`/livez` 仍为 200，`/readyz` 变为 503 `{"status":"unavailable"}`。
- `docker unpause kady-gateway-postgres` 后就绪恢复为 200。
- 仅执行 `docker restart kady-gateway` 后就绪恢复为 200，数据库容器不受影响。
- 依赖安装报告一个 low severity audit 项，未以强制升级方式处理；上线前另行评估。
- 磁盘仍约 12GB 可用、使用率 98%，后续构建仍需留意。

**回退：** 停止本次 `kady-gateway` 容器即可停止入口；数据库保持独立运行。旧 Gateway 容器在失败修复时已替换，未保留生产版本或用户登录会话。

## 步骤 4：配置 Workbench 登录（临时 HTTP 试点配置完成，HTTPS 与浏览器回调待验收）

已使用本机既有 Workbench 配置的非公开字段写入服务器，不在本文记录 client secret、私钥或完整授权 URL。

| 配置 | 已确认值 |
|---|---|
| issuer | `https://workbench-test.deepexios.cn` |
| client ID | `DeepexiScience` |
| scopes | `openid profile` |
| 产品与退出环境 | `DeepexiScience` / `test` |
| 对外入口 | `http://10.201.0.117:13000` |
| OIDC 回调 | `http://10.201.0.117:13000/auth/callback` |
| 退出完成回调 | `http://10.201.0.117:13000/auth/logout-complete` |

**端口选择：** 服务器的 `3000` 已由既有 Grafana 监听，不能停止或替换；`8080` 已用于 Gateway。因此本次前端统一入口选择 `13000`。本机检查时 `13000` 无监听，前端容器尚未启动。

**实际执行与验证：** OIDC 和 `publicOrigin` 已写入 `deploy/runtime/gateway.config.json`，文件为容器用户只读。Workbench 网络访问正常，`GET /auth/login-url` 返回 200；生成的授权地址指向 Workbench `/oauth2/authorize`，使用 `response_type=code`、`client_id=DeepexiScience`、`scope=openid profile`、PKCE S256，并包含一次性 state 和 nonce；`redirect_uri` 为上面确认的 13000 回调。

**生产模式阻断：** 将容器切回 `NODE_ENV=production` 时，Gateway 正确拒绝 `publicOrigin must use HTTPS` 并退出。因此当前容器恢复为显式 `kady.deployment=http-pilot-only` 标签和 `NODE_ENV=development`。**HTTP 临时试点仅用于内网联调，不是生产验收通过。**真实上线需提供 HTTPS 域名、证书和入口代理，并在生产模式下重新验证。

**待完成的登录验收：** 必须在 Workbench 逐字登记上述 OIDC 回调和退出完成回调。前端容器启动后，从 `http://10.201.0.117:13000` 完成浏览器登录、回跳项目空间和退出；仅有授权 URL 生成成功不等于浏览器登录验收通过。

## 步骤 5：部署共享前端与每用户 Agent（待确认）

Next.js、Gateway 和每个 Agent Server 都使用容器运行。每个 Agent 使用独立持久卷、身份配置和私有 Service，不通过宿主机递增端口作为生产方案。镜像必须提供 Agent 所需的 HTTPS 服务证书，Gateway 才能按当前注册表契约连接。前端将绑定 `13000`，其同源 `/auth/*` 和 `/api/kady/*` 请求转发到 Gateway。

### 步骤 5A：共享前端容器（已完成构建与转发验证）

新增 `web/Dockerfile` 和 `web/.dockerignore`，使用多阶段构建：Node 22 安装依赖、设置 `NEXT_PUBLIC_ADK_API_URL=/api/kady` 构建生产 Next.js，再以非 root `node` 用户运行 `server.mjs`。构建上下文不包含 `node_modules`、本地环境文件或 Gateway 配置。

```sh
docker build -f /home/zym/ai-scientist/web/Dockerfile \
  -t kady-web:6159134 /home/zym/ai-scientist

docker run -d \
  --name kady-web \
  --network kady-gateway \
  --restart unless-stopped \
  -p 13000:3000 \
  -e KADY_WEB_USE_GATEWAY=1 \
  -e KADY_GATEWAY_HOST=kady-gateway \
  -e KADY_GATEWAY_PORT=8080 \
  kady-web:6159134
```

```text
镜像 ID：sha256:26f4459e18422441a5f60287236793aeee7cd7bf4bf34e284584dba08952517a
容器用户：node
容器监听：0.0.0.0:3000（已通过 /proc/net/tcp 确认）
宿主机入口：0.0.0.0:13000 → 容器 3000
前端构建：生产编译、TypeScript 和静态页面生成成功
```

验收：`GET http://127.0.0.1:13000/` 返回 200 和完整页面；同源 `/auth/login-url` 经 Gateway 返回 200 并生成 Workbench 授权地址。`/api/kady/projects` 当前返回 Gateway 404，因为内部令牌和 Agent 路由尚未配置；这不是把前端转发误判为后端连接失败，也不代表项目列表验收通过。

构建期间依赖审计报告 `8 low / 17 moderate / 9 high / 2 critical` 项，未使用强制升级改变依赖；上线前必须单独审计。构建后磁盘余量约 `8.8GB`、使用率 99%，后续 Agent 镜像构建前需先评估空间，禁止擅自清理无关镜像或数据。

### 步骤 5B：每用户 Agent（代码开发中，尚未部署）

已确认采用首次登录成功后按需创建，而不是为所有用户预建 Agent，也不是 Docker HTTP Agent。每位用户使用独立 StatefulSet（一个 Pod）、Service、PVC 和身份配置。Provider 复用已有归属，不重复创建；Gateway 只在登录成功后触发创建，等待私有 HTTPS `/health` 就绪后才登记路由。

本地正在完成 Agent HTTPS 镜像、Kubernetes API 客户端、内部 CA 签发及按需 Provider 的实现和测试。Kubernetes API 凭据与 Agent 内部 CA 使用独立配置；CA 私钥仅由 Gateway Provider 持有，Pod 只拿自己的叶子证书。下一步为“构建 Agent HTTPS 镜像并检查磁盘和镜像信息”，尚未获得执行确认，也未在 117 服务器构建或部署。当前页面可以打开，但项目列表尚不能通过真实集群验收。

2026-12-01 本地验证结果：Gateway 类型检查及 27 项单元测试通过；Agent 类型检查、HTTPS 2 项、错路由与密钥轮换 3 项测试通过。覆盖首次创建、同用户并发幂等、双用户独立资源、他人资源拒绝复用、内部 CA 证书和未就绪不登记路由。尚未构建 Agent 镜像，未在真实集群创建资源。

部署前额外确认的边界：Docker 默认无法解析 Kubernetes `*.svc` 地址。Gateway 与 Agent 分处 Docker/Kubernetes 时，须在启用 Provider 前单独确认并实测网络打通方案；优先将 Gateway 迁入集群，保留前端 13000 入口。不得改为公网 NodePort 或把 Agent 内部通信降为 HTTP。

下一步需确认的 5B-1：只同步经过本地验证的相关代码并在 117 构建 Agent HTTPS 镜像，检查磁盘余量、镜像体积和摘要；不创建 Kubernetes Agent、不触发登录、不修改现有容器或集群资源。镜像构建可能下载 Node/Python 依赖，当前磁盘余量有限，失败时保留现场并报告，不擅自清理无关镜像或数据。

## 当前待办

- [x] 步骤 2：独立 PostgreSQL 容器与数据卷。
- [x] 步骤 3：Gateway 镜像、探针和独立重启（临时探针模式；生产 OIDC 待步骤 4）。
- [ ] 步骤 4：OIDC 临时 HTTP 配置和授权 URL 已验证；HTTPS、回调登记和浏览器登录退出待验收。
- [x] 步骤 5A：共享前端镜像、13000 入口和同源认证转发。
- [ ] 步骤 5B：两个试点用户的 Agent、持久化与 Gateway 路由。
- [ ] 验证用户隔离、文件上传下载、SSE 断线恢复、Pod 重建与注销。
- [ ] 记录镜像版本、备份位置、升级与回退结果。
