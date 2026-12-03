import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import selfsigned from "../../gateway/node_modules/selfsigned/index.js";
import Fastify from "fastify";
import https from "node:https";
import { httpsOptions } from "../src/https-options.ts";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "kady-https-"));
afterAll(() => fs.rmSync(directory, { recursive: true, force: true }));

describe("managed Agent HTTPS", () => {
  it("requires both certificate and private key", () => {
    expect(httpsOptions({})).toBeUndefined();
    expect(() => httpsOptions({ KADY_TLS_CERT_FILE: "cert.pem" })).toThrow(/configured together/);
    expect(() => httpsOptions({ KADY_TLS_KEY_FILE: "key.pem" })).toThrow(/configured together/);
  });

  it("serves HTTPS with the configured certificate", async () => {
    const certificate = await selfsigned.generate([{ name: "commonName", value: "agent-a" }]);
    const cert = path.join(directory, "tls.crt");
    const key = path.join(directory, "tls.key");
    fs.writeFileSync(cert, certificate.cert);
    fs.writeFileSync(key, certificate.private);
    const app = Fastify({ https: httpsOptions({ KADY_TLS_CERT_FILE: cert, KADY_TLS_KEY_FILE: key }) });
    app.get("/health", async () => ({ status: "ok" }));
    await app.listen({ host: "127.0.0.1", port: 0 });
    try {
      const address = app.server.address();
      if (!address || typeof address === "string") throw new Error("No HTTPS listener");
      const status = await new Promise<number>((resolve, reject) => {
        https.get({ hostname: "127.0.0.1", servername: "agent-a", port: address.port, path: "/health", ca: certificate.cert }, (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        }).on("error", reject);
      });
      expect(status).toBe(200);
    } finally {
      await app.close();
    }
  });
});
