# Agent Gateway Kubernetes 部署手册

## 1. 适用范围与部署结果

本文说明当前实现的 Kubernetes 部署流程，以 `10.201.0.117` 试点环境为例。生产部署应替换域名、镜像、存储、数据库地址和 Workbench 配置，并启用 HTTPS。

最终组件：

| 组件 | 部署方式 | 访问地址 |
|---|---|---|
| Web | K8s Deployment + NodePort | `http://10.201.0.117:31300` |
| Gateway | K8s Deployment + ClusterIP | `kady-gateway.kady-system.svc:8080` |
| 每用户 Agent | 登录后创建 StatefulSet + ClusterIP + PVC | `https://<agent-id>.kady-agents.svc:8000` |
| PostgreSQL | 当前保留 Docker | `10.201.0.117:55432`，K8s 内为 `kady-gateway-postgres.kady-system.svc:5432` |

当前试点使用 HTTP 和单副本 Web/Gateway。不要用本手册把当前环境直接认定为生产可用。

## 2. 前置条件

- 仓库 `gateway` 分支，目标提交经本机测试、提交并推送后，再由服务器 `git pull --ff-only origin gateway` 获取。
- 可访问的 K8s 集群、镜像仓库、Workbench OIDC 和 PostgreSQL。
- `kubectl`、`docker`、Node 22 和 OpenSSL。CentOS 7 宿主机 Node 无法运行时，在已有含 Node/OpenSSL 的镜像内执行准备脚本，不升级宿主机系统库。
- 当前存储类为 `managed-nfs-storage`，每个用户默认申请 20Gi。
- 当前 Web NodePort 为 `31300`；NodePort 不能使用 `13000`，因为集群合法范围为 `30000-40000`。
- 不指定节点，不容忍 disk-pressure，不驱逐其他工作负载。调度器根据实际资源和节点选择 Pod。

镜像固定到提交或 digest，避免 `latest` 和同名 tag 的缓存歧义。当前已验证的试点镜像：

```text
Gateway: deploy.deepexi.com/onefastdata/kady-gateway:9ac7239
Web:     deploy.deepexi.com/onefastdata/kady-web:6159134
Agent:   deploy.deepexi.com/onefastdata/kady-agent@sha256:baba1abc92452182dffab3211c079f05f002bc7a59bb38156d8207a609120142
```

更新 Agent 代码后，不应继续沿用上述摘要。必须重新构建、启动验证、推送并记录新的 digest。

## 3. 配置与密钥

实际配置保存在服务器受限目录 `deploy/runtime/`，不能提交到 Git，也不能在日志、命令输出或文档中展示密码、OIDC Secret、Cookie、私钥或模型凭证。

初始 Gateway 配置文件为 `deploy/runtime/gateway.config.json`，包含 PostgreSQL、Workbench OIDC 和公开入口。敏感字段使用实际部署凭据填写，示例中的占位值不可直接使用：

```json
{
  "databaseUrl": "postgresql://<user>:<password>@<postgres-host>:<port>/<database>",
  "databaseSchema": "kady_gateway",
  "host": "0.0.0.0",
  "port": 8080,
  "publicOrigin": "http://10.201.0.117:31300",
  "oidc": {
    "issuer": "https://workbench-test.deepexios.cn",
    "clientId": "DeepexiScience",
    "scopes": "openid profile",
    "productCode": "DeepexiScience",
    "environment": "test"
  }
}
```

当前 Workbench 客户端为公共客户端 + PKCE，无需配置 client secret。生产必须使用 HTTPS `publicOrigin` 和 OIDC issuer；当前 HTTP 试点在 Gateway 中显式使用 `NODE_ENV=development`，不是生产模式。

首次且仅首次准备 K8s 配置：

```sh
cd /home/zym/ai-scientist

docker run --rm --user root --entrypoint node \
  -v /home/zym/ai-scientist/deploy:/workspace/deploy \
  -w /workspace/deploy/kubernetes \
  <包含 Node 22 与 OpenSSL 的 Agent 镜像> prepare-provider.mjs

chmod 600 deploy/runtime/agent-ca.key \
  deploy/runtime/agent-ca.crt \
  deploy/runtime/gateway.kubernetes.config.json
```

脚本读取原始配置，生成内部 CA、ES256 签名私钥/公钥和 `gateway.kubernetes.config.json`。若同名文件已存在会拒绝覆盖，不能用重复执行脚本代替配置更新。

检查配置时只显示非敏感字段。关键约定：

| 字段 | 值/说明 |
|---|---|
| `publicOrigin`、`allowedOrigins` | 必须一致：`http://10.201.0.117:31300` |
| `allowedHosts` | `10.201.0.117` |
| `kubernetes.image` | 已验证 Agent 镜像的不可变 digest |
| `kubernetes.namespace` | `kady-agents` |
| `kubernetes.gatewayNamespace` | `kady-system` |
| `kubernetes.storageClass` | `managed-nfs-storage` |
| `databaseUrl` | 主机为 `kady-gateway-postgres.kady-system.svc`，端口为 `5432` |
| `agentCaFile` | `/app/runtime/agent-ca.crt` |

Workbench 登记以下两个回调，需逐字一致：

```text
http://10.201.0.117:31300/auth/callback
http://10.201.0.117:31300/auth/logout-complete
```

## 4. 部署共享服务

部署清单为 `deploy/kubernetes/gateway.yaml`，包括：

- `kady-system`、`kady-agents` 命名空间。
- Gateway 专用 ServiceAccount、限定于 `kady-agents` 的 Role/RoleBinding。
- PostgreSQL Service 和指向 `10.201.0.117:55432` 的 Endpoints。
- Gateway/Web Deployment、Service、探针和资源限制。
- Web NodePort `31300` 和 Gateway NetworkPolicy。

首次创建命名空间后，再进行服务端预检，避免 dry-run 中依赖尚不存在的命名空间：

```sh
cd /home/zym/ai-scientist
kubectl create namespace kady-system --dry-run=client -o yaml | kubectl apply -f -
kubectl create namespace kady-agents --dry-run=client -o yaml | kubectl apply -f -
kubectl apply --dry-run=server -f deploy/kubernetes/gateway.yaml
```

创建/更新 Secrets。命令不会输出其内容：

```sh
kubectl -n kady-system create secret generic kady-gateway-config \
  --from-file=gateway.config.json=deploy/runtime/gateway.kubernetes.config.json \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl -n kady-system create secret generic kady-gateway-runtime \
  --from-file=agent-ca.key=deploy/runtime/agent-ca.key \
  --from-file=agent-ca.crt=deploy/runtime/agent-ca.crt \
  --dry-run=client -o yaml | kubectl apply -f -

kubectl apply -f deploy/kubernetes/gateway.yaml
kubectl -n kady-system rollout status deployment/kady-gateway --timeout=240s
kubectl -n kady-system rollout status deployment/kady-web --timeout=300s
```

Gateway 以非 root UID 1000 运行。Secret 卷采用 `0444` 挂载权限，源文件保持 root 0600；`0400` 会导致 Gateway 不能读取配置。Agent 的叶子证书只挂载到自己的 Pod，内部 CA 私钥只存在 Gateway Secret。

## 5. 部署后验证

### 5.1 共享服务和权限

```sh
kubectl -n kady-system get pods -o wide
kubectl -n kady-system get svc,endpoints

kubectl auth can-i create statefulsets -n kady-agents \
  --as=system:serviceaccount:kady-system:kady-gateway
kubectl auth can-i create persistentvolumeclaims -n kady-agents \
  --as=system:serviceaccount:kady-system:kady-gateway
kubectl auth can-i create statefulsets -n kady-system \
  --as=system:serviceaccount:kady-system:kady-gateway
```

前两项必须为 `yes`，第三项必须为 `no`。Gateway 只能按名称 GET/CREATE/UPDATE Agent 资源，不能枚举或删除 StatefulSet。当前不支持自动删除计算实例。

```sh
curl -f http://10.201.0.117:31300/
curl -f http://10.201.0.117:31300/auth/login-url
```

从 Gateway Pod 内验证 `/livez` 为 200、`/readyz` 为 200。`/auth/login-url` 的授权地址必须指向 Workbench，回调为 31300；不能把授权地址或完整登录回调复制到公开文档。

### 5.2 首个用户登录

访问 `http://10.201.0.117:31300` 完成真实 Workbench 登录。此时才创建用户资源：

```sh
kubectl -n kady-agents get pods,statefulsets,services,pvc -o wide
```

通过标准：Pod 为 `1/1 Running`、PVC 为 `Bound`、Service 为 ClusterIP、容器没有宿主机端口。Gateway 必须以内部 CA 访问 `https://<agent-id>.kady-agents.svc:8000/health` 并获得 200，浏览器最终显示该用户的项目空间。

新用户使用的 Origin 来自 Gateway 配置，不再默认 `localhost:3000`。若出现 `origin_not_allowed`，检查该 Agent StatefulSet 的 `KADY_ALLOWED_ORIGINS` 是否等于公开入口。

## 6. 更新配置、镜像和 Agent

### 6.1 修改 Gateway 配置

在 `deploy/runtime/gateway.kubernetes.config.json` 中只修改需要的字段，再更新 `kady-gateway-config` Secret 并执行：

```sh
kubectl -n kady-system rollout restart deployment/kady-gateway
kubectl -n kady-system rollout status deployment/kady-gateway --timeout=180s
```

不要重新执行准备脚本来覆盖密钥。已有 Agent 的 Origin 等 Pod 配置不会随 Gateway 配置自动改变，必须另行更新其 StatefulSet 并删除旧 Pod。

### 6.2 发布新的 Agent 镜像

```sh
docker build -f server/Dockerfile \
  -t deploy.deepexi.com/onefastdata/kady-agent:<version> .
docker push deploy.deepexi.com/onefastdata/kady-agent:<version>
```

用正式 `tsx` 运行链进行启动/导入检查，记录推送返回的 manifest digest。将 `gateway.kubernetes.config.json` 的 `kubernetes.image` 改为新 digest，更新 Secret 并滚动 Gateway。这只影响**未来新建 Agent**。

### 6.3 升级已有 Agent

先确认当前没有必须保留的活跃 Run 或后台任务。当前没有自动排空功能，不能承诺无中断升级。

```sh
kubectl -n kady-agents set image statefulset/<agent-id> \
  agent=deploy.deepexi.com/onefastdata/kady-agent@sha256:<new-digest>
kubectl -n kady-agents patch statefulset <agent-id> --type=json \
  -p='[{"op":"replace","path":"/spec/template/spec/containers/0/imagePullPolicy","value":"Always"}]'
kubectl -n kady-agents delete pod <agent-id>-0
kubectl -n kady-agents wait --for=condition=ready pod/<agent-id>-0 --timeout=300s
```

`OnDelete` 不能使用 `kubectl rollout status statefulset/...` 验收。删除 Pod 后 StatefulSet 自动重建，原 Service、PVC、归属和对话存储保留。不要用两个 Pod 同时挂载并写入同一用户状态。

仅删除 Pod 而不修改镜像，可验证原持久卷恢复；修改镜像再删除 Pod，才是升级。

## 7. 故障定位

| 现象 | 常见原因 | 检查方向 |
|---|---|---|
| Pod `Pending` | CPU/内存预留不足、节点污点或存储未就绪 | `kubectl describe pod`；不要擅自指定节点或驱逐其他负载 |
| `ImagePullBackOff` | 镜像未推送、仓库权限或 digest 错误 | 核对远端 manifest、镜像名和拉取事件 |
| Gateway 启动时报配置文件不可读 | Secret 卷权限为 0400 | 核对挂载权限 0444、非 root UID 和 Secret 键名 |
| 回调 `agent_provisioning_failed` | Agent 资源创建失败或 HTTPS 未就绪 | 看 Gateway 日志及用户资源；保留 PVC，修复后重新登录 |
| Agent 启动缺 `web/src/lib/*.ts` | 镜像缺少共享源码 | 确认 Dockerfile 复制 `web/src/lib/`，并重新构建、实际启动验证 |
| `listProjects 403` / `origin_not_allowed` | Agent 的允许来源与公开入口不一致 | 修正该 Agent 的 `KADY_ALLOWED_ORIGINS`，删除 Pod 重建 |
| `/readyz` 503，`/livez` 200 | PostgreSQL 不可达或查询失败 | 检查数据库、Service/Endpoints、网络与凭据；不重建用户 Pod |

不要为排障把 Agent 改成公网 NodePort、去掉 HTTPS、关闭验签或把主站 Cookie 转发给 Agent。

## 8. 回退、备份与验收边界

- Gateway 或 Web 回退：恢复上一组兼容的镜像和配置，再滚动对应 Deployment。数据库和用户 PVC 保留。
- Agent 回退：停止新任务，恢复该 StatefulSet 的旧 digest，删除旧 Pod，等待新 Pod 就绪。新旧进程不能同时写用户状态。
- 数据库回退需先确认迁移兼容性；当前没有自动回滚迁移功能。
- 数据恢复和备份尚待实际演练。不能仅以 PVC `Bound` 或 Pod 就绪宣称恢复验收通过。
- 当前 Flannel VXLAN 不执行 NetworkPolicy。生产多租户前必须引入可执行策略的网络组件并实际验证 A/B 网络隔离。
- 真实文件上传下载、模型 SSE、断线恢复、Pod 重建后的完整用户配置和退出流程，仍需逐项验收。

实际执行历史、故障与验证结果见 [117 部署实施记录](deployment-centos7-docker.md)。

