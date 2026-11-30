import fs from "node:fs";
import path from "node:path";
import { apiRelative, isUserVisible, isWithin, SandboxError } from "./sandbox-fs.ts";

export function isTreeExcludedDir(name: string): boolean {
  return name === "__pycache__" || name === "node_modules" || /(?:^|[-_.])(?:venv|virtualenv)$/i.test(name);
}

function visible(root: string, absolute: string, directory: boolean): boolean {
  if (!isWithin(root, absolute)) return false;
  const relative = apiRelative(root, absolute);
  const parts = relative.split("/");
  // The Files tree lists children at depths 0 through 8.
  return !!relative && relative !== "pyproject.toml" && parts.length <= 9 &&
    parts.every((_, i) => isUserVisible(path.join(root, ...parts.slice(0, i + 1)), root)) &&
    (directory ? parts : parts.slice(0, -1)).every(name => !isTreeExcludedDir(name));
}

const unavailable = () => new SandboxError(404, "File unavailable");

export async function resolveTreeLink(root: string, relative: string) {
  try {
    const base = await fs.promises.realpath(root);
    const alias = path.resolve(base, relative);
    if (!visible(base, alias, false) || !(await fs.promises.lstat(alias)).isSymbolicLink()) throw unavailable();
    const target = await fs.promises.realpath(alias);
    if (!visible(base, target, false)) throw unavailable();
    const stat = await fs.promises.lstat(target);
    const directory = stat.isDirectory();
    if (directory) {
      if (isWithin(target, alias) || !visible(base, target, true) || !visible(base, alias, true)) throw unavailable();
    } else if (!stat.isFile()) {
      throw unavailable();
    }
    return { targetPath: apiRelative(base, target), kind: directory ? "directory" as const : "file" as const };
  } catch { throw unavailable(); }
}
