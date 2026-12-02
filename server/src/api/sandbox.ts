/**
 * Sandbox file API — TS port of kady_agent/api/sandbox.py.
 *
 * All paths are resolved through safePath() (traversal guard). Hidden/system
 * entries follow the same visibility rules as the old backend. Annotation
 * sidecars (<file>.annotations.json) are edited through dedicated endpoints and
 * cascade on move/delete. AnnData previews shell out to a small Python helper.
 */
import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { ZipArchive } from "archiver";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { resolveTreeLink, isTreeExcludedDir } from "../sandbox-links.ts";
import { activePaths, getProject, touchProject } from "../projects.ts";
import { buildProjectArchive } from "../project-archive.ts";
import { artifactProvenance } from "../provenance/lookup.ts";
import { fileOrigin } from "../provenance/file-origin.ts";
import {
  collectPrior,
  priorIdentity,
  recordDelete,
  recordMove,
  recordSave,
  recordUpload,
} from "../provenance/user-steps.ts";
import { currentProjectId } from "../scope.ts";
import { apiRelative, assertWritableFile, guessMime, isUserVisible, isWithin, safePath, SandboxError } from "../sandbox-fs.ts";
import { sciHelperFor } from "./sci-helpers.ts";
import { requestPreview } from "./sci-previews.ts";
import { registerHtmlPreviewOpen } from "./html-preview.ts";
import { LATEX_ENGINES, compileLatex } from "../latex/compile.ts";
import { synctexAvailable, synctexForward, synctexInverse } from "../latex/synctex.ts";
import { AssistError, runLatexAssist, type AssistRequest } from "../latex/assist.ts";
import {
  PdfAnnotationStoreError,
  readPdfAnnotations,
  replacePdfAnnotations,
  type PdfAnnotation,
  type PdfAnnotationsDoc,
} from "../pdf-annotations-store.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ANNDATA_HELPER = path.join(__dirname, "..", "helpers", "anndata_helper.py");
const MAX_PREVIEW_BYTES = 512_000;
// Text tables paginate the DOM. Read the complete bounded file so search,
// profiles and exports agree; other text/code retains its smaller bound.
const MAX_TABLE_PREVIEW_BYTES = 8_000_000;
// A self-contained HTML report can carry both a renderer and its data.
const MAX_HTML_PREVIEW_BYTES = 8_000_000;
const MAX_UPLOAD_CHUNK_BYTES = 16 * 1024 * 1024;


function textFileVersion(stat: fs.BigIntStats): string {
  return 'W/"' + [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("-") + '"';
}

function isDelimitedFile(target: string): boolean {
  return /\.(csv|tsv)$/i.test(target);
}

function editableTableVersion(target: string): string {
  const stat = fs.statSync(target, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > BigInt(MAX_TABLE_PREVIEW_BYTES)) {
    throw new SandboxError(412, "The table changed since it was opened");
  }
  return textFileVersion(stat);
}

/**
 * RFC 6266 header value.
 *
 * A `"` or a backslash in a filename closes the quoted-string early, so the
 * browser saves the file under a truncated name (or rejects the header). The
 * ASCII fallback stays quoted for old clients; `filename*` carries the real
 * name for everything else.
 */
function contentDisposition(kind: "inline" | "attachment", filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

/** Provenance must never fail a file operation; log and move on. */
function provenanceWarn(req: FastifyRequest): (err: unknown) => void {
  return (err) => req.log.warn({ err }, "failed to record user provenance step");
}

/** `report.csv` → `report (2).csv` when the destination is taken. */
function uniqueDestination(dest: string): string {
  if (!fs.existsSync(dest)) return dest;
  const dir = path.dirname(dest);
  const base = path.basename(dest);
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  for (let n = 2; n < 1000; n++) {
    const candidate = path.join(dir, `${stem} (${n})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${stem} (${Date.now()})${ext}`);
}

/** Rename, falling back to copy+unlink when staging landed on another device. */
function moveFile(from: string, to: string): void {
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    fs.copyFileSync(from, to);
    fs.rmSync(from, { force: true });
  }
}

function uploadDestination(parts: string[], filename: string, uploadRoot: string): string {
  const safeParts = parts
    .flatMap((value) => value.split(/[\\/]+/))
    .filter((part) => part && part !== "." && part !== ".." && !part.startsWith("."));
  if (safeParts.length) return path.join(uploadRoot, ...safeParts);
  const safeName = path.basename(filename);
  if (!safeName || safeName.startsWith(".")) {
    throw new SandboxError(400, "An upload must have a visible destination");
  }
  return path.join(uploadRoot, safeName);
}

function removeUploadChunkRoot(root: string): void {
  fs.rmSync(root, { recursive: true, force: true });
  try {
    fs.rmdirSync(path.dirname(root));
  } catch (err) {
    // Other uploads may legitimately still own sibling staging directories.
    if ((err as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw err;
  }
}

/**
 * Write via a temp file + rename so a crash mid-write cannot leave the
 * original truncated. Readers see either the old file or the new one.
 */
function writeFileAtomic(target: string, data: Buffer | string): void {
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

interface TreeNode {
  name: string;
  type: "file" | "directory" | "symlink";
  linkKind?: "file" | "directory";
  path: string;
  size?: number;
  children?: TreeNode[];
}

interface TreePayload {
  body: string;
  etag: string;
}

const treeBuilds = new Map<string, Promise<TreePayload>>();

async function buildTree(
  dir: string,
  sandboxRoot: string,
  depth = 0,
): Promise<TreeNode> {
  const node: TreeNode = {
    name: path.basename(dir) || "sandbox",
    type: "directory",
    path: apiRelative(sandboxRoot, dir),
    children: [],
  };
  if (depth > 8) return node;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return node;
  }
  entries.sort((a, b) => {
    const af = a.isFile() ? 1 : 0;
    const bf = b.isFile() ? 1 : 0;
    if (af !== bf) return af - bf;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (!isUserVisible(abs, sandboxRoot)) continue;
    const rel = apiRelative(sandboxRoot, abs);
    if (entry.isDirectory()) {
      // Dependency and interpreter caches can contain tens of thousands of
      // files and are never useful in the user-facing project browser.
      if (isTreeExcludedDir(entry.name)) continue;
      node.children!.push(await buildTree(abs, sandboxRoot, depth + 1));
    } else if (entry.isSymbolicLink()) {
      const link = await resolveTreeLink(sandboxRoot, rel).catch(() => null);
      if (link) node.children!.push({ name: entry.name, type: "symlink", linkKind: link.kind, path: rel });
    } else if (entry.isFile()) {
      // Size is optional in the wire schema and unused by the UI. Avoiding a
      // separate stat call per file makes large scientific datasets much
      // cheaper to enumerate.
      node.children!.push({ name: entry.name, type: "file", path: rel });
    }
  }
  return node;
}

async function buildTreePayload(root: string): Promise<TreePayload> {
  const tree = await buildTree(root, root);
  const body = JSON.stringify(tree);
  const digest = createHash("sha256").update(body).digest("base64url");
  return { body, etag: `"${digest}"` };
}

function buildTreeOnce(root: string): Promise<TreePayload> {
  const existing = treeBuilds.get(root);
  if (existing) return existing;

  const pending = buildTreePayload(root);
  treeBuilds.set(root, pending);
  const clear = () => {
    if (treeBuilds.get(root) === pending) treeBuilds.delete(root);
  };
  void pending.then(clear, clear);
  return pending;
}

function zipDir(root: string, base: string): { archive: ZipArchive; entryCount: number } {
  const archive = new ZipArchive({
    forceZip64: true,
    zlib: { level: 6 },
  });
  let entryCount = 0;
  archive.on("warning", (err) => archive.destroy(err));
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (!isUserVisible(abs, base)) continue;
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) {
        archive.file(abs, {
          name: apiRelative(base, abs),
          stats: fs.statSync(abs),
        });
        entryCount++;
      }
    }
  };
  walk(root);
  return { archive, entryCount };
}

function normalizeAnnotations(data: unknown): PdfAnnotationsDoc {
  if (!data || typeof data !== "object") throw new SandboxError(400, "Annotations body must be a JSON object");
  const anns = (data as { annotations?: unknown }).annotations ?? [];
  if (!Array.isArray(anns)) throw new SandboxError(400, "'annotations' must be a list");
  anns.forEach((ann, i) => {
    if (!ann || typeof ann !== "object") throw new SandboxError(400, `annotations[${i}] must be an object`);
    const a = ann as Record<string, unknown>;
    if (!a.id || typeof a.id !== "string") throw new SandboxError(400, `annotations[${i}].id is required`);
    if (a.type !== "highlight" && a.type !== "note") throw new SandboxError(400, `annotations[${i}].type invalid`);
    if (typeof a.page !== "number" || a.page < 1) throw new SandboxError(400, `annotations[${i}].page must be a positive int`);
    const author = a.author as { kind?: string } | undefined;
    if (!author || (author.kind !== "user" && author.kind !== "expert")) {
      throw new SandboxError(400, `annotations[${i}].author.kind invalid`);
    }
  });
  return { version: 1, annotations: anns as PdfAnnotation[] };
}

/** Map SandboxError → HTTP reply; rethrow others. */
function handle(reply: FastifyReply, err: unknown): { detail: string } {
  if (err instanceof SandboxError) {
    reply.code(err.statusCode);
    return { detail: err.message };
  }
  if (err instanceof PdfAnnotationStoreError) {
    const status = {
      INVALID_PATH: 403,
      NOT_FOUND: 404,
      NOT_PDF: 400,
      CONFLICT: 412,
      LOCK_TIMEOUT: 503,
    }[err.code];
    reply.code(status);
    return { detail: err.message };
  }
  reply.code(500);
  return { detail: (err as Error).message };
}

function sendPreviewImage(req: FastifyRequest, reply: FastifyReply, data: Buffer) {
  const etag = `"${createHash("sha256").update(data).digest("base64url")}"`;
  reply.header("Cache-Control", "private, no-cache").header("ETag", etag);
  if (req.headers["if-none-match"] === etag) return reply.code(304).send();
  return data;
}

interface ChunkTransferQuery {
  transferId: string;
  path?: string;
  filename?: string;
  offset: number;
  total: number;
  last?: boolean;
}

type ChunkTransferRequest = FastifyRequest<{ Querystring: ChunkTransferQuery; Body: Buffer }>;

async function handleChunkTransfer(req: ChunkTransferRequest, reply: FastifyReply) {
  const paths = activePaths();
  const transferId = String(req.query.transferId ?? "");
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{15,127}$/.test(transferId)) {
    return reply.code(400).send({ detail: "Invalid transferId" });
  }
  const offset = Number(req.query.offset);
  const total = Number(req.query.total);
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(total) ||
      offset < 0 || total < 0 || total > 1024 * 1024 * 1024 || offset > total) {
    return reply.code(400).send({ detail: "Invalid chunk range" });
  }

  const root = path.join(paths.root, ".file-transfers", transferId);
  const dataFile = path.join(root, "data.bin");
  const metaFile = path.join(root, "meta.json");
  type ChunkMeta = { destination: string; received: number };
  let meta: ChunkMeta;

  try {
    if (offset === 0) {
      if (fs.existsSync(root)) {
        return reply.code(409).send({ detail: "Transfer already exists" });
      }
      const destination = uploadDestination(
        [req.query.path ?? ""],
        String(req.query.filename ?? ""),
        paths.uploadDir,
      );
      fs.mkdirSync(path.dirname(dataFile), { recursive: true });
      meta = {
        destination: safePath(apiRelative(paths.sandbox, destination)),
        received: 0,
      };
      fs.writeFileSync(metaFile, JSON.stringify(meta), { encoding: "utf-8" });
    } else {
      if (!fs.existsSync(metaFile) || !fs.existsSync(dataFile)) {
        return reply.code(404).send({ detail: "Unknown transfer" });
      }
      meta = JSON.parse(fs.readFileSync(metaFile, "utf-8")) as ChunkMeta;
      if (offset !== meta.received) {
        return reply.code(409).send({ detail: "Chunk offset mismatch" });
      }
    }

    const body = req.body instanceof Buffer ? req.body : Buffer.from(String(req.body ?? ""));
    if (body.length > MAX_UPLOAD_CHUNK_BYTES) {
      return reply.code(413).send({ detail: "Chunk exceeds the maximum size" });
    }
    fs.appendFileSync(dataFile, body);
    meta.received += body.length;
    if (meta.received > total) {
      removeUploadChunkRoot(root);
      return reply.code(400).send({ detail: "Transfer exceeded its declared size" });
    }
    fs.writeFileSync(metaFile, JSON.stringify(meta), { encoding: "utf-8" });

    if (!req.query.last) {
      return { transferId, offset, received: meta.received, complete: false };
    }
    if (meta.received !== total) {
      removeUploadChunkRoot(root);
      return reply.code(400).send({ detail: "Transfer is incomplete" });
    }

    // Revalidate at completion: a symlink can appear after the first chunk.
    const destination = safePath(apiRelative(paths.sandbox, meta.destination));
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const finalDest = safePath(apiRelative(paths.sandbox, uniqueDestination(destination)));
    moveFile(dataFile, finalDest);
    const renamed = finalDest !== destination
      ? [{
          from: apiRelative(paths.sandbox, destination),
          to: apiRelative(paths.sandbox, finalDest),
        }]
      : [];
    touchProject(currentProjectId());
    await recordUpload(currentProjectId(), paths.sandbox, [finalDest], provenanceWarn(req));
    removeUploadChunkRoot(root);
    return {
      transferId,
      path: apiRelative(paths.sandbox, finalDest),
      renamed,
      received: meta.received,
      complete: true,
    };
  } catch (err) {
    if (err instanceof SandboxError) return handle(reply, err);
    removeUploadChunkRoot(root);
    throw err;
  }
}

export async function registerSandboxRoutes(app: FastifyInstance): Promise<void> {
  registerHtmlPreviewOpen(app);

  app.get<{ Querystring: { path: string } }>("/sandbox/link", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    try {
      const root = activePaths().sandbox;
      const link = await resolveTreeLink(root, req.query.path);
      return { kind: link.kind, path: link.targetPath };
    } catch (err) { return handle(reply, err); }
  });

  app.get("/sandbox/tree", async (req, reply) => {
    const root = activePaths().sandbox;
    const payload = fs.existsSync(root)
      ? await buildTreeOnce(root)
      : (() => {
          const body = JSON.stringify({
            name: "sandbox",
            type: "directory",
            path: "",
            children: [],
          });
          const digest = createHash("sha256").update(body).digest("base64url");
          return { body, etag: `"${digest}"` };
        })();

    reply.header("ETag", payload.etag);
    reply.header("Cache-Control", "no-cache");
    if (req.headers["if-none-match"] === payload.etag) {
      return reply.code(304).send();
    }
    return reply.type("application/json; charset=utf-8").send(payload.body);
  });

  app.post("/sandbox/upload", async (req, reply) => {
    const paths = activePaths();
    // Files stream straight to a staging dir instead of being buffered: with a
    // 1GB per-file limit, holding a whole multi-file upload in memory is an
    // easy out-of-memory kill for exactly the large datasets this is for.
    // Staging lives next to the destination so the final move is a rename.
    const stagingRoot = fs.mkdtempSync(path.join(paths.root, ".upload-"));
    // The client sends parallel `files`/`paths` parts: paths[i] is the i-th
    // file's relative subpath for folder uploads (may be empty for flat files).
    const staged: { filename: string; temp: string }[] = [];
    const relPaths: string[] = [];
    try {
      const parts = (req as FastifyRequest & { parts: () => AsyncIterable<any> }).parts();
      for await (const part of parts) {
        if (part.type === "file") {
          if (!part.filename) {
            part.file.resume();
            continue;
          }
          const temp = path.join(stagingRoot, String(staged.length));
          await pipeline(part.file, fs.createWriteStream(temp));
          if (part.file.truncated) {
            reply.code(413);
            return { detail: `${part.filename} exceeds the maximum upload size` };
          }
          staged.push({ filename: part.filename, temp });
        } else if (part.fieldname === "paths") {
          relPaths.push(String(part.value ?? ""));
        }
      }
      const saved: string[] = [];
      const savedAbs: string[] = [];
      const renamed: { from: string; to: string }[] = [];
      const destinations: { temp: string; dest: string }[] = [];
      for (let i = 0; i < staged.length; i++) {
        const rel = (relPaths[i] ?? "").trim();
        let dest: string;
        if (rel) {
          const safeParts = rel
            .split(/[\\/]+/)
            .filter((p) => p && p !== "." && p !== ".." && !p.startsWith("."));
          if (!safeParts.length) continue;
          dest = path.join(paths.uploadDir, ...safeParts);
        } else {
          const safeName = path.basename(staged[i].filename);
          if (!safeName || safeName.startsWith(".")) continue;
          dest = path.join(paths.uploadDir, safeName);
        }
        // Folder uploads can encounter existing symlinks, including user_data
        // itself. Validate the entire batch before installing any files, so a
        // rejected destination cannot leave an unreported partial upload.
        destinations.push({ temp: staged[i].temp, dest: safePath(apiRelative(paths.sandbox, dest)) });
      }
      for (const { temp, dest } of destinations) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        // Re-uploading a name that already exists used to destroy the original
        // with no warning. Park the new copy beside it instead.
        const finalDest = safePath(apiRelative(paths.sandbox, uniqueDestination(dest)));
        moveFile(temp, finalDest);
        if (finalDest !== dest) {
          renamed.push({
            from: apiRelative(paths.sandbox, dest),
            to: apiRelative(paths.sandbox, finalDest),
          });
        }
        saved.push(apiRelative(paths.sandbox, finalDest));
        savedAbs.push(finalDest);
      }
      touchProject(currentProjectId());
      // The root of most lineage chains: record the upload so the file does
      // not read as "no recorded provenance" downstream.
      await recordUpload(currentProjectId(), paths.sandbox, savedAbs, provenanceWarn(req));
      return { uploaded: saved, renamed };
    } catch (err) {
      if (err instanceof SandboxError) return handle(reply, err);
      // Let Fastify retain multipart errors' HTTP status (for example 413
      // when a folder exceeds its part limit), while finally clears staging.
      throw err;
    } finally {
      fs.rmSync(stagingRoot, { recursive: true, force: true });
    }
  });

  app.get<{ Querystring: { path: string } }>("/sandbox/file", async (req, reply) => {
    try {
      const target = safePath(req.query.path);
      const file = await fs.promises.open(target, "r").catch((error: NodeJS.ErrnoException) => {
        if (["ENOENT", "ENOTDIR", "EISDIR"].includes(error.code ?? "")) return null;
        throw error;
      });
      if (!file) return reply.code(404).send("File not found");
      try {
        const stat = await file.stat({ bigint: true });
        if (!stat.isFile()) return reply.code(404).send("File not found");
        const extension = path.extname(target).toLowerCase();
        const maxBytes = [".html", ".htm"].includes(extension) ? MAX_HTML_PREVIEW_BYTES
          : [".csv", ".tsv", ".json", ".jsonl", ".ndjson"].includes(extension) ? MAX_TABLE_PREVIEW_BYTES
          : MAX_PREVIEW_BYTES;
        if (stat.size > BigInt(maxBytes)) {
          return reply.code(413).send("File too large to preview");
        }
        // Include inode + change time: atomic replacement and same-size edits
        // with restored mtimes must invalidate the preview too.
        const etag = textFileVersion(stat);
        reply.header("Cache-Control", "private, no-cache");
        if (req.headers["if-none-match"]?.split(/\s*,\s*/).includes(etag)) {
          return reply.header("ETag", etag).code(304).send();
        }
        // A file can grow after stat while an agent writes it. Bound the
        // actual read too, rather than allocating a newly huge dataset.
        const buffer = Buffer.allocUnsafe(maxBytes + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
          if (!bytesRead) break;
          length += bytesRead;
        }
        if (length > maxBytes) return reply.code(413).send("File too large to preview");
        const bytes = buffer.subarray(0, length);
        // Don't let an in-place write during this read validate mixed bytes.
        if (textFileVersion(await file.stat({ bigint: true })) === etag) {
          reply.header("ETag", etag);
          if (isDelimitedFile(target) && isUtf8(bytes)) {
            reply.header("X-Content-SHA256", createHash("sha256").update(bytes).digest("hex"));
          }
        }
        return reply.type("text/plain; charset=utf-8").send(bytes.toString("utf-8"));
      } finally {
        await file.close();
      }
    } catch (err) {
      return handle(reply, err);
    }
  });

  app.put<{
    Querystring: {
      path: string;
      transferId?: string;
      filename?: string;
      offset?: number;
      total?: number;
      last?: boolean;
    };
    Body: Buffer;
  }>("/sandbox/file", { bodyLimit: MAX_UPLOAD_CHUNK_BYTES }, async (req, reply) => {
    try {
      if (req.query.transferId !== undefined) {
        return await handleChunkTransfer(req as unknown as ChunkTransferRequest, reply);
      }
      const target = safePath(req.query.path);
      const sandboxRoot = activePaths().sandbox;
      const body = req.body instanceof Buffer ? req.body : Buffer.from(String(req.body ?? ""));
      const expected = req.headers["if-match"];
      if (expected !== undefined) {
        if (!isDelimitedFile(target) || !/^[a-f0-9]{64}$/.test(expected)) {
          throw new SandboxError(400, "Send a CSV or TSV with its original revision in If-Match");
        }
        if (body.length > MAX_TABLE_PREVIEW_BYTES) throw new SandboxError(413, "The edited table exceeds the preview size limit");
        if (!isUtf8(body)) throw new SandboxError(400, "The edited table must be UTF-8");
      }
      assertWritableFile(target);
      const version = expected === undefined ? undefined : editableTableVersion(target);
      const before = await priorIdentity(sandboxRoot, target);
      // Recheck after hashing so another API save cannot overwrite a newer file.
      if (expected !== undefined && (before?.identity?.sha256 !== expected ||
        editableTableVersion(safePath(req.query.path)) !== version)) {
        throw new SandboxError(412, "The table changed since it was opened");
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      assertWritableFile(safePath(req.query.path));
      writeFileAtomic(target, body);
      touchProject(currentProjectId());
      // An editor save otherwise leaves the artifact "stale" with nothing in
      // its history to explain the change.
      await recordSave(currentProjectId(), sandboxRoot, target, before, provenanceWarn(req));
      if (expected !== undefined) reply.header("X-Content-SHA256", createHash("sha256").update(body).digest("hex"));
      return { saved: req.query.path, size: body.length };
    } catch (err) {
      return handle(reply, err);
    }
  });

  app.delete<{ Querystring: { path: string } }>("/sandbox/file", async (req, reply) => {
    try {
      const target = safePath(req.query.path);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        reply.code(404);
        return { detail: "File not found" };
      }
      const prior = await priorIdentity(activePaths().sandbox, target);
      fs.rmSync(target);
      const sidecar = target + ".annotations.json";
      if (fs.existsSync(sidecar)) fs.rmSync(sidecar, { force: true });
      touchProject(currentProjectId());
      await recordDelete(currentProjectId(), prior ? [prior] : [], provenanceWarn(req));
      return { deleted: req.query.path };
    } catch (err) {
      return handle(reply, err);
    }
  });

  app.delete<{ Querystring: { path: string } }>("/sandbox/directory", async (req, reply) => {
    try {
      const root = activePaths().sandbox;
      const target = safePath(req.query.path);
      if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
        reply.code(404);
        return { detail: "Directory not found" };
      }
      if (target === root) {
        reply.code(403);
        return { detail: "Cannot delete sandbox root" };
      }
      const priors = await collectPrior(root, target, { hash: true });
      fs.rmSync(target, { recursive: true, force: true });
      touchProject(currentProjectId());
      await recordDelete(currentProjectId(), priors, provenanceWarn(req));
      return { deleted: req.query.path };
    } catch (err) {
      return handle(reply, err);
    }
  });

  app.post<{ Body: { src: string; dest: string } }>("/sandbox/move", async (req, reply) => {
    try {
      const { src, dest } = req.body;
      const srcPath = safePath(src);
      const destPath = safePath(dest);
      if (!fs.existsSync(srcPath)) {
        reply.code(404);
        return { detail: "Source not found" };
      }
      if (fs.existsSync(destPath)) {
        reply.code(409);
        return { detail: "Destination already exists" };
      }
      if (!fs.existsSync(path.dirname(destPath))) {
        reply.code(404);
        return { detail: "Destination parent directory not found" };
      }
      if (fs.statSync(srcPath).isDirectory() && isWithin(srcPath, destPath)) {
        reply.code(400);
        return { detail: "Cannot move a directory into itself" };
      }
      const sandboxRoot = activePaths().sandbox;
      // Stat-only: the bytes do not change in a rename, so the input hashes
      // are taken from the destination afterward instead of hashing twice.
      const priors = await collectPrior(sandboxRoot, srcPath, { hash: false });
      // Another request can move/create the destination while provenance is
      // being read. Recheck immediately before the synchronous rename, which
      // otherwise replaces an existing file on POSIX.
      safePath(src);
      safePath(dest);
      if (!fs.existsSync(srcPath)) throw new SandboxError(404, "Source not found");
      if (fs.existsSync(destPath)) throw new SandboxError(409, "Destination already exists");
      if (!fs.existsSync(path.dirname(destPath))) {
        throw new SandboxError(404, "Destination parent directory not found");
      }
      fs.renameSync(srcPath, destPath);
      const srcSidecar = srcPath + ".annotations.json";
      if (fs.existsSync(srcSidecar)) {
        const destSidecar = destPath + ".annotations.json";
        if (!fs.existsSync(destSidecar)) {
          try {
            fs.renameSync(srcSidecar, destSidecar);
          } catch {
            /* best-effort */
          }
        }
      }
      touchProject(currentProjectId());
      await recordMove(currentProjectId(), sandboxRoot, srcPath, destPath, priors, provenanceWarn(req));
      return { ok: true };
    } catch (err) {
      return handle(reply, err);
    }
  });

  app.post<{ Body: { path: string } }>("/sandbox/mkdir", async (req, reply) => {
    try {
      const target = safePath(req.body.path);
      if (fs.existsSync(target)) {
        reply.code(409);
        return { detail: "Path already exists" };
      }
      if (!fs.existsSync(path.dirname(target))) {
        reply.code(404);
        return { detail: "Parent directory not found" };
      }
      fs.mkdirSync(target);
      touchProject(currentProjectId());
      return { ok: true };
    } catch (err) {
      return handle(reply, err);
    }
  });

  app.get<{ Querystring: { path: string } }>("/sandbox/raw", async (req, reply) => {
    try {
      const target = safePath(req.query.path);
      const stat = fs.existsSync(target) ? fs.statSync(target) : null;
      if (!stat?.isFile()) {
        reply.code(404);
        return { detail: "File not found" };
      }
      reply.type(guessMime(path.basename(target)));
      reply.header("Content-Disposition", contentDisposition("inline", path.basename(target)));
      // Streams are sent chunked by default. Viewers that refuse to load a
      // huge file need the size up front, before the body arrives.
      reply.header("Content-Length", stat.size);
      return reply.send(fs.createReadStream(target));
    } catch (err) {
      return handle(reply, err);
    }
  });

  app.get<{ Querystring: { path: string } }>("/sandbox/download", async (req, reply) => {
    try {
      const target = safePath(req.query.path);
      const stat = fs.existsSync(target) ? fs.statSync(target) : null;
      if (!stat?.isFile()) {
        reply.code(404);
        return { detail: "File not found" };
      }
      reply.type("application/octet-stream");
      reply.header("Content-Disposition", contentDisposition("attachment", path.basename(target)));
      reply.header("Content-Length", stat.size);
      return reply.send(fs.createReadStream(target));
    } catch (err) {
      return handle(reply, err);
    }
  });

  app.get<{ Querystring: { path: string } }>("/sandbox/download-dir", async (req, reply) => {
    try {
      const target = safePath(req.query.path);
      if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
        reply.code(404);
        return { detail: "Directory not found" };
      }
      const { archive, entryCount } = zipDir(target, target);
      if (entryCount === 0) {
        archive.abort();
        reply.code(404);
        return { detail: "Directory is empty" };
      }
      reply.type("application/zip");
      reply.header(
        "Content-Disposition",
        contentDisposition("attachment", `${path.basename(target)}.zip`),
      );
      const response = reply.send(archive);
      // Archiver emits the same failure on the stream, which Fastify handles.
      void archive.finalize().catch(() => undefined);
      return response;
    } catch (err) {
      return handle(reply, err);
    }
  });

  app.get("/sandbox/download-all", async (_req, reply) => {
    const projectId = currentProjectId();
    const paths = activePaths();
    const { archive, entryCount } = await buildProjectArchive({
      paths,
      projectName: getProject(projectId)?.name ?? projectId,
    });
    if (entryCount === 0) {
      archive.abort();
      reply.code(404);
      return { detail: "No files to download" };
    }
    reply.type("application/zip");
    reply.header("Content-Disposition", 'attachment; filename="sandbox.zip"');
    const response = reply.send(archive);
    void archive.finalize().catch(() => undefined);
    return response;
  });

  // --- annotations ---
  app.get<{ Querystring: { path: string } }>("/sandbox/annotations", async (req, reply) => {
    try {
      reply.header("Cache-Control", "no-store");
      const result = readPdfAnnotations(activePaths().sandbox, req.query.path);
      if (result.mtime) reply.header("Last-Modified", result.mtime.toUTCString());
      if (result.etag) reply.header("ETag", result.etag);
      return result.doc;
    } catch (err) {
      return handle(reply, err);
    }
  });

  app.put<{ Querystring: { path: string }; Body: unknown }>("/sandbox/annotations", async (req, reply) => {
    try {
      const doc = normalizeAnnotations(req.body);
      const saved = await replacePdfAnnotations(activePaths().sandbox, req.query.path, doc, {
        // If-Match is the precise check; If-Unmodified-Since stays as a
        // fallback for clients that only kept the Last-Modified value.
        etag: req.headers["if-match"] ? String(req.headers["if-match"]) : null,
        ifUnmodifiedSince: req.headers["if-unmodified-since"]
          ? String(req.headers["if-unmodified-since"])
          : null,
      });
      touchProject(currentProjectId());
      reply.header("Last-Modified", saved.mtime.toUTCString());
      if (saved.etag) reply.header("ETag", saved.etag);
      return { saved: req.query.path, count: doc.annotations.length };
    } catch (err) {
      return handle(reply, err);
    }
  });

  // --- provenance ---
  app.get<{ Querystring: { path?: string; sessionId?: string; stepId?: string; runId?: string } }>(
    "/sandbox/file-origin", async (req, reply) => {
      const { path, sessionId, stepId, runId } = req.query;
      if (!path || (Boolean(sessionId) !== Boolean(stepId)) || (runId && !sessionId)) {
        return reply.code(400).send({ detail: "A file path and a complete reading step reference are required" });
      }
      try {
        reply.header("Cache-Control", "no-store");
        return await fileOrigin(currentProjectId(), path, sessionId && stepId ? { sessionId, stepId, runId } : undefined);
      } catch (err) {
        return handle(reply, err);
      }
    },
  );

  app.get<{ Querystring: { path: string } }>("/sandbox/provenance", async (req, reply) => {
    try {
      const rel = req.query.path;
      if (!rel) {
        reply.code(400);
        return { detail: "path is required" };
      }
      // safePath enforces the traversal/symlink guard; artifactProvenance
      // re-derives the sandbox-relative form it indexes by.
      safePath(rel);
      reply.header("Cache-Control", "no-store");
      return artifactProvenance(currentProjectId(), rel);
    } catch (err) {
      return handle(reply, err);
    }
  });

  // --- anndata (.h5ad) via Python helper ---
  app.get<{ Querystring: { path: string } }>("/sandbox/anndata-summary", async (req, reply) => {
    try {
      const target = safePath(req.query.path);
      if (!fs.existsSync(target) || !target.toLowerCase().endsWith(".h5ad")) {
        reply.code(400);
        return { detail: "Not a .h5ad file" };
      }
      const res = await requestPreview(reply, { projectId: currentProjectId(), target, script: ANNDATA_HELPER, command: "summarize" });
      reply.header("Cache-Control", "private, no-cache");
      if (res.timedOut) {
        reply.code(504);
        return { detail: res.stderr.trim() };
      }
      if (res.status === 3) {
        reply.code(503);
        return { detail: res.stderr.trim() || "AnnData deps missing" };
      }
      if (res.status !== 0) {
        reply.code(500);
        return { detail: res.stderr.trim() || "Failed to read h5ad" };
      }
      reply.type("application/json");
      return res.stdout;
    } catch (err) {
      return handle(reply, err);
    }
  });

  app.get<{ Querystring: { path: string; key: string; color?: string } }>(
    "/sandbox/anndata-embedding.png",
    async (req, reply) => {
      try {
        const target = safePath(req.query.path);
        if (!fs.existsSync(target) || !target.toLowerCase().endsWith(".h5ad")) {
          reply.code(400);
          return { detail: "Not a .h5ad file" };
        }
        const cacheDir = path.join(activePaths().root, ".anndata_cache");
        {
          const res = await requestPreview(reply, {
            projectId: currentProjectId(), target, script: ANNDATA_HELPER,
            command: "embedding", params: [req.query.key, req.query.color || "-"], cacheDir,
          });
          if (res.timedOut) {
            reply.code(504);
            return { detail: res.stderr.trim() };
          }
          if (res.status === 3) {
            reply.code(503);
            return { detail: res.stderr.trim() || "AnnData deps missing" };
          }
          if (res.status === 4) {
            reply.code(404);
            return { detail: res.stderr.trim() };
          }
          if (res.status === 5) {
            reply.code(400);
            return { detail: res.stderr.trim() };
          }
          if (res.status !== 0 || !res.data) {
            reply.code(500);
            return { detail: res.stderr.trim() || "Failed to render embedding" };
          }
          reply.type("image/png");
          return sendPreviewImage(req, reply, res.data);
        }
      } catch (err) {
        return handle(reply, err);
      }
    },
  );

  // --- generic scientific-file previews (chem/structure/...) via Python helper ---
  app.get<{ Querystring: { path: string; kind: string; key?: string; slice?: string } }>("/sandbox/sci-summary", async (req, reply) => {
    try {
      if (!sciHelperFor(req.query.kind)) {
        reply.code(400);
        return { detail: `Unknown kind: ${req.query.kind}` };
      }
      const { key, slice } = req.query;
      if ((key !== undefined && (typeof key !== "string" || key.length > 1024 || key.includes("\0"))) ||
          (slice !== undefined && (!/^\d+$/.test(slice) || !Number.isSafeInteger(Number(slice)))) ||
          ((key !== undefined || slice !== undefined) && !["arrays", "tables"].includes(req.query.kind))) {
        reply.code(400);
        return { detail: "Invalid scientific preview selection" };
      }
      const target = safePath(req.query.path);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        reply.code(404);
        return { detail: "File not found" };
      }
      const res = await requestPreview(reply, {
        projectId: currentProjectId(), target, script: sciHelperFor(req.query.kind)!.script, command: "summarize",
        params: key !== undefined || slice !== undefined ? [key ?? "", slice ?? "0"] : undefined,
      });
      reply.header("Cache-Control", "private, no-cache");
      if (res.timedOut) {
        reply.code(504);
        return { detail: res.stderr.trim() };
      }
      if (res.status === 3) {
        reply.code(503);
        return { detail: res.stderr.trim() || "Preview dependency missing" };
      }
      if (res.status === 4) {
        reply.code(404);
        return { detail: res.stderr.trim() };
      }
      if (res.status === 5) {
        reply.code(400);
        return { detail: res.stderr.trim() };
      }
      if (res.status !== 0) {
        reply.code(500);
        return { detail: res.stderr.trim() || "Failed to summarize" };
      }
      reply.type("application/json");
      return res.stdout;
    } catch (err) {
      return handle(reply, err);
    }
  });

  app.get<{ Querystring: { path: string; kind: string; index?: string; axis?: string } }>(
    "/sandbox/sci-render.png",
    async (req, reply) => {
      try {
        if (!sciHelperFor(req.query.kind)) {
          reply.code(400);
          return { detail: `Unknown kind: ${req.query.kind}` };
        }
        const target = safePath(req.query.path);
        if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
          reply.code(404);
          return { detail: "File not found" };
        }
        {
          const res = await requestPreview(reply, {
            projectId: currentProjectId(), target, script: sciHelperFor(req.query.kind)!.script,
            command: "render", params: [req.query.index ?? "0", req.query.axis ?? "-"],
          });
          if (res.timedOut) {
            reply.code(504);
            return { detail: res.stderr.trim() };
          }
          if (res.status === 3) {
            reply.code(503);
            return { detail: res.stderr.trim() || "Preview dependency missing" };
          }
          if (res.status === 4) {
            reply.code(404);
            return { detail: res.stderr.trim() };
          }
          if (res.status === 5) {
            reply.code(400);
            return { detail: res.stderr.trim() };
          }
          if (res.status !== 0 || !res.data) {
            reply.code(500);
            return { detail: res.stderr.trim() || "Failed to render" };
          }
          const data = res.data;
          // helper writes SVG for chem 2D, PNG otherwise; sniff the first byte
          reply.type(data.slice(0, 5).toString("utf-8").startsWith("<") ? "image/svg+xml" : "image/png");
          return sendPreviewImage(req, reply, data);
        }
      } catch (err) {
        return handle(reply, err);
      }
    },
  );

  // --- LaTeX compile ---
  app.post<{ Body: { path?: string; engine?: string } }>("/sandbox/compile-latex", async (req, reply) => {
    try {
      const engine = req.body.engine || "pdflatex";
      if (!LATEX_ENGINES.has(engine)) {
        reply.code(400);
        return { detail: `Unsupported engine: ${engine}` };
      }
      const target = safePath(req.body.path || "");
      if (!fs.existsSync(target) || !/\.(tex|latex)$/.test(target)) {
        reply.code(400);
        return { detail: "Not a .tex file" };
      }
      // Abort the engine passes if the client goes away (tab closed, navigated
      // off); a full compile can otherwise keep a core busy for a minute for
      // a result nobody will read.
      const cancel = new AbortController();
      req.raw.on("close", () => {
        if (!req.raw.readableEnded) cancel.abort();
      });
      return await compileLatex(target, engine, activePaths().sandbox, {
        signal: cancel.signal,
      });
    } catch (err) {
      return handle(reply, err);
    }
  });

  // --- SyncTeX source<->PDF mapping ---
  app.get<{
    Querystring: {
      dir?: string; path?: string; pdf?: string;
      line?: string; col?: string; page?: string; x?: string; y?: string;
    };
  }>("/sandbox/synctex", async (req, reply) => {
    try {
      if (!synctexAvailable()) {
        reply.code(424);
        return { detail: "synctex-unavailable" };
      }
      const q = req.query;
      const pdfAbs = safePath(q.pdf || "");
      if (!fs.existsSync(pdfAbs)) {
        reply.code(404);
        return { detail: "no-result" };
      }
      if (q.dir === "forward") {
        const texAbs = safePath(q.path || "");
        const line = parseInt(q.line || "", 10);
        const col = parseInt(q.col || "0", 10) || 0;
        if (!fs.existsSync(texAbs) || !Number.isFinite(line)) {
          reply.code(400);
          return { detail: "Bad forward-sync request" };
        }
        const box = await synctexForward(texAbs, line, col, pdfAbs);
        if (!box) {
          reply.code(404);
          return { detail: "no-result" };
        }
        return box;
      }
      if (q.dir === "inverse") {
        const page = parseInt(q.page || "", 10);
        const x = parseFloat(q.x || "");
        const y = parseFloat(q.y || "");
        if (![page, x, y].every(Number.isFinite)) {
          reply.code(400);
          return { detail: "Bad inverse-sync request" };
        }
        const loc = await synctexInverse(pdfAbs, page, x, y);
        if (!loc) {
          reply.code(404);
          return { detail: "no-result" };
        }
        const root = activePaths().sandbox;
        // synctex Input records may be relative to the build directory —
        // resolve against the PDF's directory, not the server process cwd.
        const abs = path.resolve(path.dirname(pdfAbs), loc.file);
        const rel = apiRelative(root, abs);
        // Outside the sandbox → null. The isAbsolute check matters on
        // Windows: path.relative across drives (sandbox on D:, TeX on C:)
        // returns the absolute target with no ".." prefix.
        const outside = rel.startsWith("..") || path.isAbsolute(rel);
        return {
          file: outside ? null : rel,
          line: loc.line,
          column: loc.column,
        };
      }
      reply.code(400);
      return { detail: "dir must be forward or inverse" };
    } catch (err) {
      return handle(reply, err);
    }
  });

  // --- AI assist (fix error / rewrite selection) ---
  app.post<{ Body: AssistRequest }>("/sandbox/latex-assist", async (req, reply) => {
    try {
      const projectId = currentProjectId();
      return await runLatexAssist(req.body, projectId);
    } catch (err) {
      if (err instanceof AssistError) {
        reply.code(err.status);
        return { detail: err.status === 402 ? "budget-exceeded" : "assist-failed", message: err.message };
      }
      return handle(reply, err);
    }
  });
}
