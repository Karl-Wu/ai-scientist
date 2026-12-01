# Kubernetes 私有 Agent 模板

本目录是 E1 的声明式部署模板，不代表已在真实集群验收，也不会自动创建、重启或删除实例。`agent-template.yaml` 是完整模板；`agent-a.yaml` 和 `agent-b.yaml` 由 `node render-agents.mjs` 从同一模板生成，保留完整的探针、资源限制和 egress 配置。修改部署定义时只改模板，并重新运行该命令。

## 渲染与前置条件

- 每位用户使用独立 `AGENT_ID`、`OWNER_USER_ID` 和 `${AGENT_ID}-data` PVC。两个 Agent 可以都监听容器端口 8000；Gateway 通过 `https://${AGENT_ID}.${NAMESPACE}.svc:8000` 访问，不向用户暴露端口。
- 镜像必须包含 Agent Server 运行依赖。容器以 `KADY_HOST=0.0.0.0` 启动，通过 `KADY_TLS_CERT_FILE` 和 `KADY_TLS_KEY_FILE` 启用 HTTPS；证书私钥仅存放在该 Agent 的 `${AGENT_ID}-tls` Secret，证书 SAN 必须包含其 Service DNS。Gateway 使用自己的 `agentCaFile` 验证该证书。当前本地 Agent 只使用 HTTP，不能把这些模板直接应用到未提供 HTTPS 的进程。

## 登录后按需创建（已在 117 试点部署）

配置 `kubernetes` 后，Gateway 会在 OIDC 身份验证成功后调用 Kubernetes Provider，再为该用户创建或复用一对一的 StatefulSet、Service、PVC、证书 Secret、公钥 Secret 和 NetworkPolicy。Provider 等私有 HTTPS `/health` 可用后才登记实例路由，不会预建所有用户的 Agent。它也作为现有会话首次访问 API 时的补齐入口。

```json
{
  "agentCaFile": "/app/runtime/agent-ca.crt",
  "agentToken": {
    "issuer": "agent-gateway",
    "signingKey": "P-256-private-JWK",
    "publicKeys": "public-JWKS"
  },
  "kubernetes": {
    "namespace": "kady-agents",
    "gatewayNamespace": "kady-system",
    "image": "registry.example.com/kady-agent:replace-with-digest",
    "storageClass": "managed-nfs-storage",
    "storageSize": "20Gi",
    "apiUrl": "https://kubernetes-api.example.com:6443",
    "apiTokenFile": "/app/runtime/kubernetes-token",
    "apiCaFile": "/app/runtime/kubernetes-ca.crt",
    "agentCaCertificateFile": "/app/runtime/agent-ca.crt",
    "agentCaPrivateKeyFile": "/app/runtime/agent-ca.key"
  }
}
```

`apiTokenFile` 和 `apiCaFile` 只用于认证 Kubernetes API；`agentCaCertificateFile` 与 `agentCaPrivateKeyFile` 是 Provider 签发 Agent 服务证书的独立内部 CA。不能把 ServiceAccount token 当作 CA 私钥，也不能把 CA 私钥挂到 Agent Pod。Pod 只得到自己的叶子证书和 Gateway 公钥。外部 Docker Gateway 试点中，API token 使用按命名空间授权的 ServiceAccount 凭据；未来迁入集群后应改用自身的受限 ServiceAccount，模板里的 `automountServiceAccountToken: false` 需随部署方式调整。

当前实现是最小按需 Provider，尚不是完整的独立 worker：它没有生命周期状态机、排空、删除计算或数据清除操作。登录重试和同一用户并发创建会收敛到同一资源名；资源标签用于拒绝误复用其他用户的对象。TLS 证书有效期为 90 天，正式长期运行前仍需补证书轮换与到期告警。仅创建资源和通过单元测试不代表真实 Kubernetes 验收通过。

当前 117 的 Gateway、Web 和 Agent 均运行于 Kubernetes；PostgreSQL 暂留 Docker，通过受控 Service/Endpoints 连接。浏览器入口为 `http://10.201.0.117:31300`，完整部署、升级和回退见 [Kubernetes 部署手册](../../docs/kubernetes-deployment.md)。不得为绕过网络问题把各 Agent 改成公网 NodePort 或回退成明文 HTTP。
- 为每个 Agent 创建 `${AGENT_ID}-gateway-public-keys` Secret，`public-keys.json` 仅含公钥 JWKS。Gateway 签名私钥放在独立的 Gateway Secret，绝不能写入 Agent Secret。
- Gateway 配置挂载为 `/app/config/gateway.config.json`，Dockerfile 默认通过 `GATEWAY_CONFIG_FILE` 读取；该文件的 `host` 必须为 `0.0.0.0`，不要再维护第二份环境配置。OIDC、数据库 URL、内部 CA 和公网 Origin 由部署方提供，示例不包含真实凭证。
- 集群网络插件必须实际执行 NetworkPolicy，并核实 DNS 标签、服务网段和出口规则。模板默认拒绝用户间访问；生产应按组织批准的模型、软件包和科研服务进一步限制公网出口，而不是依赖示例的公网 443 放行。
- 共享 Web App 构建时设置 `NEXT_PUBLIC_ADK_API_URL=/api/kady`。入口仅将 `/auth/*`、`/api/kady/*` 转给 Gateway，将页面请求交给 Next.js；不要让公网直接路由到 Agent Service。

## 单写者与密钥轮换

每个 StatefulSet 固定一个副本，更新策略为 `OnDelete`。升级前阻止新的 Run 和后台任务，等待已有任务完成或明确可恢复，再更新镜像并删除旧 Pod；不得让两个 Agent 版本同时写同一个用户卷。`ReadWriteOnce` 不等于跨节点强制单写，必须结合调度、排空和实际存储语义验收。

轮换 Gateway 签名密钥时，先给所有 Agent 追加新公钥并完成单写者重启，确认旧密钥仍可用；再切换 Gateway 的私钥和 `kid`，验证两个用户的新请求；最后移除旧公钥。Gateway 可以独立滚动重启，PostgreSQL 中的登录会话仍有效；`/readyz` 在数据库不可用时返回 503，入口不应向未就绪副本发送业务流量，`/livez` 不依赖数据库。

## 验收边界

模板渲染后使用 `kubectl apply --dry-run=server` 和集群策略检查器验证；必须实际验证 A/B 的 PVC、Service、Service DNS、证书 SAN、身份标签和 NetworkPolicy 选择器均不同。117 已有真实 Agent HTTPS 镜像和两个试点 Agent，但 Flannel VXLAN 不执行 NetworkPolicy，完整租户隔离、持久化恢复和真实任务仍属 F1–F3 验收。
