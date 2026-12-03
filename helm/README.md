# Kady Helm 部署

`helm/kady` 是自包含 Chart，环境参数放在 `helm/<环境>/values.yaml`。部署不依赖 `deploy/`、外部脚本、本机证书文件或其他 Helm 包。

## 配置与凭据

复制 `helm/test/values.yaml` 为新环境文件，按环境修改：

| 配置 | 内容 |
|---|---|
| `database` | PostgreSQL 地址、端口、用户、数据库名和 schema；**不支持 `password` 字段** |
| `oidc` | Workbench issuer、clientId、scopes、产品编码及环境；**不支持 `clientSecret` 字段** |
| `gateway.credentialsSecret` | 部署方预建的凭据 Secret 名称 |
| `gateway.publicOrigin` | 用户访问入口；必须与 OIDC 回调地址一致 |
| `gateway.nodeEnv` | 生产为 `production`，要求 HTTPS 公开入口 |
| `gateway.image`、`web.image` | 镜像仓库、版本和拉取策略 |
| `gateway.initialize` | 初始化镜像，以及新用户的 Agent 镜像、StorageClass 和 PVC 大小 |
| `gateway.runtimeSecret` | 可选：由部署方管理的 CA/签名 Secret；为空时由 Chart 初始化 |
| `agentsNamespace` | 用户 Agent 的命名空间，默认 `kady-agents` |
| `web.service` | NodePort 端口，或改为 ClusterIP 后接入 Ingress |
| `networkPolicy` | CNI 支持时启用，并配置 DNS 和实际 Kubernetes API 出站 |

ConfigMap 只保存非敏感 JSON。数据库密码、OIDC 客户端密钥通过 `secretKeyRef` 注入环境变量，不写进 ConfigMap、values 或 Helm release。内部 CA 私钥和 Gateway 签名私钥保存在独立的 `kady-gateway-runtime` Secret，运行时 ServiceAccount 只能 GET 这一个 Secret，不能列出或读取其他 Secret。初始化任务也只能 GET/UPDATE 这一个指定 Secret。

Kubernetes Secret 默认只是 Base64 编码。生产仍应启用 API Server 静态加密、最小化 RBAC，并限制节点和 etcd 备份访问。

**历史密码处置：** 旧版环境 values 曾包含数据库凭据。相关凭据视为已泄露，必须先在 PostgreSQL 轮换，再用新值更新下面的凭据 Secret。不要在 PR、日志或提交说明中粘贴旧值或新值。清理 Git 历史需要单独的仓库维护流程，并协调所有克隆和引用；普通修复提交不会删除历史中的值。

### 创建数据库/OIDC Secret

在受控管理终端执行，密码不要直接写进 shell 历史：

```sh
read -rsp 'PostgreSQL password: ' DB_PASSWORD; echo
kubectl -n kady-system create secret generic kady-test-credentials \
  --from-literal=database-password="$DB_PASSWORD"
unset DB_PASSWORD
```

使用 confidential OIDC client 时，额外传入 `--from-literal=oidc-client-secret="$OIDC_CLIENT_SECRET"`。公共 PKCE 客户端不需要该项。将 `helm/test/values.yaml` 中的 `gateway.credentialsSecret` 保持为 `kady-test-credentials`，其他环境使用各自的 Secret 名称。

### 已有部署迁移

保留原来的签名密钥和 CA；重新生成会使已注册 Agent 拒绝新令牌或证书。旧 Secret 中的完整配置需要先拆出 `agentToken`，写入新的 `gateway.secrets.json`，不能直接把它当新格式挂载。以下命令只重写原 `kady-gateway-runtime` 的三个数据字段，保留其名称和 UID；先确认该 Secret 没有被其他工作负载使用，并使用不会输出文件内容的管理终端：

```sh
kubectl -n kady-system get secret kady-gateway-config \
  -o jsonpath='{.data.gateway\.config\.json}' | base64 -d > /root/kady-old-config.json
node -e 'const fs=require("node:fs"); const old=JSON.parse(fs.readFileSync("/root/kady-old-config.json")); if (!old.agentToken) throw new Error("Missing agentToken"); fs.writeFileSync("/root/gateway.secrets.json", JSON.stringify({agentToken:old.agentToken}), {mode:0o600})'
kubectl -n kady-system get secret kady-gateway-runtime \
  -o jsonpath='{.data.agent-ca\.crt}' | base64 -d > /root/agent-ca.crt
kubectl -n kady-system get secret kady-gateway-runtime \
  -o jsonpath='{.data.agent-ca\.key}' | base64 -d > /root/agent-ca.key
chmod 600 /root/kady-old-config.json /root/agent-ca.crt /root/agent-ca.key
kubectl -n kady-system get secret kady-gateway-runtime -o yaml > /root/kady-runtime-secret.yaml
node -e 'const fs=require("node:fs"); const file="/root/kady-runtime-secret.yaml"; const text=fs.readFileSync(file,"utf8"); const marker="data:\n"; const at=text.indexOf(marker); if(at<0) throw new Error("Missing data"); const resource=text.slice(0,at+marker.length); const keys={"agent-ca.crt":"/root/agent-ca.crt","agent-ca.key":"/root/agent-ca.key","gateway.secrets.json":"/root/gateway.secrets.json"}; const data=Object.entries(keys).map(([key,path])=>`  ${key}: ${fs.readFileSync(path).toString("base64")}`).join("\n"); fs.writeFileSync(file,`${resource}${data}\n`,{mode:0o600})'
kubectl -n kady-system replace -f /root/kady-runtime-secret.yaml
rm -f /root/kady-old-config.json /root/gateway.secrets.json /root/agent-ca.crt /root/agent-ca.key
```

在环境 values 中设置 `gateway.runtimeSecret: kady-gateway-runtime`，明确标记为外部管理，Chart 不再生成或修改它。若旧私钥在 ConfigMap 中，先提取到上述 Secret；升级验收后移除旧 ConfigMap 的敏感字段及旧配置 Secret，轮换已暴露的数据库密码。不要在集群中保留任何主体可读取的重复私钥副本。

## 一键部署

管理员先创建命名空间和上述凭据 Secret：

```sh
kubectl create namespace kady-system --dry-run=client -o yaml | kubectl apply -f -
kubectl create namespace kady-agents --dry-run=client -o yaml | kubectl apply -f -
helm upgrade --install kady ./helm/kady \
  --namespace kady-system \
  --values ./helm/test/values.yaml \
  --wait --timeout 5m
```

首次安装的前置 Job 自动生成内部 CA 和 ES256 签名材料，写入专用运行时 Secret。Gateway 初始化容器等待该 Secret 完整后启动。后续升级复用已有 Secret，不会重置密钥，不需要手动执行 `prepare-provider.mjs`。

## 网络策略

启用前先确认 CNI 实际执行 NetworkPolicy。Flannel VXLAN 本身不执行策略，不能据此通过多租户隔离验收。

```yaml
networkPolicy:
  enabled: true
  dnsNamespace: kube-system
  dnsPodLabels: { k8s-app: kube-dns }
  kubernetesApi:
    cidr: 10.201.0.117/32  # 示例：替换为集群实际 API Server IP/CIDR
    port: 6443
```

Gateway 的 API 出站在启用策略时必须显式配置。Agent 的策略只接受 Gateway Pod 的 8000/TCP 连接，不再包含任意来源的端口放行。若配置了 `kubernetesApi`，Agent 也可按相同 CIDR/端口访问 API，但 Agent 默认不挂载 ServiceAccount token。

在支持策略的集群中验证：Gateway 冷启动成功、首次登录能创建 Agent；Gateway 能访问 Agent `/health`；普通测试 Pod 无法连接 Agent；两个用户的 Agent 不能互相访问。测试应使用独立命名空间和测试用户，不能通过关闭策略来规避失败。

## 用户资源与证书续期

首次登录后为每个内部用户创建单副本 StatefulSet、ClusterIP Service、PVC、TLS Secret、公钥 Secret 和 NetworkPolicy。策略先于工作负载创建；每次开通/重试都会先核对并补齐资源，确认 HTTPS 健康后才注册路由。已有 Agent 的镜像不会被补齐流程降级。

叶证书有效期 90 天，剩余不超过 30 天、已过期、SAN 错误或签名 CA 不匹配时自动续签。Gateway 更新 TLS Secret 后删除该用户的旧 Pod，由单副本 StatefulSet 重建并加载新证书；健康检查比对证书指纹后才恢复注册。PVC 保留，续期期间短暂中断活跃 Run。需要 `pods: delete` 权限。

## 资源与验证

| 资源 | 默认名称 | 用途 |
|---|---|---|
| Deployment / Service | `kady-web` | 共享 Next.js 页面 |
| Deployment / Service | `kady-gateway` | OIDC、会话、授权及 API/SSE 代理 |
| ConfigMap | `kady-gateway` | 非敏感 JSON |
| Secret | 部署方指定 | 数据库和可选 OIDC 凭据 |
| Secret | `kady-gateway-runtime` | CA 与签名材料 |
| ServiceAccount、Role、RoleBinding | `kady-gateway`、`kady-agent-provider` | 受限配置读取和用户资源管理 |
| Job | `kady-initializer` | 首次生成签名材料与 CA |

```sh
helm lint ./helm/kady -f ./helm/test/values.yaml
kubectl -n kady-system get pods,svc,configmap,job
kubectl -n kady-system rollout status deployment/kady-gateway
kubectl -n kady-system rollout status deployment/kady-web
kubectl auth can-i get secret/kady-gateway-runtime -n kady-system \
  --as=system:serviceaccount:kady-system:kady-gateway
kubectl auth can-i list secrets -n kady-system \
  --as=system:serviceaccount:kady-system:kady-gateway
```

第一个权限查询应为 `yes`，第二个为 `no`。再验证 Workbench 登录、Agent 自动创建、项目列表、文件上传下载、SSE 和断线恢复。`helm uninstall` 不删除 PostgreSQL 或 `kady-agents` 中已有 Agent/PVC；回退也不自动回滚数据库迁移或 Agent 镜像。
