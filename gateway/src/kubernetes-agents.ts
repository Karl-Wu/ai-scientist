import { RegistryError, type AgentRegistry } from "./registry.ts";
import { assertKubernetesSuccess, kubernetesClient, type KubernetesObject, type KubernetesRequest } from "./kubernetes.ts";
import { issueAgentCertificate, waitForAgentReady, type AgentCertificateAuthority } from "./agent-certificates.ts";

interface KubernetesAgentConfig {
  namespace: string;
  image: string;
  storageClass: string;
  storageSize: string;
  gatewayNamespace: string;
  agentIssuer: string;
  allowedOrigins?: string;
  allowedHosts?: string;
  certificateAuthority: AgentCertificateAuthority;
}

interface KubernetesApiConfig {
  apiUrl?: string;
  apiTokenFile: string;
  apiCaFile: string;
}

type KubernetesManagerConfig = KubernetesAgentConfig & KubernetesApiConfig;

export class KubernetesAgentManager {
  private readonly operations = new Map<string, Promise<void>>();
  private readonly registry: AgentRegistry;
  private readonly config: KubernetesManagerConfig;
  private readonly publicKeys: string;
  private readonly request: KubernetesRequest;
  private readonly waitReady: (endpoint: URL, ca: string) => Promise<void>;
  constructor(registry: AgentRegistry, config: KubernetesManagerConfig, publicKeys: string, request: KubernetesRequest,
    waitReady: (endpoint: URL, ca: string) => Promise<void> = (endpoint, ca) => waitForAgentReady(endpoint, ca)) {
    this.registry = registry;
    this.config = config;
    this.publicKeys = publicKeys;
    this.request = request;
    this.waitReady = waitReady;
  }

  static fromEnvironment(registry: AgentRegistry, config: Omit<KubernetesManagerConfig, "certificateAuthority">, publicKeys: string,
    authority: AgentCertificateAuthority, allowedOrigins?: string, allowedHosts?: string) {
    return new KubernetesAgentManager(registry, { ...config, allowedOrigins, allowedHosts, certificateAuthority: authority }, publicKeys, kubernetesClient(config));
  }

  ensure(userId: string): Promise<void> {
    const active = this.operations.get(userId);
    if (active) return active;
    const operation = this.provision(userId).finally(() => this.operations.delete(userId));
    this.operations.set(userId, operation);
    return operation;
  }

  private async provision(userId: string): Promise<void> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) throw new Error("Invalid internal user ID");
    try {
      const registered = await this.registry.resolve(userId);
      await this.waitReady(registered.endpoint, this.config.certificateAuthority.certificatePem);
      return;
    } catch (error) {
      if (!(error instanceof RegistryError) || error.code !== "agent_not_registered") throw error;
    }
    const agentId = `agent-${userId.replaceAll("-", "").slice(0, 12)}`;
    const response = await this.request("GET", this.resourcePath("statefulsets", agentId));
    if (response.status === 200) {
      const owner = response.body.metadata.labels?.["kady.example.com/owner"];
      if (owner !== userId) throw new Error("An existing Agent name belongs to another user");
      await this.waitReady(new URL(`https://${agentId}.${this.config.namespace}.svc:8000`), this.config.certificateAuthority.certificatePem);
      await this.register(agentId, userId);
      return;
    }
    if (response.status !== 404) assertKubernetesSuccess(response);
    const tls = issueAgentCertificate(this.config.certificateAuthority, `${agentId}.${this.config.namespace}.svc`);
    const publicKeys = JSON.parse(this.publicKeys) as { keys?: unknown };
    for (const resource of resources(agentId, userId, this.config, publicKeys, tls)) {
      await this.apply(resource);
    }
    await this.waitReady(new URL(`https://${agentId}.${this.config.namespace}.svc:8000`), this.config.certificateAuthority.certificatePem);
    await this.register(agentId, userId);
  }

  private resourcePath(resource: string, name?: string) {
    const base = resource === "statefulsets" ? `/apis/apps/v1/namespaces/${this.config.namespace}/statefulsets`
      : resource === "networkpolicies" ? `/apis/networking.k8s.io/v1/namespaces/${this.config.namespace}/networkpolicies`
        : `/api/v1/namespaces/${this.config.namespace}/${resource}`;
    return name ? `${base}/${name}` : base;
  }

  private async apply(resource: KubernetesObject) {
    const kind = resource.kind === "StatefulSet" ? "statefulsets"
      : resource.kind === "Service" ? "services"
        : resource.kind === "PersistentVolumeClaim" ? "persistentvolumeclaims"
          : resource.kind === "NetworkPolicy" ? "networkpolicies" : "secrets";
    const name = resource.metadata.name;
    const path = this.resourcePath(kind, name);
    const existing = await this.request("GET", path);
    if (existing.status === 200) {
      if (existing.body.metadata.labels?.["kady.example.com/owner"] !== resource.metadata.labels?.["kady.example.com/owner"]) {
        throw new Error(`Existing ${resource.kind} ${name} belongs to another user`);
      }
      if (resource.kind === "Secret") return;
      if (resource.kind === "PersistentVolumeClaim") return;
      resource.metadata.resourceVersion = existing.body.metadata.resourceVersion;
      assertKubernetesSuccess(await this.request("PUT", path, resource));
      return;
    }
    if (existing.status !== 404) assertKubernetesSuccess(existing);
    try {
      assertKubernetesSuccess(await this.request("POST", this.resourcePath(kind), resource));
    } catch (error) {
      if (resource.kind === "Secret") {
        const retry = await this.request("GET", path);
        if (retry.status === 200 && retry.body.metadata.labels?.["kady.example.com/owner"] !== resource.metadata.labels?.["kady.example.com/owner"]) {
          throw new Error(`Existing Secret ${name} belongs to another user`);
        }
      }
      const retry = await this.request("GET", path);
      if (retry.status !== 200) throw error;
    }
  }

  private async register(agentId: string, userId: string) {
    const deploymentRef = { cluster: "in-cluster", namespace: this.config.namespace, service: agentId, port: 8000 };
    await this.registry.register({ agentId, userId, provider: "kubernetes", deploymentRef,
      endpoint: `https://${agentId}.${this.config.namespace}.svc:8000` });
  }
}

function labels(agentId: string, userId: string) {
  return { "app.kubernetes.io/name": "kady-agent", "kady.example.com/instance": agentId, "kady.example.com/owner": userId };
}

function resources(agentId: string, userId: string, config: KubernetesAgentConfig, publicKeys: { keys?: unknown }, tls: { cert: string; key: string }): KubernetesObject[] {
  const ownerLabels = labels(agentId, userId);
  return [
    { apiVersion: "v1", kind: "Secret", metadata: { name: `${agentId}-tls`, namespace: config.namespace, labels: ownerLabels },
      ...{ type: "kubernetes.io/tls", data: { "tls.crt": Buffer.from(tls.cert).toString("base64"), "tls.key": Buffer.from(tls.key).toString("base64") } } },
    { apiVersion: "v1", kind: "Secret", metadata: { name: `${agentId}-gateway-public-keys`, namespace: config.namespace, labels: ownerLabels },
      ...{ stringData: { "public-keys.json": JSON.stringify(publicKeys) } } },
    { apiVersion: "v1", kind: "PersistentVolumeClaim", metadata: { name: `${agentId}-data`, namespace: config.namespace, labels: ownerLabels },
      spec: { accessModes: ["ReadWriteOnce"], storageClassName: config.storageClass, resources: { requests: { storage: config.storageSize } } } },
    { apiVersion: "v1", kind: "Service", metadata: { name: agentId, namespace: config.namespace, labels: ownerLabels },
      spec: { type: "ClusterIP", selector: { "kady.example.com/instance": agentId }, ports: [{ name: "https", port: 8000, targetPort: "https" }] } },
    { apiVersion: "apps/v1", kind: "StatefulSet", metadata: { name: agentId, namespace: config.namespace, labels: ownerLabels },
      spec: {
        replicas: 1, serviceName: agentId, podManagementPolicy: "OrderedReady", updateStrategy: { type: "OnDelete" },
        selector: { matchLabels: { "app.kubernetes.io/name": "kady-agent", "kady.example.com/instance": agentId } },
        template: {
          metadata: { labels: ownerLabels },
          spec: {
            automountServiceAccountToken: false,
            securityContext: { runAsNonRoot: true, runAsUser: 1000, runAsGroup: 1000, fsGroup: 1000, seccompProfile: { type: "RuntimeDefault" } },
            containers: [{ name: "agent", image: config.image, imagePullPolicy: config.image.includes("@sha256:") ? "Always" : "IfNotPresent", ports: [{ name: "https", containerPort: 8000 }],
              env: [
                { name: "KADY_HOST", value: "0.0.0.0" }, { name: "KADY_PORT", value: "8000" },
                { name: "KADY_AGENT_ID", value: agentId }, { name: "KADY_OWNER_USER_ID", value: userId },
                { name: "KADY_GATEWAY_ISSUER", value: config.agentIssuer },
                { name: "KADY_ALLOWED_ORIGINS", value: config.allowedOrigins ?? "http://localhost:3000" },
                { name: "KADY_ALLOWED_HOSTS", value: `${agentId},${agentId}.${config.namespace}.svc${config.allowedHosts ? `,${config.allowedHosts}` : ""}` },
                { name: "KADY_PROJECTS_ROOT", value: "/data/projects" }, { name: "KADY_PI_AGENT_DIR", value: "/data/pi-agent" },
                { name: "KADY_ENV_FILE", value: "/data/config/.env" },
                { name: "KADY_TLS_CERT_FILE", value: "/var/run/kady/tls/tls.crt" },
                { name: "KADY_TLS_KEY_FILE", value: "/var/run/kady/tls/tls.key" },
                { name: "KADY_GATEWAY_PUBLIC_KEYS", valueFrom: { secretKeyRef: { name: `${agentId}-gateway-public-keys`, key: "public-keys.json" } } },
              ],
              volumeMounts: [{ name: "data", mountPath: "/data" }, { name: "tls", mountPath: "/var/run/kady/tls", readOnly: true },
                { name: "tmp", mountPath: "/tmp/kady" }],
              readinessProbe: { httpGet: { path: "/health", port: "https", scheme: "HTTPS" }, initialDelaySeconds: 5, periodSeconds: 5, timeoutSeconds: 3, failureThreshold: 12 },
              livenessProbe: { httpGet: { path: "/health", port: "https", scheme: "HTTPS" }, initialDelaySeconds: 15, periodSeconds: 10, timeoutSeconds: 3, failureThreshold: 3 },
              resources: { requests: { cpu: "500m", memory: "1Gi" }, limits: { cpu: "2", memory: "4Gi" } },
              securityContext: { allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } },
            }],
            volumes: [{ name: "data", persistentVolumeClaim: { claimName: `${agentId}-data` } },
              { name: "tls", secret: { secretName: `${agentId}-tls`, defaultMode: 256 } },
              { name: "tmp", emptyDir: {} }],
          },
        },
      } },
    { apiVersion: "networking.k8s.io/v1", kind: "NetworkPolicy", metadata: { name: `${agentId}-private`, namespace: config.namespace },
      spec: {
        podSelector: { matchLabels: { "app.kubernetes.io/name": "kady-agent", "kady.example.com/instance": agentId } },
        policyTypes: ["Ingress", "Egress"],
        ingress: [{ from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": config.gatewayNamespace } }, podSelector: { matchLabels: { "app.kubernetes.io/name": "kady-gateway" } } }], ports: [{ port: 8000, protocol: "TCP" }] },
          { ports: [{ port: 8000, protocol: "TCP" }] }],
        egress: [{ to: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } }, podSelector: { matchLabels: { "k8s-app": "kube-dns" } } }], ports: [{ port: 53, protocol: "UDP" }, { port: 53, protocol: "TCP" }] },
          { to: [{ ipBlock: { cidr: "0.0.0.0/0", except: ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"] } }], ports: [{ port: 443, protocol: "TCP" }] }],
      } },
  ];
}
