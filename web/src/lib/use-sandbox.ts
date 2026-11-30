"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { withApiToken } from "@/lib/api-auth";

import {
  API_BASE,
  apiFetch,
  getActiveProjectId,
  useProjectScopeId,
} from "@/lib/projects";
import { getViewerDef } from "@/lib/viewers/registry";
import { tableDelimiter } from "@/lib/table-explorer";

export interface TreeNode {
  name: string;
  type: "file" | "directory" | "symlink";
  linkKind?: "file" | "directory";
  path: string;
  size?: number;
  children?: TreeNode[];
}

export type FileCategory =
  | "image"
  | "pdf"
  | "markdown"
  | "html"
  | "csv"
  | "notebook"
  | "fasta"
  | "biotable"
  | "latex"
  | "anndata"
  | "molecule2d"
  | "structure3d"
  | "massspec"
  | "arraydata"
  | "datatable"
  | "office"
  | "phylo"
  | "alignment"
  | "dicom"
  | "nifti"
  | "microscopy"
  | "text";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "svg", "webp", "bmp", "ico", "heic"]);

const FASTA_EXTS = new Set(["fasta", "fa", "faa", "fna", "ffn", "fastq", "fq"]);

const BIOTABLE_EXTS = new Set(["vcf", "bed", "gff", "gtf", "gff3", "sam", "tsv", "bcf"]);

const LATEX_EXTS = new Set(["tex", "latex"]);

const MOLECULE2D_EXTS = new Set(["smi", "smiles", "inchi", "mol", "sdf", "mol2"]);

const STRUCTURE3D_EXTS = new Set(["pdb", "ent", "cif", "mmcif", "xyz", "gro", "pdbqt"]);

const MASSSPEC_EXTS = new Set(["mzml", "mzxml", "mgf", "jdx", "dx"]);

const ARRAYDATA_EXTS = new Set(["h5", "hdf5", "parquet", "npy", "npz", "nc", "nc4", "cdf", "mat", "mtx", "fits", "fit", "fts"]);
const DATATABLE_EXTS = new Set(["xls", "arrow", "feather", "ipc", "jsonl", "ndjson", "sqlite", "sqlite3", "db", "duckdb"]);

const PHYLO_EXTS = new Set(["nwk", "newick", "tree", "nhx"]);

const ALIGNMENT_EXTS = new Set(["aln", "clustal", "sto", "stk", "phy", "phylip"]);

const MICROSCOPY_EXTS = new Set(["tif", "tiff"]);

export function fileCategory(name: string): FileCategory {
  const lower = name.toLowerCase();
  // Handle compound extensions like .h5ad.gz before the generic split
  if (lower.endsWith(".h5ad") || lower.endsWith(".h5ad.gz")) return "anndata";
  if (lower.endsWith(".nii") || lower.endsWith(".nii.gz")) return "nifti";
  if (lower.endsWith(".ome.tif") || lower.endsWith(".ome.tiff")) return "microscopy";
  const ext = lower.split(".").pop() ?? "";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (MICROSCOPY_EXTS.has(ext)) return "microscopy";
  if (ext === "dcm" || ext === "dicom") return "dicom";
  if (["docx", "pptx", "xlsx"].includes(ext)) return "office";
  if (ext === "pdf") return "pdf";
  if (ext === "md" || ext === "mdx") return "markdown";
  if (ext === "html" || ext === "htm") return "html";
  if (["csv", "tsv", "jsonl", "ndjson"].includes(ext)) return "csv";
  if (ext === "ipynb") return "notebook";
  if (FASTA_EXTS.has(ext)) return "fasta";
  if (BIOTABLE_EXTS.has(ext)) return "biotable";
  if (LATEX_EXTS.has(ext)) return "latex";
  if (MOLECULE2D_EXTS.has(ext)) return "molecule2d";
  if (STRUCTURE3D_EXTS.has(ext)) return "structure3d";
  if (MASSSPEC_EXTS.has(ext)) return "massspec";
  if (ARRAYDATA_EXTS.has(ext)) return "arraydata";
  if (DATATABLE_EXTS.has(ext)) return "datatable";
  if (PHYLO_EXTS.has(ext)) return "phylo";
  if (ALIGNMENT_EXTS.has(ext)) return "alignment";
  return "text";
}

export function rawFileUrl(path: string, projectId = getActiveProjectId()): string {
  const project = encodeURIComponent(projectId);
  return withApiToken(`${API_BASE}/sandbox/raw?path=${encodeURIComponent(path)}&project=${project}`);
}

export function anndataSummaryUrl(path: string, projectId = getActiveProjectId()): string {
  const project = encodeURIComponent(projectId);
  return withApiToken(`${API_BASE}/sandbox/anndata-summary?path=${encodeURIComponent(path)}&project=${project}`);
}

export function anndataEmbeddingUrl(
  path: string,
  key: string,
  color?: string | null,
  projectId = getActiveProjectId(),
): string {
  const params = new URLSearchParams({
    path,
    key,
    project: projectId,
  });
  if (color) params.set("color", color);
  return withApiToken(`${API_BASE}/sandbox/anndata-embedding.png?${params.toString()}`);
}

export function sciSummaryUrl(
  path: string,
  kind: string,
  projectId = getActiveProjectId(),
  selection?: { key?: string; slice?: number },
): string {
  const params = new URLSearchParams({ path, kind, project: projectId });
  if (selection?.key !== undefined) params.set("key", selection.key);
  if (selection?.slice !== undefined) params.set("slice", String(selection.slice));
  return withApiToken(`${API_BASE}/sandbox/sci-summary?${params.toString()}`);
}

export function sciRenderUrl(
  path: string,
  kind: string,
  index = 0,
  axis?: string,
  projectId = getActiveProjectId(),
): string {
  const params = new URLSearchParams({
    path, kind, index: String(index), project: projectId,
  });
  if (axis) params.set("axis", axis);
  return withApiToken(`${API_BASE}/sandbox/sci-render.png?${params.toString()}`);
}

/** Last segment of a sandbox-relative path (paths are always `/`-separated). */
function baseName(filePath: string): string {
  return filePath.split("/").pop() || filePath;
}

export function flattenFiles(node: TreeNode | null): string[] {
  if (!node) return [];
  const paths: string[] = [];
  function walk(current: TreeNode) {
    if (current.type === "file") paths.push(current.path);
    for (const child of current.children ?? []) walk(child);
  }
  walk(node);
  return paths;
}

/** Existing sandbox directories, including empty folders but excluding the root. */
export function flattenFolders(node: TreeNode | null): string[] {
  if (!node) return [];
  const paths: string[] = [];
  function walk(current: TreeNode) {
    if (current.type !== "directory") return;
    if (current.path) paths.push(current.path);
    for (const child of current.children ?? []) walk(child);
  }
  walk(node);
  return paths;
}

export interface Tab {
  path: string;
  content: string | null;
  loading: boolean;
  preview?: boolean;
  tableRevision?: string;
}

export type FileOpenMode = "preview" | "open";
export type TableSaveResult = "saved" | "conflict" | "too-large" | "error";

export interface SandboxPersistenceState {
  openPaths: string[];
  activePath: string | null;
  previewPath?: string;
}

export interface LatexCompileResult {
  success: boolean;
  pdf_path: string | null;
  log: string;
  diagnostics_log?: string;
  errors: string[];
  synctex: boolean;
}

const UPLOAD_CHUNK_SIZE = 8 * 1024 * 1024;

type ScopedFetch = (requestPath: string, init?: RequestInit) => Promise<Response>;

class ChunkedUploadUnavailableError extends Error {}

function browserUploadId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID().replace(/-/g, "");
  }
  return `web${Date.now().toString(36)}${Math.random().toString(36).slice(2, 14)}`;
}

function uploadRelativePath(file: File, relativePath?: string): string {
  const source = relativePath?.trim() ||
    (file as File & { webkitRelativePath?: string }).webkitRelativePath ||
    file.name;
  const parts = source
    .split(/[\\/]+/)
    .filter((part) => part && part !== "." && part !== ".." && !part.startsWith("."));
  return parts.length ? parts.join("/") : file.name;
}

async function uploadResponseDetail(res: Response): Promise<string> {
  const detail = (await res.json().catch(() => null)) as { detail?: string } | null;
  return detail?.detail || `Upload failed (${res.status})`;
}

async function uploadFileChunked(
  file: File,
  relativePath: string,
  scopedFetch: ScopedFetch,
): Promise<{ path: string; renamed: { from: string; to: string }[] } | null> {
  if (file.size > 1024 * 1024 * 1024) {
    throw new Error(`${file.name} exceeds the maximum upload size`);
  }

  const id = browserUploadId();
  const destination = uploadRelativePath(file, relativePath);
  let offset = 0;
  let final: { path: string; renamed: { from: string; to: string }[] } | null = null;

  do {
    const end = Math.min(offset + UPLOAD_CHUNK_SIZE, file.size);
    const params = new URLSearchParams({
      transferId: id,
      path: destination,
      filename: file.name,
      offset: String(offset),
      total: String(file.size),
    });
    if (end === file.size) params.set("last", "1");
    const res = await scopedFetch(`/sandbox/file?${params.toString()}`, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: file.slice(offset, end),
    });
    if (res.status === 404 && offset === 0) throw new ChunkedUploadUnavailableError();
    if (!res.ok) throw new Error(await uploadResponseDetail(res));

    const data = (await res.json().catch(() => null)) as {
      received?: number;
      complete?: boolean;
      path?: string;
      renamed?: { from: string; to: string }[];
    } | null;
    if (offset === 0 && data && typeof (data as { saved?: string }).saved === "string") {
      await scopedFetch(
        `/sandbox/file?path=${encodeURIComponent((data as { saved?: string }).saved ?? "")}`,
        { method: "DELETE" },
      );
      throw new ChunkedUploadUnavailableError();
    }
    if (!data || data.received !== end || (end === file.size && data.complete !== true)) {
      throw new Error("Upload progress did not match the file");
    }
    offset = data.received;
    if (data.complete) {
      if (!data.path) throw new Error("Upload completed without a path");
      final = { path: data.path, renamed: data.renamed ?? [] };
    }
  } while (offset < file.size);

  return final;
}

export function useSandbox(
  isActive = false,
  projectId?: string,
  initialState?: SandboxPersistenceState,
  onStateChange?: (state: SandboxPersistenceState) => void,
) {
  const contextProjectId = useProjectScopeId();
  const scopedProjectId = projectId ?? contextProjectId;
  const scopedFetch = useCallback(
    (requestPath: string, init: RequestInit = {}) =>
      apiFetch(requestPath, init, scopedProjectId),
    [scopedProjectId],
  );
  const [tree, setTree] = useState<TreeNode | null>(null);
  const initialOpenPaths = useRef(
    [...new Set(initialState?.openPaths ?? [])].filter((path) => !!path.trim()),
  );
  const initialActivePath =
    initialState?.activePath && initialOpenPaths.current.includes(initialState.activePath)
      ? initialState.activePath
      : initialOpenPaths.current[0] ?? null;
  const [tabs, setTabs] = useState<Tab[]>(() =>
    initialOpenPaths.current.map((path) => ({
      path, content: null, loading: true, preview: path === initialState?.previewPath,
    })),
  );
  const [activeTabPath, setActiveTabPath] = useState<string | null>(initialActivePath);
  const [uploading, setUploading] = useState(false);

  // Refs for synchronous reads inside callbacks (avoids stale closures)
  const tabsRef = useRef<Tab[]>(tabs);
  const updateTabs = useCallback((next: Tab[]) => {
    tabsRef.current = next;
    setTabs(next);
  }, []);
  const openPathsRef = useRef<Set<string>>(new Set(initialOpenPaths.current));
  const treeRequestRef = useRef<Promise<void> | null>(null);
  const treeEtagRef = useRef<string | null>(null);
  const fileEtags = useRef(new Map<string, string>());
  const fileRequests = useRef(new Map<string, { controller: AbortController; promise: Promise<void> }>());
  const fileGenerations = useRef(new Map<string, object>());
  const savingPaths = useRef(new Set<string>());
  const refreshRequest = useRef<Promise<void> | null>(null);
  const scopeEpoch = useRef(0);
  const invalidateFile = useCallback((path: string) => {
    fileRequests.current.get(path)?.controller.abort();
    fileRequests.current.delete(path);
    fileEtags.current.delete(path);
    fileGenerations.current.delete(path);
  }, []);
  useEffect(() => () => {
    for (const request of fileRequests.current.values()) request.controller.abort();
    fileRequests.current.clear();
    fileEtags.current.clear();
    fileGenerations.current.clear();
    scopeEpoch.current++;
    refreshRequest.current = null;
  }, [scopedProjectId]);

  useEffect(() => {
    onStateChange?.({
      openPaths: tabs.map((tab) => tab.path),
      activePath: activeTabPath,
      previewPath: tabs.find((tab) => tab.preview)?.path,
    });
  }, [activeTabPath, onStateChange, tabs]);

  const fetchTree = useCallback((): Promise<void> => {
    // Streaming and manual refreshes can land close together. Reuse the
    // current request instead of making the backend walk the same tree twice.
    if (treeRequestRef.current) return treeRequestRef.current;

    const request = (async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await scopedFetch(`/sandbox/tree`, {
          signal: controller.signal,
          headers: treeEtagRef.current
            ? { "If-None-Match": treeEtagRef.current }
            : undefined,
        });
        if (res.status === 304) return;
        if (!res.ok) return;
        const etag = res.headers?.get?.("etag");
        if (etag) treeEtagRef.current = etag;
        const data = await res.json() as TreeNode;
        setTree(data);
        const existingPaths = new Set(flattenFiles(data));
        const current = tabsRef.current;
        const next = current.filter((tab) => {
          if (existingPaths.has(tab.path)) return true;
          invalidateFile(tab.path);
          return false;
        });
        if (next.length !== current.length) {
          openPathsRef.current = new Set(next.map((tab) => tab.path));
          updateTabs(next);
          setActiveTabPath((active) =>
            active && existingPaths.has(active) ? active : next[0]?.path ?? null,
          );
        }
      } catch {
        // silently fail -- sandbox may not exist yet, or request timed out
      } finally {
        clearTimeout(timeout);
      }
    })();

    treeRequestRef.current = request;
    void request.finally(() => {
      if (treeRequestRef.current === request) treeRequestRef.current = null;
    });
    return request;
  }, [invalidateFile, scopedFetch, updateTabs]);

  const closeTab = useCallback((path: string) => {
    invalidateFile(path);
    openPathsRef.current.delete(path);
    const current = tabsRef.current;
    const idx = current.findIndex((t) => t.path === path);
    const newTabs = current.filter((t) => t.path !== path);
    updateTabs(newTabs);
    setActiveTabPath((prev) => {
      if (prev !== path) return prev;
      return newTabs[Math.min(idx, newTabs.length - 1)]?.path ?? null;
    });
  }, [invalidateFile, updateTabs]);

  const keepOpen = useCallback((path: string) => {
    const current = tabsRef.current;
    if (current.some((tab) => tab.path === path && tab.preview)) {
      updateTabs(current.map((tab) => tab.path === path ? { ...tab, preview: false } : tab));
    }
  }, [updateTabs]);

  // Fetch file body into an open tab, handling timeout/error bookkeeping.
  // Kept as its own callback so retryFile can reuse it without re-adding
  // the tab.
  const fetchFileContent = useCallback((path: string, refresh = false): Promise<void> => {
    if (savingPaths.current.has(path)) return Promise.resolve();
    const pending = fileRequests.current.get(path);
    if (pending) return pending.promise;
    const controller = new AbortController();
    const request = { controller, promise: Promise.resolve() };
    fileRequests.current.set(path, request);
    const generation = fileGenerations.current.get(path) ?? {};
    fileGenerations.current.set(path, generation);
    const isCurrent = () => fileGenerations.current.get(path) === generation;
    const update = (content: string, tableRevision?: string) => {
      if (!isCurrent()) return;
      let changed = false;
      const next = tabsRef.current.map((tab) => {
        if (tab.path !== path || (tab.content === content && tab.tableRevision === tableRevision && !tab.loading)) return tab;
        changed = true;
        return { ...tab, content, loading: false, tableRevision };
      });
      if (changed) updateTabs(next);
    };
    request.promise = (async () => {
      const timeout = setTimeout(() => controller.abort(), refresh ? 5000 : 20000);
      try {
        const etag = fileEtags.current.get(path);
        const res = await scopedFetch(`/sandbox/file?path=${encodeURIComponent(path)}`, {
          signal: controller.signal,
          headers: etag ? { "If-None-Match": etag } : undefined,
        });
        if (!isCurrent() || controller.signal.aborted || res.status === 304) return;
        const delimited = Boolean(tableDelimiter(path));
        const content = res.ok ? (delimited
          ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(await res.arrayBuffer())
          : await res.text()) : res.status === 413
          ? fileCategory(path) === "html"
            ? "[Error: HTML previews are limited to 8 MB. Use Download to access the complete file.]"
            : "[Error: This file exceeds the preview size limit (8 MB for CSV/TSV/JSON/JSONL/NDJSON, 512 KB for other text). Use Download to access the complete file.]"
          : `[Error: ${res.status} ${res.statusText}]`;
        if (!isCurrent() || controller.signal.aborted) return;
        const nextEtag = res.ok ? res.headers.get("etag") : null;
        if (nextEtag) fileEtags.current.set(path, nextEtag);
        else fileEtags.current.delete(path);
        update(content, res.ok && delimited ? res.headers.get("X-Content-SHA256") ?? undefined : undefined);
      } catch {
        if (!refresh && isCurrent()) {
          fileEtags.current.delete(path);
          openPathsRef.current.delete(path);
          update("[Error: Could not load file — click to retry]");
        }
      } finally {
        clearTimeout(timeout);
      }
    })();
    void request.promise.finally(() => {
      // A superseded request must not clear a newer request for the same file.
      if (fileRequests.current.get(path) === request) fileRequests.current.delete(path);
    });
    return request.promise;
  }, [scopedFetch, updateTabs]);

  useEffect(() => {
    for (const path of initialOpenPaths.current) {
      const name = path.split("/").pop() ?? "";
      const category = fileCategory(name);
      const definition = getViewerDef(category);
      const loadMode = definition
        ? definition.loadMode
        : category === "image" || category === "pdf" || category === "anndata"
          ? "none"
          : "text";
      if (loadMode === "text") {
        void fetchFileContent(path);
      } else {
        updateTabs(tabsRef.current.map((tab) => tab.path === path ? { ...tab, loading: false } : tab));
      }
    }
  }, [fetchFileContent, updateTabs]);

  const selectFile = useCallback(async (path: string, mode: FileOpenMode = "open") => {
    setActiveTabPath(path);
    if (mode === "open") keepOpen(path);
    if (openPathsRef.current.has(path)) return;

    const current = tabsRef.current;
    const existing = current.find((tab) => tab.path === path);
    const replaced = mode === "preview" && !existing ? current.find((tab) => tab.preview) : undefined;
    if (replaced) {
      invalidateFile(replaced.path);
      openPathsRef.current.delete(replaced.path);
    }
    openPathsRef.current.add(path);

    const name = path.split("/").pop() ?? "";
    const cat = fileCategory(name);
    const def = getViewerDef(cat);
    const loadMode = def
      ? def.loadMode
      : cat === "image" || cat === "pdf" || cat === "anndata" ? "none" : "text";
    const newTab: Tab = {
      path, content: null, loading: loadMode === "text", preview: existing ? existing.preview : mode === "preview",
    };
    const replacedPath = existing?.path ?? replaced?.path;
    updateTabs(replacedPath ? current.map((tab) => tab.path === replacedPath ? newTab : tab) : [...current, newTab]);
    if (loadMode === "text") await fetchFileContent(path);
  }, [fetchFileContent, invalidateFile, keepOpen, updateTabs]);

  const retryFile = useCallback(async (path: string) => {
    invalidateFile(path);
    openPathsRef.current.add(path);
    updateTabs(tabsRef.current.map((tab) => tab.path === path ? { ...tab, content: null, loading: true } : tab));
    await fetchFileContent(path);
  }, [fetchFileContent, invalidateFile, updateTabs]);

  const uploadFiles = useCallback(
    async (files: FileList | File[], paths?: string[]): Promise<string[]> => {
      if (!files.length) return [];
      setUploading(true);
      try {
        const arr = Array.from(files);

        const legacyUpload = async (start: number) => {
          const body = new FormData();
          for (let i = start; i < arr.length; i++) {
            body.append("files", arr[i]);
            body.append(
              "paths",
              paths?.[i] ||
                (arr[i] as File & { webkitRelativePath?: string }).webkitRelativePath ||
                "",
            );
          }
          const res = await scopedFetch(`/sandbox/upload`, { method: "POST", body });
          if (!res.ok) throw new Error(await uploadResponseDetail(res));
          const data = (await res.json()) as {
            uploaded?: string[];
            renamed?: { from: string; to: string }[];
          };
          return {
            uploaded: data.uploaded ?? [],
            renamed: data.renamed ?? [],
          };
        };

        const uploaded: string[] = [];
        const renamed: { from: string; to: string }[] = [];
        for (let i = 0; i < arr.length; i++) {
          try {
            const result = await uploadFileChunked(
              arr[i],
              paths?.[i] ||
                (arr[i] as File & { webkitRelativePath?: string }).webkitRelativePath ||
                "",
              scopedFetch,
            );
            if (result) {
              uploaded.push(result.path);
              renamed.push(...result.renamed);
            }
          } catch (err) {
            if (!(err instanceof ChunkedUploadUnavailableError)) throw err;
            const fallback = await legacyUpload(i);
            uploaded.push(...fallback.uploaded);
            renamed.push(...fallback.renamed);
            break;
          }
        }
        await fetchTree();
        // The backend parks an upload beside a same-named file rather than
        // overwriting it. Say so, or the user is left looking for a file that
        // isn't where they expect and assuming their original was replaced.
        if (renamed.length === 1) {
          toast.info(`"${baseName(renamed[0].from)}" already existed`, {
            description: `Saved as "${baseName(renamed[0].to)}" so the original is untouched.`,
          });
        } else if (renamed.length > 1) {
          toast.info(`${renamed.length} files already existed`, {
            description: "They were saved under numbered names so the originals are untouched.",
          });
        }
        return uploaded;
      } catch (err) {
        // Silently returning [] made a rejected upload (too large, backend
        // down) look like a no-op the user could only detect by hunting the
        // file tree.
        toast.error("Upload failed", {
          description: err instanceof Error ? err.message : "The files were not saved.",
        });
        return [];
      } finally {
        setUploading(false);
      }
    },
    [fetchTree, scopedFetch],
  );

  const saveText = useCallback(async (path: string, content: string, revision?: string): Promise<TableSaveResult> => {
    if (savingPaths.current.has(path)) return "error";
    savingPaths.current.add(path);
    invalidateFile(path);
    try {
      const res = await scopedFetch(
        `/sandbox/file?path=${encodeURIComponent(path)}`,
        { method: "PUT", body: content, headers: {
          "Content-Type": "text/plain; charset=utf-8",
          ...(revision ? { "If-Match": revision } : {}),
        } }
      );
      if (res.ok) {
        const tableRevision = res.headers.get("X-Content-SHA256") ?? undefined;
        updateTabs(tabsRef.current.map((tab) => tab.path === path ? { ...tab, content, tableRevision } : tab));
      }
      if (res.ok) return "saved";
      if (res.status === 412) return "conflict";
      return res.status === 413 ? "too-large" : "error";
    } catch {
      return "error";
    } finally {
      invalidateFile(path);
      savingPaths.current.delete(path);
    }
  }, [invalidateFile, scopedFetch, updateTabs]);

  const saveFile = useCallback(async (path: string, content: string): Promise<boolean> => {
    const saved = await saveText(path, content) === "saved";
    if (saved && tableDelimiter(path)) void fetchFileContent(path, true);
    return saved;
  }, [fetchFileContent, saveText]);

  const saveTableFile = useCallback(async (path: string, content: string, revision: string) => {
    const result = await saveText(path, content, revision);
    if (result === "conflict") void fetchFileContent(path, true);
    return result;
  }, [fetchFileContent, saveText]);

  const saveImageBlob = useCallback(async (path: string, blob: Blob): Promise<boolean> => {
    try {
      const res = await scopedFetch(
        `/sandbox/file?path=${encodeURIComponent(path)}`,
        { method: "PUT", body: blob }
      );
      return res.ok;
    } catch {
      return false;
    }
  }, [scopedFetch]);

  const deleteFile = useCallback(
    async (path: string) => {
      try {
        const res = await scopedFetch(
          `/sandbox/file?path=${encodeURIComponent(path)}`,
          { method: "DELETE" }
        );
        if (!res.ok) return;
        closeTab(path);
        await fetchTree();
      } catch {
        // silently fail
      }
    },
    [fetchTree, closeTab, scopedFetch]
  );

  const deleteDir = useCallback(
    async (path: string) => {
      try {
        const res = await scopedFetch(
          `/sandbox/directory?path=${encodeURIComponent(path)}`,
          { method: "DELETE" }
        );
        if (!res.ok) return;
        // Close all tabs under this directory
        const toClose = tabsRef.current
          .filter((t) => t.path === path || t.path.startsWith(path + "/"))
          .map((t) => t.path);
        for (const p of toClose) closeTab(p);
        await fetchTree();
      } catch {
        // silently fail
      }
    },
    [fetchTree, closeTab, scopedFetch]
  );

  const downloadDir = useCallback((path: string) => {
    const project = encodeURIComponent(scopedProjectId);
    const a = document.createElement("a");
    a.href = withApiToken(`${API_BASE}/sandbox/download-dir?path=${encodeURIComponent(path)}&project=${project}`);
    a.download = "";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [scopedProjectId]);

  const downloadFile = useCallback((path: string) => {
    const project = encodeURIComponent(scopedProjectId);
    const a = document.createElement("a");
    a.href = withApiToken(`${API_BASE}/sandbox/download?path=${encodeURIComponent(path)}&project=${project}`);
    a.download = "";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [scopedProjectId]);

  const downloadAll = useCallback(() => {
    const project = encodeURIComponent(scopedProjectId);
    const a = document.createElement("a");
    a.href = withApiToken(`${API_BASE}/sandbox/download-all?project=${project}`);
    a.download = "sandbox.zip";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [scopedProjectId]);

  const moveItem = useCallback(
    async (src: string, dest: string): Promise<boolean> => {
      try {
        const res = await scopedFetch(`/sandbox/move`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ src, dest }),
        });
        if (!res.ok) return false;

        // Remap any open tabs whose paths were under the old location
        const current = tabsRef.current;
        const updated = current.map((t) => {
          if (t.path === src || t.path.startsWith(src + "/")) invalidateFile(t.path);
          if (t.path === src) return { ...t, path: dest };
          if (t.path.startsWith(src + "/"))
            return { ...t, path: dest + t.path.slice(src.length) };
          return t;
        });
        const pathsChanged = updated.some((t, i) => t.path !== current[i].path);
        if (pathsChanged) {
          openPathsRef.current = new Set(updated.map((t) => t.path));
          updateTabs(updated);
          setActiveTabPath((prev) => {
            if (prev === src) return dest;
            if (prev && prev.startsWith(src + "/"))
              return dest + prev.slice(src.length);
            return prev;
          });
        }

        await fetchTree();
        return true;
      } catch {
        return false;
      }
    },
    [fetchTree, invalidateFile, scopedFetch, updateTabs]
  );

  const renameItem = useCallback(
    async (oldPath: string, newName: string): Promise<boolean> => {
      const parent = oldPath.includes("/") ? oldPath.slice(0, oldPath.lastIndexOf("/")) : "";
      const dest = parent ? `${parent}/${newName}` : newName;
      return moveItem(oldPath, dest);
    },
    [moveItem]
  );

  const createDir = useCallback(
    async (path: string): Promise<boolean> => {
      try {
        const res = await scopedFetch(`/sandbox/mkdir`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path }),
        });
        if (!res.ok) return false;
        await fetchTree();
        return true;
      } catch {
        return false;
      }
    },
    [fetchTree, scopedFetch]
  );

  const compileLatex = useCallback(
    async (path: string, engine = "pdflatex"): Promise<LatexCompileResult> => {
      try {
        const res = await scopedFetch(`/sandbox/compile-latex`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path, engine }),
        });
        if (!res.ok) {
          const detail = await res.text();
          return { success: false, pdf_path: null, log: detail, errors: [detail], synctex: false };
        }
        return (await res.json()) as LatexCompileResult;
      } catch (e) {
        const msg = e instanceof Error ? e.message : "Network error";
        return { success: false, pdf_path: null, log: msg, errors: [msg], synctex: false };
      }
    },
    [scopedFetch],
  );

  const refreshOpenTabs = useCallback((): Promise<void> => {
    if (refreshRequest.current) return refreshRequest.current;
    const queue = tabsRef.current.filter((tab) => {
      const cat = fileCategory(tab.path);
      const def = getViewerDef(cat);
      return (def ? def.loadMode : ["image", "pdf", "anndata"].includes(cat) ? "none" : "text") === "text";
    });
    // Small bounded fan-out: one slow file doesn't block all other previews.
    const epoch = scopeEpoch.current;
    const worker = async () => {
      for (let tab = queue.shift(); tab; tab = queue.shift()) {
        if (scopeEpoch.current !== epoch) return;
        if (openPathsRef.current.has(tab.path)) await fetchFileContent(tab.path, true);
      }
    };
    const request = Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker)).then(() => {});
    refreshRequest.current = request;
    void request.finally(() => {
      if (refreshRequest.current === request) refreshRequest.current = null;
    });
    return request;
  }, [fetchFileContent]);

  useEffect(() => {
    // Hidden project workspaces stay mounted so their live chat streams can
    // finish, but they must not keep scanning their sandboxes in the
    // background. React reruns this effect and performs an immediate catch-up
    // when the project becomes active again.
    if (!isActive) return;

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;

    // The fast, live refresh during a run is driven elsewhere (page.tsx polls
    // at 1.5s while any tab streams, and refreshes once on turn completion).
    // This base loop is just a slow safety net for changes made outside the
    // app (e.g. the user editing files on disk). Polling hard every 3s while
    // idle — and especially while the tab is hidden — was pure waste, so we
    // back off to 15s and skip entirely when the tab isn't visible. The
    // visibilitychange handler below does an immediate catch-up on return.
    const IDLE_MS = 15000;
    const tick = async () => {
      if (cancelled) return;
      if (typeof document !== "undefined" && document.hidden) {
        timer = setTimeout(tick, IDLE_MS);
        return;
      }
      await fetchTree();
      if (!cancelled) await refreshOpenTabs();
      if (!cancelled) timer = setTimeout(tick, IDLE_MS);
    };

    tick();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isActive, fetchTree, refreshOpenTabs]);

  useEffect(() => {
    if (!isActive) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void fetchTree();
        void refreshOpenTabs();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [fetchTree, isActive, refreshOpenTabs]);

  return {
    tree,
    tabs,
    activeTabPath,
    uploading,
    fetchTree,
    selectFile,
    keepOpen,
    retryFile,
    closeTab,
    saveFile,
    saveTableFile,
    saveImageBlob,
    uploadFiles,
    deleteFile,
    deleteDir,
    downloadFile,
    downloadDir,
    downloadAll,
    moveItem,
    renameItem,
    createDir,
    refreshOpenTabs,
    compileLatex,
  };
}
