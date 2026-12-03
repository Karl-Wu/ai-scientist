# CentOS 7 多用户容器部署记录

状态：部署进行中。本文记录实际操作，不把计划或模板检查写成已通过的部署验收。每个执行步骤须经部署负责人确认后执行，并在完成后补记结果。

## 目标与边界

- 目标服务器：`10.201.0.117`，项目目录 `/home/zym/ai-scientist`。
- 代码分支：`gateway`，当前基线提交 `6c3c6c3`；5B-1 另含一处待提交的 Dockerfile 构建修复。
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

### 步骤 2A：PostgreSQL 外部访问端口（已完成）

部署负责人确认存在外部访问需求并指定宿主机端口 `55432`。原数据库容器只使用容器网络，无公网映射；本次使用原 `deploy/runtime/postgres.env` 和 `kady-gateway-postgres-data` 重建，仅新增 `55432:5432`，数据库账号、密码、数据卷、网络及容器名均未改变。

```sh
docker stop kady-gateway-postgres
docker rename kady-gateway-postgres kady-gateway-postgres-pre-port-55432
docker run -d \
  --name kady-gateway-postgres \
  --network kady-gateway \
  --restart unless-stopped \
  --env-file /home/zym/ai-scientist/deploy/runtime/postgres.env \
  -p 55432:5432 \
  -v kady-gateway-postgres-data:/var/lib/postgresql/data \
  postgres:17
```

验收：新容器为 `Up`，`pg_isready` 通过；使用原应用账号登录正常；Docker 映射为 `0.0.0.0:55432` 和 `[::]:55432`；从开发机到 `10.201.0.117:55432` 的 TCP 测试通过；Gateway `/readyz` 恢复 200。此时独立库用户数为 0，与此前未登录的实际状态一致。没有读取、打印或写入密码。

外部连接地址为 `10.201.0.117:55432`，数据库名 `kady_gateway`，用户 `kady_gateway`，密码从受限部署凭据获取。这是明文 PostgreSQL 监听端口，若跨越不可信网络，必须另行启用 TLS/VPN/来源白名单；不能因端口更换而视为安全加固。

回退容器 `kady-gateway-postgres-pre-port-55432` 当前为 `Exited (0)`，只保留作回退，不删除。恢复原容器将撤销端口映射，需先停止新容器，再恢复名称并启动旧容器；两份容器不能同时以同一容器名运行。数据卷应始终只有单一 PostgreSQL 写入者。

## 步骤 4：配置 Workbench 登录（临时 HTTP 试点配置完成，HTTPS 与浏览器回调待验收）

已使用本机既有 Workbench 配置的非公开字段写入服务器，不在本文记录 client secret、私钥或完整授权 URL。

| 配置 | 已确认值 |
|---|---|
| issuer | `https://workbench-test.deepexios.cn` |
| client ID | `DeepexiScience` |
| scopes | `openid profile` |
| 产品与退出环境 | `DeepexiScience` / `test` |
| 对外入口 | `http://10.201.0.117:31300` |
| OIDC 回调 | `http://10.201.0.117:31300/auth/callback` |
| 退出完成回调 | `http://10.201.0.117:31300/auth/logout-complete` |

**端口选择：** 服务器的 `3000` 已由既有 Grafana 监听，不能停止或替换；`8080` 已用于 Gateway。Docker 阶段曾使用 `13000`；迁入 K8s 后，因 NodePort 的合法范围为 `30000-40000`，统一部署负责人确认改用 `31300`，不再让 13000 作为入口。

**实际执行与验证：** OIDC 和 `publicOrigin` 已写入 `deploy/runtime/gateway.config.json`，文件为容器用户只读。Workbench 网络访问正常，`GET /auth/login-url` 返回 200；生成的授权地址指向 Workbench `/oauth2/authorize`，使用 `response_type=code`、`client_id=DeepexiScience`、`scope=openid profile`、PKCE S256，并包含一次性 state 和 nonce；`redirect_uri` 为上面确认的 31300 回调。

**生产模式阻断：** 将容器切回 `NODE_ENV=production` 时，Gateway 正确拒绝 `publicOrigin must use HTTPS` 并退出。因此当前容器恢复为显式 `kady.deployment=http-pilot-only` 标签和 `NODE_ENV=development`。**HTTP 临时试点仅用于内网联调，不是生产验收通过。**真实上线需提供 HTTPS 域名、证书和入口代理，并在生产模式下重新验证。

**待完成的登录验收：** 必须在 Workbench 逐字登记上述 OIDC 回调和退出完成回调。从 `http://10.201.0.117:31300` 完成浏览器登录、回跳项目空间和退出；仅有授权 URL 生成成功不等于浏览器登录验收通过。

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

### 步骤 5B-1：构建 Agent HTTPS 镜像（镜像构建与依赖检查已完成）

已确认执行本步骤：只同步经过本地验证的相关代码并在 117 构建 Agent HTTPS 镜像，检查磁盘余量、镜像体积和摘要；不创建 Kubernetes Agent、不触发登录、不修改现有容器或集群资源。失败时保留现场并报告，不擅自清理无关镜像或数据。

相关实现已提交为 `6c3c6c3`（`feat: provision private Kubernetes Agents after login`）。首次推送因本地到 GitHub 的连接被重置而失败，未改变提交；重试同一提交成功，远端 `gateway` 已更新。

服务器原 `git pull` 因 `/opt/rh/rh-git227` 缺少 `libcurl-httpd24.so.4` 未能执行。随后由部署负责人手动在服务器完成 `git pull`，只读核验结果：HEAD 为 `6c3c6c3`，仅 `deploy/runtime/` 为原有未跟踪凭据目录，构建前磁盘约 11GB 可用、使用率 98%。没有升级宿主机运行库。

中断前曾向 `/home/zym/ai-scientist-6c3c6c3.tar.gz` 上传一个约 60MB 的本地提交归档。由于服务器已正确拉取，该归档不参与构建；经部署负责人确认，已由部署负责人删除。实际构建命令：

```sh
docker build -f server/Dockerfile -t kady-agent:6c3c6c3 .
```

构建期间 Docker 只新增镜像层，未运行 Agent 容器，未调用 Kubernetes API。外部 Debian 与 uv 镜像依赖下载明显偏慢；以最终退出状态和镜像检查为准，不把构建过程当作完成验收。

首次构建未生成目标镜像：系统依赖已安装，但 `npm ci` 的 `postinstall` 需要 `scripts/patch-subagents.mjs`，依赖层此前只复制了 `package.json` 和 lockfile，报 `Cannot find module /app/server/scripts/patch-subagents.mjs`。修复为在 `npm ci` 前复制该单个固定脚本，并保留启动时的幂等补丁校验。系统依赖层已由构建缓存保留，不清理任何无关数据。修复后须重建并实际启动验收；当前 5B-1 不能标为完成。

**最终结果：** 部署负责人使用上述修复后的 `server/Dockerfile` 在 117 手动重建成功。服务器 HEAD 为 `6c3c6c3`，`server/Dockerfile` 中该复制修复显示为本地未提交改动，原有 `deploy/runtime/` 保持未跟踪且未读取其中秘密。

```text
镜像：kady-agent:6c3c6c3
镜像 ID：sha256:9f0b982de9b422ae12aa0ce9922c3e70e142b3064660f14839c862f364ef96cd
镜像大小：1,176,745,577 bytes（约 1.18GB）
创建时间：2026-12-01T14:56:52+08:00
容器用户：node（非 root）
Node：v22.23.5；Python：3.11.2；uv：0.9.30
默认监听：KADY_HOST=0.0.0.0，KADY_PORT=8000
默认用户目录：/data/projects、/data/pi-agent、/data/config/.env
启动链：patch-subagents.mjs 幂等校验后启动 Agent
```

只启动过无状态、自动退出的临时检查容器，用于运行 `node --version`、`uv --version`、`python3 --version`；未启动长期 Agent 服务、未挂用户卷、未创建 Kubernetes Agent 或调用 Provider。镜像构建及依赖检查通过，不代表 HTTPS 服务证书、持久化、集群调度或登录路由已验收。

磁盘最终约 30GB 可用、使用率 94%；该释放量包含部署负责人自行完成的操作，本文不将其归因于本次构建。集群为 containerd CRI，而 Agent 镜像位于 Docker；117、91 两节点带有既存 disk-pressure NoSchedule 污点，92 无此污点。因此，部署前必须先确定调度与镜像分发策略，不能假定 Docker 镜像可被任意节点上的 K8s Pod 直接使用。

### 步骤 5B-2：准备调度、镜像分发与 Provider 凭据（清单已编写，尚未应用）

拟先完成只读预检，再生成仅供审查的清单：项目命名空间 `kady-system`、`kady-agents`（若不存在则新建）；Gateway 的受限 ServiceAccount、Role、RoleBinding；允许登录后创建 Agent 的 Secrets、PVC、Service、StatefulSet、NetworkPolicy 和 Pod 读取权限；每个用户独立 PVC 与单 Pod  StatefulSet。Gateway 优先迁入集群以解析 `*.svc`，共享前端仍保留 13000 入口，数据库保留现有独立 Docker 容器。

镜像采用可审计的固定版本，不以 `latest` 或启动时拉取代替。具体镜像分发与调度节点选择以预检结果为准；不得自动容忍节点 disk-pressure，不得驱逐其他工作负载、修改既有节点标签或清理无关镜像。正式启用前需用无副作用/临时对象验证 RBAC 和 Service HTTPS，并明确回退仅撤销本项目新增对象，数据库和用户卷默认保留。

**只读预检结果：** `kady-system`、`kady-agents` 均不存在；Kubernetes v1.25.13 使用 containerd 1.6.23。现有 Flannel 是 `vxlan` 后端，配置只包含 `--ip-masq --kube-subnet-mgr`，不是 NetworkPolicy 执行器；因此声明 NetworkPolicy 不能视为已通过隔离验收。CoreDNS 为 `10.100.0.2`，Service Pod 网段为 `10.200.0.0/16`，NFS provisioner 使用 `10.201.0.117:/data/nfs`。117、91 有既存 disk-pressure NoSchedule 污点；92 无此污点、约 47GB 可用。Pod 固定使用 92，不容忍磁盘压力。

现有 `deploy.deepexi.com` registry 可从 117 和 92 访问；未输出或记录其凭据。已推送提交 `6c3c6c3` 包含按需 Provider；本步骤另补齐 Agent 的来源/Host 校验、StatefulSet `Recreate` 单写者策略和 Gateway K8s 清单。`prepare-provider.mjs` 仅在现场生成内部 CA、ES256 令牌和 K8s 配置，若同名凭据已存在则拒绝覆盖。秘密只进入受限 Secret，不写 Git 或文档。

**待确认的实际操作：**

1. 推送 Agent 和 Gateway 镜像，记录远端 manifest 摘要。实际 registry 不允许使用不存在的 `kady` 项目，首次 Agent 推送返回 `unauthorized: project not found`；未创建或修改 registry 项目，改用已有 `onefastdata` 下的 `kady-agent`、`kady-gateway`、`kady-web` 仓库。Agent 已推送，manifest 摘要 `sha256:f9cb4057b463cc4345afe145e8b50eefd97d875b38d5efb8324787188c3105eb`。
2. 在 117 创建本地 `deploy/runtime/agent-ca.*`、Gateway 签名密钥及 `gateway.kubernetes.config.json`，再由受限 Secret 挂载。Agent 只拿叶子证书和公钥，CA 私钥留在 Gateway。
3. 仅创建上述两个命名空间、ServiceAccount、`kady-agents` 的 Role/RoleBinding、Gateway Deployment/Service/NetworkPolicy、PostgreSQL Service/Endpoints。不创建任何用户 Agent/PVC，直至真实用户登录。
4. PostgreSQL 容器不重启、不改端口；在 `DOCKER-USER` 增加一条仅 `-s 10.200.0.0/16 -d <postgres-container-ip>/32 -p tcp --dport 5432 -j ACCEPT` 的规则，供 K8s Gateway 访问既有容器数据库。该规则在本机防火墙变化后需复核并纳入持久化，不能将它当作 NetworkPolicy 的替代。
5. 保留 Docker Gateway 与前端，先验证新 Gateway 探针、数据库、OIDC、RBAC；仅在成功后将前端 `KADY_GATEWAY_HOST` 改为 `kady-gateway.kady-system.svc`。如失败，前端继续指向原 Docker Gateway。

网络策略的声明已部署不等于执行。正式多用户验收前必须证明实际隔离，或引入能执行 NetworkPolicy 的 CNI/策略组件；在此之前最多作为受控内网联调，不能报告 F1 租户网络隔离通过。

### 步骤 5C：前端与 Gateway 迁入 K8s（清单已调整，待确认应用）

已确认前端与 Gateway 都进入 Kubernetes，PostgreSQL 暂留 Docker。数据库走 `kady-gateway-postgres.kady-system.svc:5432`，其手工 Endpoint 指向 `10.201.0.117:55432`，使用步骤 2A 已验收的端口。无需再改 PostgreSQL 容器。

前端使用 `deploy.deepexi.com/onefastdata/kady-web:6159134`，K8s Service 使用 `NodePort 31300`。因 Docker 前端暂占 13000，先部署新 Pod，在集群内检查页面和同源认证转发；确认可回退后，再停止旧 `kady-web` 容器，将 K8s Web Service 的 NodePort 改为 `13000` 以接管原入口。回退时先把 NodePort 恢复为 31300，再启动旧 Docker `kady-web`。

公网 Origin 和 Workbench 回调统一为 `http://10.201.0.117:31300`。浏览器旧 Cookie 按主机而非端口隔离，不会仅因端口切换而自动失效；必须在修改 Gateway 配置后重新验证登录和退出。此入口仍是 HTTP 临时试点，不是生产 HTTPS 验收。

Gateway 使用 `deploy.deepexi.com/onefastdata/kady-gateway:e8858b3` 和单副本 `Recreate`，配置与内部 CA/签名密钥以受限 Secret 注入。只有新 Gateway 的存活/就绪、数据库、OIDC 及 RBAC 都通过后才切换。旧 Docker Gateway 暂不停止，避免登录入口不可用。

**2026-12-01 应用前代码校验：** 已确认先复核并提交本步骤，再构建新 Gateway 镜像，不把此前未包含 Provider Host/Origin 修正的镜像冒充为最终版本。Gateway 27 项单元测试及 TypeScript 类型检查通过；随后补充 Host、监听和单写者策略断言，6 项 Kubernetes Agent 测试及类型检查再次通过。Agent 的允许 Host 始终包含自身短 Service 名和完整 Service DNS，可选追加公网 Host；探针入站规则与逐用户模板保持一致。Git 提交只纳入 Gateway、Agent Dockerfile、部署清单和本文档，不纳入 `deploy/runtime/`、OIDC HTML 草稿或 `start-logged.mjs`。测试通过不等于真实集群部署通过。

**下一步需单独确认：** 将本次校验改动提交并推送到 `gateway`；同步至 117 后构建并推送该提交对应的 Gateway 镜像，必要时重建相同版本的 Web 镜像。随后另行确认生成现场凭据和应用 Kubernetes 清单；在此之前不创建命名空间、Secret、用户 Agent 或 PVC，不切换现有前端与 Gateway。

**提交与镜像构建结果（已完成，未应用清单）：** 已提交并推送 `e8858b3`（`feat: add Kubernetes Gateway deployment manifests`）。由于服务器 Git 元数据仍为 `6c3c6c3` 且包含相同本地修改，本次用该提交的归档同步源文件，不强行重置或丢弃服务器文件；`deploy/runtime/` 未进入归档、未被覆盖或读取。随后只构建并推送 Gateway，未启动容器、未修改运行中服务。

```text
镜像：deploy.deepexi.com/onefastdata/kady-gateway:e8858b3
本地镜像 ID：sha256:a07c8394e993ddb182576414032294b8c20ba64eb3cc07383ee1e01a4e653516
远端 manifest 摘要：sha256:5e546eb252ccf692cc4c2e1d863a07709e858f47ac5190bad53c53c3ca1ccd91
依赖审计：1 个 low severity 项，未强制升级改变依赖。
Web：继续沿用已验收的 deploy.deepexi.com/onefastdata/kady-web:6159134，本次无需重建。
```

首次远端核对命令因本地 PowerShell 引号展开在构建前失败；修正后还因 `git diff --quiet` 预期的“服务器源码与 HEAD 不同”而停止。确认改动与已提交内容一致后才执行构建。没有因这些失败清理数据或重启服务。传输用临时归档尚待单独清理确认。

**下一步需单独确认：** 在 117 执行 `node deploy/kubernetes/prepare-provider.mjs` 生成新的内部 CA、Gateway 签名密钥及 K8s 配置；只在同名文件已存在时拒绝覆盖，不打印或提交任何秘密。随后创建仅限本项目的 Secrets 并应用 `deploy/kubernetes/gateway.yaml` 中的命名空间、RBAC、Gateway、Web、NodePort 31300 与 PostgreSQL Service/Endpoints。此步骤仍不创建用户 Agent 或 PVC，不停止 Docker Web/Gateway、不切换 13000。

**首次应用结果与调度调整：** 宿主机 Node 因 CentOS 7 的 glibc/libstdc++ 版本不足无法运行生成脚本，Gateway 镜像也不含 OpenSSL。改用含 Node 和 OpenSSL 的 Agent 镜像执行同一生成脚本，凭据已写入受限 `deploy/runtime/`，未输出秘密。完成两个命名空间创建后，清单通过服务端预检；已创建 Gateway 配置和运行时 Secrets，以及 Gateway、Web、RBAC、数据库 Service/Endpoints 和 NetworkPolicy。没有创建用户 Agent 或 PVC，也没有停止或切换现有 Docker 服务。

首次等待 Gateway 可用超时：92 节点的 16 核已预留 15.95 核（99%），仅约 50m 剩余，而 Gateway/Web 各申请 100m，所以两个 Pod 均 Pending；117、91 的既存 disk-pressure 污点不被容忍。没有抢占、驱逐或修改其他工作负载。部署负责人明确要求不要指定机器，因此移除 Gateway 和 Web 的 `nodeSelector`，由调度器选择可用节点；Agent 模板本来就没有固定节点。保留原 CPU/内存申请与限制，不添加磁盘压力容忍。继续观察自动调度结果，尚不能称为部署验收通过。

**自动调度后的两项启动故障：** Gateway 已调度并能拉取 `e8858b3`，但 Secret 的 `defaultMode: 0400` 使非 root 容器用户不能读取 `/app/config/gateway.config.json`，因此 CrashLoopBackOff。Kubernetes Secret 卷不支持 `fsGroup` 改变该文件所有权；将两个 Secret 卷的挂载模式改为 `0444`，源文件仍为 root 0600，Gateway 以非 root 用户运行。Web 则因 `onefastdata/kady-web:6159134` 尚未推送而 ImagePullBackOff；需推送已验收的本地同名镜像后重试。这两步不改变 13000、不触发用户 Agent，也不暴露数据库或认证秘密。

**Gateway 与 Web 的集群内验收（已通过，尚未切换入口）：** 推送已验收的本地 Web 镜像后，远端 manifest 摘要为 `sha256:75cfdc084193c9fbbebd36b0aa0ff669dd30f3eeed994f9edb924411cf4bbbf6`。两个 Deployment 完成滚动，均 `1/1 Running`，由调度器放在 92；清单不再有节点绑定。Gateway `/livez`、`/readyz` 均为 200，数据库通过手工 Endpoint `10.201.0.117:55432` 连接成功。ServiceAccount 可在 `kady-agents` 创建 StatefulSet 和 PVC，不能在 `kady-system` 创建 StatefulSet。`http://10.201.0.117:31300/` 返回 200；其 `/auth/login-url` 经集群 Gateway 返回 Workbench 授权地址，客户端为 `DeepexiScience`，PKCE 为 S256，回调仍为 `http://10.201.0.117:13000/auth/callback`。

`kady-agents` 当前没有任何 Pod、StatefulSet、Service 或 PVC，符合“登录后按需创建”。旧 Docker `kady-gateway`、`kady-gateway-postgres` 保持运行。首次尝试把 NodePort 改为 13000 被集群拒绝（合法范围 30000–40000）；旧 Docker `kady-web` 已停止以保留回退。部署负责人随后明确改用 31300 作为唯一入口，不再回切 13000。

**31300 入口配置（待执行）：** 使用受限凭据在现有 `gateway.kubernetes.config.json` 中仅将 `publicOrigin`、`allowedOrigins` 的端口从 13000 改为 31300，重新生成同名 Gateway 配置 Secret 并滚动 Gateway；签名密钥、内部 CA、数据库、Kubernetes Provider 均不重新生成。然后验证 31300 页面和 OIDC 回调均为新端口，Workbench 需登记新回调及退出完成回调。真实登录将首次创建用户 Agent。

**31300 入口结果（服务侧已完成）：** 已仅修改现有 K8s 配置的公开来源与允许来源，未重新生成签名密钥或内部 CA。Gateway 配置 Secret 已更新并滚动完成，`/livez`、`/readyz` 均为 200，`http://10.201.0.117:31300/` 返回 200。授权地址使用 `client_id=DeepexiScience`，`redirect_uri=http://10.201.0.117:31300/auth/callback`。Docker Web 已停止，Docker Gateway 和 PostgreSQL 继续运行。

请在 Workbench 管理端为该产品登记以下两个新回调（旧的 13000 回调可在验证完成后再移除）：

```text
http://10.201.0.117:31300/auth/callback
http://10.201.0.117:31300/auth/logout-complete
```

随后访问 `http://10.201.0.117:31300`，完成真实 Workbench 登录、项目空间和退出验收。当前浏览器控制不可用，未冒充用户执行登录；首次成功回调会创建该用户的 Agent，需要继续检查其调度、证书、PVC、HTTPS 健康和项目列表。

**首次真实登录的 Provider 修复：** 用户完成 Workbench 授权后，回调返回 `agent_provisioning_failed`。已创建该用户私有 Service、两个身份 Secret 和 20Gi PVC（Bound），但 StatefulSet 和 Agent Pod 尚未创建，也未登记路由。用 Gateway ServiceAccount 对同类 StatefulSet 做 `dryRun=All` 后确认错误：K8s StatefulSet 的 `updateStrategy` 不支持 `Recreate`，只接受 `RollingUpdate` 或 `OnDelete`。改为 `OnDelete`；升级需先等待旧 Pod 删除，再由 StatefulSet 创建新 Pod，避免新旧 Agent 同时写用户状态。Gateway/Web Deployment 的 `Recreate` 是合法配置，不受此问题影响。保留现有用户 PVC 和 Secret，不删除数据；需构建包含此修正的 Gateway 镜像后重试登录。

**恢复过程与 Agent 镜像启动缺陷：** Gateway 修正提交 `9ac7239` 已构建、推送并滚动完成，manifest 摘要 `sha256:59042a4afad6fbfa42f48578b1edc8d7769845613e8bf3548e8c093eb679ff56`。为避免让用户等待重新登录，使用同一受限 ServiceAccount 和渲染后的真实模板补齐该用户缺失的 StatefulSet 与 NetworkPolicy，原 PVC/Service/Secret 不变。模板先经服务端预检，再实际创建；`OnDelete` 不能用 `kubectl rollout status`，因此改用 Pod 就绪状态验收。

Agent 首次实际启动进入 CrashLoopBackOff：镜像只复制了 `server/`，但运行时代码多处导入 `web/src/lib/*.ts`，首个缺失为 `next-experiments.ts`。这证明仅构建镜像和打印版本不足以验收。修复 Dockerfile，将完整 `web/src/lib/` 复制到 `/app/web/src/lib/`；不改前端、不复制配置凭据。随后重建并推送 Agent，Pod 按 `OnDelete` 先删除失败旧 Pod，再启动新 Pod；继续检查 HTTPS 健康，不能预先标记为通过。

**源码同步约定与结果：** 后续统一“本机修改、测试、提交并推送 → 117 执行 `git pull`”，不再单独修改服务器代码。本机 `ce7236f` 最初多次推送失败；确认是本机 GitHub TCP 连接失败后，仅该次 push 使用本机已有 `127.0.0.1:7890` 代理成功。服务器自身 GitHub 网络也不稳定，首次 `git pull` 报 `Empty reply from server`，随后由部署负责人重试成功。服务器 HEAD、本机 HEAD 和远端均为 `ce7236f`，服务器仅有独立未跟踪的 `deploy/runtime/`。

此次同步前，服务器因紧急排障保留部分与提交相同的文件修改；通过已提交归档进行差异核对后，使用容器内 Git 快进至 `9ac7239`。对于 Git 的修改标记拒绝，先保存 `/home/zym/ai-scientist-pre-sync-6c3c6c3.patch`，再对齐到已推送提交；运行时配置目录未被重置。之后不再单独同步源码文件。

**Agent 启动与路由恢复结果（服务侧通过）：** 在同步后的仓库重建并推送 `deploy.deepexi.com/onefastdata/kady-agent:9ac7239`，最终 manifest 摘要为 `sha256:baba1abc92452182dffab3211c079f05f002bc7a59bb38156d8207a609120142`。使用正式 `tsx` 加载链验证共享模块导入成功；Node 原生导入不适用于项目的 TypeScript 参数属性语法。一次 Pod 删除与故障重启竞争，导致短暂继续使用旧镜像；改用不可变 digest 和 `Always` 后再删除 Pod，最终 `agent-9d43d99dd6b0-0` 为 `1/1 Running`，零重启。

Gateway 通过内部 CA 请求 `https://agent-9d43d99dd6b0.kady-agents.svc:8000/health` 得到 200；Pod 没有宿主机端口，日志确认 Gateway 签名鉴权启用。使用现有 `AgentRegistry.register()` 将这个已就绪 Agent 登记给首次登录的同一用户，用户归属、端点及 PVC 未改变。项目列表、浏览器回跳和退出仍需用户刷新或重新登录确认。当前 Provider 新建 Agent 的镜像引用仍为 tag，后续应固定 digest；现有恢复 Pod 已固定 digest。Flannel 仍不执行 NetworkPolicy，租户网络隔离尚未通过验收。

**第二个用户 Agent 的启动失败与统一镜像：** `agent-3538bc3316ac-0` 的 PVC 已 Bound，但 Provider 的现有 K8s 配置仍使用旧 `kady-agent:6c3c6c3`，再次出现同一共享源码缺失。修正 Provider：配置的镜像含 `@sha256:` 时使用 `Always`，避免节点缓存覆盖修复；新的现场准备脚本固定为已实际启动验证的摘要 `sha256:baba1abc…20142`。已有配置文件不自动覆盖，需在本机提交推送、117 `git pull` 后，更新现有 Gateway 配置中的 Agent 镜像，并滚动 Gateway。再更新失败用户的 StatefulSet、删除旧 Pod，保留 PVC 和身份 Secrets，由 Provider 完成 HTTPS 就绪与登记。当前不降低 Agent 资源申请或指定节点。

**实际配置修正结果：** 本机提交并推送 `4f7ca35`（`fix: pin new Agents to the verified image`），7 项 Kubernetes Agent 测试及类型检查通过。117 的系统 Git 因缺少 `libcurl-httpd24.so.4` 无法拉取，改用 Agent 镜像内 Git 执行同样的 `git pull --ff-only origin gateway`，服务器已同步至 `4f7ca35`。不是单独修改业务源码。

现有 `deploy/runtime/gateway.kubernetes.config.json` 的 `kubernetes.image` 已改为上述不可变摘要，Gateway 配置 Secret 已更新并滚动完成；未重新生成或替换签名密钥、内部 CA。失败用户的 StatefulSet 改用同一 digest、`Always`，删除失败 Pod 后重建为 `1/1 Running`、零重启，原 PVC 和身份 Secret 均保留。Gateway 使用该内部 CA 访问第二个用户的私有 HTTPS `/health` 返回 200，随后通过同一 `AgentRegistry` 完成原用户路由登记。两个用户 Agent 当前均就绪，可重新登录 `http://10.201.0.117:31300` 验收各自项目空间。

**项目列表 403 修复（已通过服务接口验证）：** 第二个用户登录后显示 `listProjects 403`，Agent 日志明确为 `origin_not_allowed`。该用户的 StatefulSet 在旧 Gateway 镜像运行期间创建，`KADY_ALLOWED_ORIGINS` 仍为默认值 `http://localhost:3000`；实际 Origin 是 `http://10.201.0.117:31300`。使用受限 ServiceAccount 按已知 Agent 名称逐一 GET/PUT 修正该变量，保持用户、镜像和存储不变；未添加枚举 StatefulSet 的权限。删除第二个用户的旧 Pod 后就绪为 `1/1 Running`。随后用该用户的短期签名令牌经内部 CA 请求 `/settings/defaults` 和 `/projects`，均返回 200；项目列表只有该用户的 `Default`。新 Provider 配置已经带 `allowedOrigins=http://10.201.0.117:31300`，后续新 Agent 不再使用本地默认来源。

**后续新用户仍出现 403 的根因更正：** 2026-12-02 检查发现 `agent-643c949acf89`、`agent-9ddbcc08b985` 的实际来源仍为 `http://localhost:3000`。此前“新用户不会再出现”的结论不成立。配置文件虽然读取了 `allowedOrigins` 和 `allowedHosts`，但 `gateway/src/index.ts` 创建 `KubernetesAgentManager` 时没有把它们传给 Provider，Provider 因此使用 localhost 默认值。修复启动组装参数，并增加覆盖传递路径的回归检查。随后必须构建并部署新 Gateway，更新现有受影响 Agent 的 Origin 并重建其 Pod；只改配置文件无法修复运行中 Provider 的遗漏。

**根因修复与四个 Agent 验证结果：** 本机提交并推送 `0abb144`（`fix: pass public origin to Kubernetes Agent Provider`），将 Gateway 顶层来源和 Host 显式传入 Provider，并新增来源断言。完整测试为 28 项通过、1 项本地 Agent 45 秒启动超时，Kubernetes Agent 测试和类型检查通过；该本地超时需另行调查，不以此掩盖。117 使用容器内 Git 拉取至 `0abb144`，构建并推送新 Gateway，manifest 摘要为 `sha256:9e33a6cef867e2c9b0e5276934c7b00cb579c9f8e3926fc61fac54964c07e988`，Deployment 已滚动完成。

两个受影响 StatefulSet 的 `KADY_ALLOWED_ORIGINS` 已改为 `http://10.201.0.117:31300`，删除旧 Pod 后均就绪，PVC 不变。以各自用户的短期令牌请求私有 HTTPS `/projects`，两个 Agent 均返回 200，各自仅包含 `Default`。运行中的 Provider 已修复，后续新用户将继承公开来源，而非 localhost 默认值。

**全量试点数据重置（2026-12-02，已由部署负责人确认）：** 为重新验证全新用户开通，已停止 Gateway，删除 `kady-agents` 中 4 个 Kady 用户的 StatefulSet、Pod、Service、身份 Secret、NetworkPolicy 和 PVC；同时物理清空 `kady_gateway` 的用户、OIDC 身份、登录会话、Agent 注册与归属、登录/退出事务记录。表结构、迁移记录、OIDC 配置、签名密钥、内部 CA、Gateway/Web 部署及 PostgreSQL 数据卷均保留。

该命名空间没有其他 StatefulSet、Service 或 PVC，删除使用 Kady 专属 `app.kubernetes.io/name=kady-agent` 标签，不涉及集群内其他产品。因存储类的回收策略为 `Retain`，删除 PVC 后继续删除了对应的 4 个 Released PV。此操作不可恢复，原有项目、对话、上传文件、技能、个人默认设置及模型凭证均已清除。Gateway 已恢复为 1 个就绪副本，Pod 内 `/readyz` 返回 200，`kady-agents` 中 Kady 用户资源为 0。下一次登录将创建新的内部用户和空 Agent 存储。

**Helm Chart（2026-12-02，尚未切换部署）：** 新增 `helm/kady` 与 `helm/test/values.yaml`，沿用参考项目的 Chart/环境参数分离方式，保持现有 `kady-web`、`kady-gateway`、PostgreSQL Service/Endpoints 和 Provider RBAC 名称及 Deployment 选择器。按部署负责人确认，完整 Gateway JSON（数据库密码、OIDC 配置和签名材料）与 CA 均通过 `--set-file` 进入 ConfigMap，挂载到 `/app/config/` 和 `/app/runtime/`；ConfigMap 不加密，需保护 Helm release、配置文件和集群读取权限。用户 Agent 的叶子证书及公钥仍由 Provider 创建为 Kubernetes Secret，不属于主站业务配置。

使用 117 的现有配置执行了 Helm lint、完整 template 和 `kubectl apply --dry-run=server`：所有 10 个资源均通过服务端预检，现有 Deployment 的不可变 selector 保持兼容。验证了公开入口不一致会被模板校验拒绝；未运行实际 `helm upgrade`，当前服务仍使用原有清单及 Secret，Gateway 镜像和 Gateway 业务代码未改动。正式上线入口为 `helm/README.md` 中的单条 `helm upgrade --install` 命令。

首次初始化脚本已迁入 `helm/prepare-provider.mjs`，仍生成到受限的 `deploy/runtime/`。旧 `deploy/kubernetes/prepare-provider.mjs` 不再保留；已有配置不重复初始化，117 的现有文件路径和 Helm 安装参数不变。

`deploy/kubernetes/` 中的手工共享服务清单、静态 Agent 模板和模板渲染脚本已按部署负责人确认移除。当前自动 Agent 创建只使用 `gateway/src/kubernetes-agents.ts`，不依赖这些 YAML。Helm Chart、初始化脚本、运行手册保留完整部署路径；历史实施记录中的旧路径只用于还原当时的操作，不再作为现行命令。

**Helm 自动初始化（尚未切换线上部署）：** 新环境不再要求手动执行 `prepare-provider`。初始化源脚本打包在 Chart 内，首次安装创建专用 ServiceAccount、最小 ConfigMap 读写权限和一次性 Job，生成内部 CA、签名密钥及完整 JSON 后更新 Gateway ConfigMap；Gateway 的 init 容器等待 CA 完整后启动。后续升级不重新生成。已有环境使用 `gateway.initialize.enabled=false` 并传入原完整配置和 CA，避免覆盖。生成任务包含 Node 和 OpenSSL，不依赖 CentOS 7 宿主机运行库。

**Helm 包自包含（2026-12-02）：** 按部署负责人确认，数据库、OIDC、公开入口、镜像、存储等配置全部以普通 YAML 字段放在 `helm/test/values.yaml`，初始化源程序也位于 Chart 内。部署只需 Chart 和环境 values，不再引用 `deploy/runtime/`、`--set-file` 或 Helm 目录外文件。首次生成的 CA 和签名密钥写入 ConfigMap，后续升级通过 Helm lookup 复用。真实密码仅写入本地 values，未写入本文档；ConfigMap 与 Helm release 均不加密。

**隔离安装验证：** 在独立命名空间和测试入口完成安装与后续升级，Web/Gateway 均为 `1/1 Running`；`/livez`、`/readyz` 和公开登录入口均返回 200，Agent 命名空间可创建工作负载、共享命名空间不可创建。初始化改为前置 Hook：先创建/更新 Gateway ConfigMap，再按已有 CA 判断是否初始化。已验证签名私钥逐字不变、CA 规范化指纹一致，升级后无残留初始化 Job；原始 PEM 的换行格式变化不改变密钥或证书内容。初始化及等待容器使用含 Node/OpenSSL 的 Agent 镜像，Kubernetes API 请求设置 `NO_PROXY`，避免环境代理误转发。隔离资源已清理，正式 `kady-system` 未切换 Helm release。

**数据库直连简化（2026-12-02）：** 移除 `database.internalServiceName`、`database.internalPort` 与整个 `database.externalEndpoint` 配置。Gateway 首次配置和升级都统一使用 `database.host:database.port`；test 直接连接 `10.201.0.117:55432`，Chart 不再创建数据库 Service/Endpoints。独立命名空间实测 `/readyz` 为 200，且只有 Web/Gateway 两个 Service。保留旧 `externalEndpoint` 时模板会明确报错，避免忽略配置。

## 当前待办

- [x] 步骤 2：独立 PostgreSQL 容器与数据卷。
- [x] 步骤 3：Gateway 镜像、探针和独立重启（临时探针模式；生产 OIDC 待步骤 4）。
- [ ] 步骤 4：OIDC 临时 HTTP 配置和授权 URL 已验证；HTTPS、回调登记和浏览器登录退出待验收。
- [x] 步骤 5A：共享前端镜像、13000 入口和同源认证转发。
- [ ] 步骤 5B：两个试点用户的 Agent、持久化与 Gateway 路由。
- [ ] 验证用户隔离、文件上传下载、SSE 断线恢复、Pod 重建与注销。
- [ ] 记录镜像版本、备份位置、升级与回退结果。
