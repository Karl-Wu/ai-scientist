/**
 * PUT /credentials persists into `.env`, which the launcher loads with
 * override:true on the next start. A value must never be able to write a
 * second assignment (NODE_OPTIONS=…, KADY_HOST=…) or be silently corrupted.
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { applyEnvFile } from "../../env-file.mjs";
import { setCredentialEnvPathForTests } from "../src/api/credentials.ts";
import { PROJECTS_ROOT } from "../src/config.ts";
import { buildApp } from "../src/index.ts";
import { appSettingsPath, readAppDefaults, writeAppDefaults } from "../src/app-settings.ts";

const app = await buildApp();
const envFile = path.join(PROJECTS_ROOT, "injection.env");

beforeEach(() => {
  fs.mkdirSync(PROJECTS_ROOT, { recursive: true });
  fs.writeFileSync(envFile, "");
  setCredentialEnvPathForTests(envFile);
  delete process.env.EXA_API_KEY;
  delete process.env.NODE_OPTIONS_PROBE;
});

afterAll(async () => {
  setCredentialEnvPathForTests(null);
  delete process.env.EXA_API_KEY;
  await app.close();
  fs.rmSync(PROJECTS_ROOT, { recursive: true, force: true });
});

function put(body: Record<string, unknown>) {
  return app.inject({
    method: "PUT",
    url: "/credentials",
    headers: { "content-type": "application/json" },
    payload: body,
  });
}

describe("credential persistence", () => {
  it("refuses a value that would add its own .env line", async () => {
    const res = await put({ exaApiKey: 'xxxxxxxx"\nNODE_OPTIONS_PROBE=--import=data:x #' });
    expect(res.statusCode).toBe(400);
    expect(fs.readFileSync(envFile, "utf-8")).not.toContain("NODE_OPTIONS_PROBE");
    expect(process.env.EXA_API_KEY).toBeUndefined();
  });

  it("refuses non-string values instead of clearing the key", async () => {
    process.env.EXA_API_KEY = "existing-key-123";
    const res = await put({ exaApiKey: 12345678 });
    expect(res.statusCode).toBe(400);
    expect(process.env.EXA_API_KEY).toBe("existing-key-123");
  });

  it("round-trips values containing quotes, hashes and backslashes", async () => {
    for (const value of ['abc"def#ghi', "abc'def ghi", "C:\\keys\\svc-account.json"]) {
      const res = await put({ exaApiKey: value });
      expect(res.statusCode).toBe(200);
      delete process.env.EXA_API_KEY;
      applyEnvFile(envFile, { override: true });
      expect(process.env.EXA_API_KEY).toBe(value);
    }
  });
});

describe("search provider keys", () => {
  it("manages CERAMIC_API_KEY live and in .env", async () => {
    try {
      const res = await put({ ceramicApiKey: "ceramic-test-key-123" });
      expect(res.statusCode).toBe(200);
      expect(process.env.CERAMIC_API_KEY).toBe("ceramic-test-key-123");
      expect(fs.readFileSync(envFile, "utf8")).toContain("CERAMIC_API_KEY=");
      const status = await app.inject({ method: "GET", url: "/credentials" });
      expect(status.json().ceramic).toMatchObject({ set: true });
    } finally {
      delete process.env.CERAMIC_API_KEY;
    }
  });
});

describe("per-user persistent state", () => {
  it("restores saved, changed and cleared credentials with independent user directories", async () => {
    const root = path.join(PROJECTS_ROOT, "user-state");
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    const firstEnv = path.join(first, ".env");
    const secondEnv = path.join(second, ".env");
    try {
      fs.mkdirSync(first, { recursive: true });
      fs.mkdirSync(second, { recursive: true });
      fs.writeFileSync(firstEnv, "");
      fs.writeFileSync(secondEnv, "EXA_API_KEY=second-user-secret\n");
      setCredentialEnvPathForTests(firstEnv);
      expect((await put({ exaApiKey: "first-user-secret" })).statusCode).toBe(200);
      delete process.env.EXA_API_KEY;
      applyEnvFile(firstEnv, { override: true });
      expect(process.env.EXA_API_KEY).toBe("first-user-secret");

      expect((await put({ exaApiKey: "first-user-replacement" })).statusCode).toBe(200);
      delete process.env.EXA_API_KEY;
      applyEnvFile(firstEnv, { override: true });
      expect(process.env.EXA_API_KEY).toBe("first-user-replacement");
      expect(fs.readFileSync(secondEnv, "utf-8")).toBe("EXA_API_KEY=second-user-secret\n");

      expect((await put({ exaApiKey: null })).statusCode).toBe(200);
      delete process.env.EXA_API_KEY;
      applyEnvFile(firstEnv, { override: true });
      expect(process.env.EXA_API_KEY).toBe("");
      expect(fs.readFileSync(secondEnv, "utf-8")).toBe("EXA_API_KEY=second-user-secret\n");

      writeAppDefaults({ locale: "zh-CN", thinkingLevel: "high" }, path.join(first, "pi-agent"));
      expect(readAppDefaults(path.join(first, "pi-agent"))).toMatchObject({ locale: "zh-CN", thinkingLevel: "high" });
      expect(fs.existsSync(appSettingsPath(path.join(second, "pi-agent")))).toBe(false);
      fs.mkdirSync(path.join(first, "pi-agent", "skills", "personal"), { recursive: true });
      fs.writeFileSync(path.join(first, "pi-agent", "skills", "personal", "SKILL.md"), "# Personal skill\n");
      expect(fs.existsSync(path.join(first, "projects", "default"))).toBe(false);
    } finally {
      setCredentialEnvPathForTests(envFile);
      delete process.env.EXA_API_KEY;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
