import fs from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { registerSandboxRoutes } from "../src/api/sandbox.ts";
import { ensureProjectExists, resolvePaths } from "../src/projects.ts";
import { withActiveProject } from "../src/scope.ts";

const project = "files-link-test";
const app = Fastify();
app.addHook("onRequest", (_req, _reply, done) => withActiveProject(project, done));
const root = resolvePaths(project).sandbox;
const alias = (name: string, target: string, directory = false) =>
  fs.symlinkSync(target, path.join(root, name), directory ? "dir" : "file");
const outside = path.join(resolvePaths(project).root, "outside.txt");

beforeAll(async () => {
  ensureProjectExists(project);
  await registerSandboxRoutes(app);
  fs.mkdirSync(path.join(root, "reports"), { recursive: true });
  fs.writeFileSync(path.join(root, "reports", "original.txt"), "inside");
  fs.writeFileSync(outside, "private outside bytes");
  fs.writeFileSync(path.join(root, ".hidden"), "hidden");
  fs.writeFileSync(path.join(root, "pyproject.toml"), "managed");
  alias("external", outside);
  alias("hidden", ".hidden");
  alias("managed", "pyproject.toml");
  alias("missing", "absent");
  alias("cycle-a", "cycle-b");
  alias("cycle-b", "cycle-a");
  alias("file-link", "reports/original.txt");
  alias("chain", "file-link");
  alias("folder-link", "reports", true);
  alias("reports/self", ".", true);
  fs.symlinkSync(path.join(root, "reports"), path.join(root, "reports-junction"), "junction");
  fs.symlinkSync(path.dirname(root), path.join(root, "external-junction"), "junction");
});
afterAll(() => app.close());

it("lists only links to visible targets, without traversing directory aliases", async () => {
  const tree = (await app.inject("/sandbox/tree")).json();
  expect(tree.children.filter((n: {type: string}) => n.type === "symlink")).toEqual([
    { name: "chain", path: "chain", type: "symlink", linkKind: "file" },
    { name: "file-link", path: "file-link", type: "symlink", linkKind: "file" },
    { name: "folder-link", path: "folder-link", type: "symlink", linkKind: "directory" },
    { name: "reports-junction", path: "reports-junction", type: "symlink", linkKind: "directory" },
  ]);
  expect((await app.inject("/sandbox/link?path=folder-link")).json()).toEqual({ kind: "directory", path: "reports" });
  expect((await app.inject("/sandbox/link?path=reports-junction")).json()).toEqual({ kind: "directory", path: "reports" });
  for (const name of ["external-junction", "external", "hidden", "managed", "missing", "cycle-a", "reports/self"]) {
    expect((await app.inject("/sandbox/link?path=" + name)).statusCode).toBe(404);
  }
});

it("rechecks a previously listed link when opening, even after the client resolved its target", async () => {
  const lookup = "/sandbox/link?path=chain";
  const original = (await app.inject(lookup)).json();
  expect(original.path).toBe("reports/original.txt");
  const sourceUrl = "/sandbox/file?path=" + encodeURIComponent(original.path);
  expect((await app.inject(sourceUrl)).body).toBe("inside");
  const saved = await app.inject({ method: "PUT", url: sourceUrl, headers: { "content-type": "text/plain" }, payload: "edited original" });
  expect(saved.statusCode).toBe(200);
  expect(fs.lstatSync(path.join(root, "file-link")).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(path.join(root, "chain"), "utf8")).toBe("edited original");
  fs.unlinkSync(path.join(root, "file-link"));
  alias("file-link", outside);
  expect((await app.inject(lookup)).statusCode).toBe(404);
  expect((await app.inject(sourceUrl)).body).toBe("edited original");
  expect((await app.inject("/sandbox/tree")).body).not.toContain('"name":"chain"');
});
