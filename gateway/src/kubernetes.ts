import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";

export interface KubernetesObject {
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace?: string; uid?: string; labels?: Record<string, string>; resourceVersion?: string };
  spec?: Record<string, unknown>;
  data?: Record<string, string>;
  stringData?: Record<string, string>;
}

export interface KubernetesResponse {
  status: number;
  body: KubernetesObject & { message?: string; reason?: string };
}

export type KubernetesRequest = (method: string, path: string, body?: KubernetesObject) => Promise<KubernetesResponse>;

export function kubernetesClient(options: { apiUrl?: string; apiTokenFile: string; apiCaFile: string }): KubernetesRequest {
  const token = readFileSync(options.apiTokenFile, "utf8").trim();
  const ca = readFileSync(options.apiCaFile, "utf8");
  const apiUrl = new URL(options.apiUrl ?? "https://kubernetes.default.svc");
  if (apiUrl.protocol !== "https:" || !token) throw new Error("Kubernetes API requires HTTPS and a service-account token");
  return (method, path, body) => new Promise<KubernetesResponse>((resolve, reject) => {
    if (!path.startsWith("/") || path.includes("..")) {
      reject(new Error("Invalid Kubernetes API path"));
      return;
    }
    const payload = body ? Buffer.from(JSON.stringify(body)) : undefined;
    const request = httpsRequest({
      protocol: apiUrl.protocol, hostname: apiUrl.hostname, port: apiUrl.port,
      path: `${apiUrl.pathname.replace(/\/$/, "")}${path}`, method, ca,
      headers: { authorization: `Bearer ${token}`, accept: "application/json",
        ...(payload ? { "content-type": "application/json", "content-length": payload.length } : {}) },
      signal: AbortSignal.timeout(30_000),
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed: KubernetesResponse["body"];
        try { parsed = JSON.parse(text) as KubernetesResponse["body"]; }
        catch { reject(new Error(`Kubernetes API returned non-JSON status ${response.statusCode}`)); return; }
        resolve({ status: response.statusCode ?? 500, body: parsed });
      });
    });
    request.on("error", reject);
    request.end(payload);
  });
}

export function assertKubernetesSuccess(response: KubernetesResponse, allowed = [200, 201]) {
  if (!allowed.includes(response.status)) {
    throw new Error(`Kubernetes API ${response.status}: ${response.body.message ?? response.body.reason ?? "request failed"}`);
  }
  return response.body;
}
