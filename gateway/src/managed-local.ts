import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { readConfig } from "./config.ts";
import { localTokenSettings } from "./local-agent-config.ts";

const config = readConfig(process.env);
localTokenSettings();
const gateway = spawn(process.execPath, [fileURLToPath(new URL("./index.ts", import.meta.url))], {
  cwd: resolve(import.meta.dirname, ".."), stdio: "inherit", env: { ...process.env, KADY_LOCAL_AGENT_MANAGER: "1" },
});
const web = spawn(process.execPath, ["server.mjs"], {
  cwd: resolve(import.meta.dirname, "../../web"), stdio: "inherit",
  env: {
    ...process.env,
    NODE_ENV: "development",
    NEXT_PUBLIC_ADK_API_URL: "/api/kady",
    KADY_WEB_USE_GATEWAY: "1",
    KADY_GATEWAY_PORT: String(config.port),
  },
});
console.info("Local per-user Agents will be provisioned after Workbench sign-in; open http://localhost:3000");
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  gateway.kill("SIGTERM");
  web.kill("SIGTERM");
};
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, stop);
for (const [name, child] of [["Gateway", gateway], ["Web", web]] as const) {
  child.on("exit", (code, signal) => {
    if (!stopping) {
      console.error(`${name} exited (code=${code}, signal=${signal}); stopping local managed development`);
      stop();
    }
  });
}
await Promise.all([gateway, web].map((child) => new Promise<void>((resolve) => child.once("exit", () => resolve()))));
