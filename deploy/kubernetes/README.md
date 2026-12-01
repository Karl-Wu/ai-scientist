# Kubernetes 私有 Agent 模板

本目录是 E1 的声明式部署模板，不代表已在真实集群验收，也不会自动创建、重启或删除实例。`agent-template.yaml` 是完整模板；`agent-a.yaml` 和 `agent-b.yaml` 由 `node render-agents.mjs` 从同一模板生成，保留完整的探针、资源限制和 egress 配置。修改部署定义时只改模板，并重新运行该命令。

## 渲染与前置条件

- 每位用户使用独立 `AGENT_ID`、`OWNER_USER_ID` 和 `${AGENT_ID}-data` PVC。两个 Agent 可以都监听容器端口 8000；Gateway 通过 `https://${AGENT_ID}.${NAMESPACE}.svc:8000` 访问，不向用户暴露端口。
- 镜像必须包含 Agent Server 运行依赖。容器以 `KADY_HOST=0.0.0.0` 启动，并启用 HTTPS；证书私钥仅存放在该 Agent 的 `${AGENT_ID}-tls` Secret，证书 SAN 必须包含其 Service DNS。Gateway 使用自己的 `agentCaFile` 验证该证书。当前本地 Agent 只使用 HTTP，不能把这些模板直接应用到未提供 HTTPS 的进程。
- 为每个 Agent 创建 `${AGENT_ID}-gateway-public-keys` Secret，`public-keys.json` 仅含公钥 JWKS。Gateway 签名私钥放在独立的 Gateway Secret，绝不能写入 Agent Secret。
- Gateway 配置挂载为 `/app/config/gateway.config.json`，Dockerfile 默认通过 `GATEWAY_CONFIG_FILE` 读取；该文件的 `host` 必须为 `0.0.0.0`，不要再维护第二份环境配置。OIDC、数据库 URL、内部 CA 和公网 Origin 由部署方提供，示例不包含真实凭证。
- 集群网络插件必须实际执行 NetworkPolicy，并核实 DNS 标签、服务网段和出口规则。模板默认拒绝用户间访问；生产应按组织批准的模型、软件包和科研服务进一步限制公网出口，而不是依赖示例的公网 443 放行。
- 共享 Web App 构建时设置 `NEXT_PUBLIC_ADK_API_URL=/api/kady`。入口仅将 `/auth/*`、`/api/kady/*` 转给 Gateway，将页面请求交给 Next.js；不要让公网直接路由到 Agent Service。

## 单写者与密钥轮换

每个 StatefulSet 固定一个副本。升级前阻止新的 Run 和后台任务，等待已有任务完成或明确可恢复，再执行滚动替换；不得让两个 Agent 版本同时写同一个用户卷。`ReadWriteOnce` 不等于跨节点强制单写，必须结合调度、排空和实际存储语义验收。

轮换 Gateway 签名密钥时，先给所有 Agent 追加新公钥并完成单写者重启，确认旧密钥仍可用；再切换 Gateway 的私钥和 `kid`，验证两个用户的新请求；最后移除旧公钥。Gateway 可以独立滚动重启，PostgreSQL 中的登录会话仍有效；`/readyz` 在数据库不可用时返回 503，入口不应向未就绪副本发送业务流量，`/livez` 不依赖数据库。

## 验收边界

模板渲染后使用 `kubectl apply --dry-run=server` 和集群策略检查器验证；必须实际验证 A/B 的 PVC、Service、Service DNS、证书 SAN、身份标签和 NetworkPolicy 选择器均不同。当前仓库没有可直接部署的 Agent HTTPS 镜像，也未执行真实集群部署；E1 完成仅表示模板已交付，E3/F1/F3 仍是必要的上线验收。
