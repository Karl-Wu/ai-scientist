/** Compare installed Pi SDKs without credentials or external requests.
 * Usage: node scripts/benchmark-pi-runtime.mjs <baseline-node_modules> [candidate-node_modules] [runs=7] [sizeMiB=96]
 * The optional candidate is measured on the same fixture, with alternating run order.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const FILE = "fixture.txt";
const NEEDLE = "PI_RUNTIME_NEEDLE";
const MATCH_LINE = 259;
const READ_OFFSET = 257;
const READ_LIMIT = 128;
const GREP_CONTEXT = 2;
const LINE_BODY = "synthetic SQL export and diagnostic log ".repeat(5).trimEnd();
const PROVIDERS = ["openai", "azure", "openai-codex"];
const MODEL_IDS = ["gpt-6.2-sol", "gpt-6.2-astra"];
const METRICS = ["latencyMs", "processPeakRssMiB", "outputBytes"];

function fixtureLine(line) {
  const marker = line === MATCH_LINE ? ` ${NEEDLE} 多字节文本` : "";
  return `${String(line).padStart(8, "0")} ${LINE_BODY}${marker}`;
}

function writeFixture(dir, sizeMiB) {
  const targetBytes = sizeMiB * 1024 * 1024;
  const fd = openSync(join(dir, FILE), "w");
  const hash = createHash("sha256");
  let bytes = 0;
  let lines = 0;
  try {
    while (bytes < targetBytes) {
      const chunk = Buffer.from(Array.from({ length: 4096 }, () => `${fixtureLine(++lines)}\n`).join(""));
      let offset = 0;
      while (offset < chunk.length) offset += writeSync(fd, chunk, offset);
      bytes += chunk.length;
      hash.update(chunk);
    }
  } finally {
    closeSync(fd);
  }
  return { bytes, lines, sha256: hash.digest("hex") };
}

function expectedOutput(suite) {
  if (suite === "read") {
    return Array.from({ length: READ_LIMIT }, (_, i) => fixtureLine(READ_OFFSET + i)).join("\n");
  }
  return Array.from({ length: GREP_CONTEXT * 2 + 1 }, (_, i) => {
    const line = MATCH_LINE - GREP_CONTEXT + i;
    const delimiter = line === MATCH_LINE ? ":" : "-";
    return `${FILE}${delimiter}${line}${delimiter} ${fixtureLine(line)}`;
  }).join("\n");
}

function exactModule(modules, packageName, subpath = ".") {
  const packageDir = join(modules, packageName);
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  const exported = manifest.exports[subpath];
  const entry = typeof exported === "string" ? exported : exported?.import;
  assert(entry, `${packageName} does not export ${subpath} for ESM`);
  const resolved = realpathSync(resolve(packageDir, entry));
  const inside = relative(modules, resolved);
  assert(!isAbsolute(inside) && !inside.startsWith(`..${sep}`), `${packageName} resolved outside ${modules}`);
  return pathToFileURL(resolved).href;
}

async function measure(modules, dir, suite) {
  if (suite === "catalog") {
    const { getModels } = await import(exactModule(modules, "@earendil-works/pi-ai", "./compat"));
    return Object.fromEntries(PROVIDERS.map(provider => {
      const models = getModels(provider);
      return [provider, Object.fromEntries(MODEL_IDS.map(id => {
        const model = models.find(item => item.id === id);
        return [id, model ? { contextWindow: model.contextWindow, maxTokens: model.maxTokens } : null];
      }))];
    }));
  }

  const { createReadTool, createGrepTool } = await import(exactModule(modules, "@earendil-works/pi-coding-agent"));
  const tool = suite === "read" ? createReadTool(dir) : createGrepTool(dir);
  const parameters = suite === "read"
    ? { path: FILE, offset: READ_OFFSET, limit: READ_LIMIT }
    : { path: FILE, pattern: NEEDLE, literal: true, context: GREP_CONTEXT };
  const before = performance.now();
  const result = await tool.execute(`pi-benchmark-${suite}`, parameters, AbortSignal.timeout(60_000));
  const latencyMs = performance.now() - before;
  const processPeakRssMiB = process.resourceUsage().maxRSS / 1024;
  const content = result.content.find(block => block.type === "text")?.text;
  assert(content, `${suite} returned no text`);
  const expected = expectedOutput(suite);
  // `read` appends version-specific continuation text. Verify selected bytes
  // in order, and verify that its footer gives the correct next line.
  if (suite === "read") {
    const [actual, footer = ""] = content.split("\n\n", 2);
    assert.equal(actual, expected);
    assert.match(footer, new RegExp(`offset=${READ_OFFSET + READ_LIMIT}\\b`));
  } else {
    assert.equal(content, expected);
  }
  return { latencyMs, processPeakRssMiB, outputBytes: Buffer.byteLength(content) };
}

function runWorker(modules, dir, suite) {
  const env = { ...process.env, PI_CODING_AGENT_DIR: join(dir, "pi-profile") };
  delete env.RIPGREP_CONFIG_PATH;
  const worker = spawnSync(process.execPath, [SCRIPT_PATH, "--worker", modules, dir, suite], {
    encoding: "utf8", env, timeout: 75_000,
  });
  if (worker.error) throw worker.error;
  if (worker.status !== 0) throw new Error(`${suite} worker failed (${worker.signal ?? worker.status}): ${worker.stderr.trim()}`);
  return JSON.parse(worker.stdout);
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function summarize(samples) {
  return Object.fromEntries(METRICS.map(metric => {
    const values = samples.map(sample => sample[metric]);
    return [metric, { median: median(values), min: Math.min(...values), max: Math.max(...values) }];
  }));
}

function versionFor(modules, name) {
  return JSON.parse(readFileSync(join(modules, `@earendil-works/${name}/package.json`), "utf8")).version;
}

function main(baselinePath, candidatePath, runsRaw, sizeRaw) {
  assert(baselinePath, "Pass the baseline node_modules directory as the first argument");
  const runs = Number(runsRaw ?? 7);
  const sizeMiB = Number(sizeRaw ?? 96);
  assert(Number.isInteger(runs) && runs > 0 && runs <= 100, "Runs must be between 1 and 100");
  assert(Number.isInteger(sizeMiB) && sizeMiB >= 8 && sizeMiB <= 512, "Size must be between 8 and 512 MiB");
  const modules = [baselinePath, candidatePath].filter(Boolean).map(path => realpathSync(resolve(path)));
  const versions = modules.map(dir => {
    const version = versionFor(dir, "pi-coding-agent");
    for (const dependency of ["pi-ai", "pi-agent-core"]) {
      assert.equal(versionFor(dir, dependency), version, `Mixed Pi SDK versions in ${dir}`);
    }
    return version;
  });
  assert.equal(new Set(versions).size, versions.length, "Pass different Pi SDK versions");
  const rg = spawnSync("rg", ["--version"], { encoding: "utf8" });
  assert.equal(rg.status, 0, "ripgrep must be installed on PATH");
  const dir = mkdtempSync(join(tmpdir(), "kady-pi-benchmark-"));
  try {
    const fixture = writeFixture(dir, sizeMiB);
    const results = Object.fromEntries(versions.map((version, i) => [version, { catalog: runWorker(modules[i], dir, "catalog") }]));
    for (const suite of ["read", "grep"]) {
      for (const [i, version] of versions.entries()) {
        runWorker(modules[i], dir, suite);
        results[version][suite] = { samples: [] };
      }
      for (let run = 0; run < runs; run++) {
        const order = versions.length === 1 ? [0] : run % 2 === 0 ? [0, 1] : [1, 0];
        for (const i of order) results[versions[i]][suite].samples.push(runWorker(modules[i], dir, suite));
      }
      for (const version of versions) results[version][suite].summary = summarize(results[version][suite].samples);
    }
    const deltas = {};
    if (versions.length === 2) {
      const [base, candidate] = versions.map(version => results[version]);
      for (const suite of ["read", "grep"]) {
        deltas[suite] = Object.fromEntries(METRICS.map(metric => [metric, {
          medianPairedChange: median(base[suite].samples.map((sample, i) => candidate[suite].samples[i][metric] - sample[metric])),
          medianPairedChangePct: median(base[suite].samples.map((sample, i) =>
            100 * (candidate[suite].samples[i][metric] - sample[metric]) / sample[metric])),
        }]));
      }
    }
    console.log(JSON.stringify({
      environment: { node: process.version, platform: process.platform, arch: process.arch, ripgrep: rg.stdout.split("\n")[0] },
      fixture, runs, read: { offset: READ_OFFSET, limit: READ_LIMIT }, grep: { context: GREP_CONTEXT },
      method: "One warmup per tool per version, one new Node process per measurement, shared warm filesystem cache. Tool latency excludes SDK loading. Peak RSS includes the Node SDK process and excludes child ripgrep. No model requests. Each result must exactly match the generated fixture excerpt.",
      versions, results, deltas,
    }, null, 2));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--worker") console.log(JSON.stringify(await measure(...process.argv.slice(3))));
else main(...process.argv.slice(2));
