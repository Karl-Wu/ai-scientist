# Kady Helm 部署

本目录是完整、自包含的部署包。部署只需要 `helm/kady` Chart 和对应环境 values，不依赖 `deploy/` 或其他目录的配置、脚本、CA 文件。参考项目采用 Chart 与环境 values 分离，本实现保持相同结构。

## 环境配置

`helm/test/values.yaml` 包含 test 环境的全部业务参数。复制为 `helm/prod/values.yaml` 或新的环境文件后修改：

| 配置 | 内容 |
|---|---|
| `database.host`、`database.port` | Gateway 可直接访问的 PostgreSQL 地址和端口，不经过额外代理或 Service |
| `database` 其他字段 | PostgreSQL 用户、密码、数据库名和 schema |
| `oidc` | Workbench issuer、clientId、可选 clientSecret、scopes、产品编码及环境 |
| `gateway.publicOrigin` | 用户访问入口；必须与 OIDC 回调地址一致 |
| `gateway.nodeEnv` | 生产为 `production`，要求 HTTPS 公开入口 |
| `gateway.image`、`web.image` | 镜像仓库、版本、拉取策略，均已显式写入 test values |
| `gateway.initialize` | 初始化镜像仓库、版本和拉取策略，以及 Agent 镜像、StorageClass 和每用户 PVC 大小 |
| `agentsNamespace` | 用户 Agent 的命名空间，默认 `kady-agents` |
| `web.service` | NodePort 端口，或改为 ClusterIP 后接入 Ingress |
| `networkPolicy.enabled` | 仅在实际 CNI 支持且已验收后开启 |

共享服务的命名空间由 Helm 命令的 `--namespace` 决定。首次部署需要管理员创建目标命名空间和 Agent 命名空间，但不需要创建任何业务 ConfigMap 或手工准备证书。

Chart 从普通 YAML 字段生成 Gateway JSON，不再需要 `deploy/runtime/gateway.config.json` 或 `--set-file`。数据库密码和 OIDC 配置都进入 ConfigMap，CA 和 Agent 签名密钥由 Helm 初始化任务生成后也进入 ConfigMap。ConfigMap 和 Helm release **不加密**，应限制集群读取权限并保护环境 values。

## 一键部署

先创建命名空间：

```sh
kubectl create namespace kady-system --dry-run=client -o yaml | kubectl apply -f -
kubectl create namespace kady-agents --dry-run=client -o yaml | kubectl apply -f -
```

在仓库根目录执行：

```sh
helm upgrade --install kady ./helm/kady \
  --namespace kady-system \
  --values ./helm/test/values.yaml \
  --wait --timeout 5m
```

首次安装时，前置初始化 Job 自动生成内部 CA、ES256 签名密钥、Agent Provider 配置并更新 Gateway ConfigMap。Gateway 的初始化容器等待 CA 和配置完成后才启动。后续升级前置任务读取现有 ConfigMap，仅在缺少 CA 时生成；不会重置现有密钥。

不需要手工执行 `prepare-provider.mjs`；它内置在 Chart 中，由初始化 Job 调用。初始化任务只能读取和更新指定 Gateway ConfigMap，不能管理用户 Agent 或其他资源。

**已有旧清单部署必须先迁移 Secret。** 早期部署把配置和 CA 保存在 `kady-gateway-config`、`kady-gateway-runtime` 两个 Secret 中，而当前 Chart 使用 ConfigMap。首次使用 Helm 前，先把 Secret 内原来的 `gateway.config.json`、`agent-ca.crt`、`agent-ca.key` 完整复制到 `helm/<环境>/values.yaml` 的 `gateway.config`、`gateway.caCertificate`、`gateway.caPrivateKey`，保留原有签名密钥和 CA；不要交给初始化任务重新生成。迁移过程不要把内容写入日志或提交到公开仓库。后续升级可移除 values 中的 CA 字段，Chart 会从现有 ConfigMap 复用。

## 部署内容

| 资源 | 默认名称 | 用途 |
|---|---|---|
| Deployment / Service | `kady-web` | 共享 Next.js 页面，默认 NodePort 31300 |
| Deployment / Service | `kady-gateway` | OIDC、会话、授权及 API/SSE 代理 |
| ConfigMap | `kady-gateway` | 完整 JSON、内部 CA 证书及私钥 |
| ConfigMap | `kady-web` | Web 到 Gateway 的集群内连接配置 |
| ServiceAccount、Role、RoleBinding | `kady-gateway`、`kady-agent-provider` | 在 `kady-agents` 创建和更新用户资源 |
| Job | `kady-initializer` | 首次生成配置和 CA |

修改 values 后再次执行同一 `helm upgrade --install` 命令，ConfigMap 校验和变化会触发 Gateway 滚动。Agent 镜像的修改只影响未来新建用户，已有 Agent 升级遵循 `docs/kubernetes-deployment.md`。

## 用户 Agent

Gateway 登录后为每个内部用户创建 `agent-<用户UUID前12位>` 资源，并带 `kady.example.com/owner=<完整用户UUID>` 标签：

- 单副本 StatefulSet，`OnDelete` 更新策略，HTTPS Agent 镜像。
- 独立 ClusterIP Service 与 `<agent-id>-data` PVC，挂载 `/data`。
- 用户专属叶子证书 Secret 和 Gateway 公钥 Secret；Agent 不挂载 ServiceAccount token。
- `KADY_ALLOWED_ORIGINS` 取自主站公开入口，Host 包含私有 Service DNS 和公网 Host。

用户资源由 `gateway/src/kubernetes-agents.ts` 动态生成，不需要静态 Agent YAML。Provider 当前不自动排空、停止或删除实例。

## 验证与回退

```sh
helm lint ./helm/kady -f ./helm/test/values.yaml
helm -n kady-system status kady
kubectl -n kady-system get pods,svc,configmap,job
kubectl -n kady-system rollout status deployment/kady-gateway
kubectl -n kady-system rollout status deployment/kady-web
kubectl auth can-i create statefulsets -n kady-agents \
  --as=system:serviceaccount:kady-system:kady-gateway
kubectl auth can-i create statefulsets -n kady-system \
  --as=system:serviceaccount:kady-system:kady-gateway
```

第一个权限查询应为 `yes`，第二个为 `no`。浏览器访问 values 中的公开入口，验证 Workbench 登录、Agent 自动创建和项目列表。

回退：

```sh
helm -n kady-system history kady
helm -n kady-system rollback kady <revision> --wait --timeout 5m
```

`helm uninstall kady -n kady-system` 不删除 PostgreSQL 或 `kady-agents` 中已有 Agent/PVC。回退也不自动回滚数据库迁移或已升级的 Agent。

前置初始化的 ServiceAccount、Role 和 RoleBinding 会在下次执行前由 Helm 替换。失败安装留下的命名空间若仍包含同名前置资源，重新安装前需清理这些测试资源，或删除已确认不再需要的命名空间。

当前 test 示例为 HTTP 单副本试点；Flannel VXLAN 不执行 NetworkPolicy，不能据此宣称生产隔离已通过。
