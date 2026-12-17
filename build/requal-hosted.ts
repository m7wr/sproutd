#!/usr/bin/env bun
// GitHub-hosted requalification orchestration for the public sproutd repository (tightened Option A).
//
// The workflow runs this script in these roles:
//   plan                  warm the public CLI and examples caches and write plan metadata (no generation build)
//   build                 rebuild the hardened generation locally on this runner from public source + the two Cloud headers
//   shard <0..7>          run this shard's tasks locally on one fresh ubuntu-latest runner
//   density               merge the corpus shards' payloads and run the same-runner A/B/A/B gate on this runner
//   fetch-base URL PATH   fetch the production density base payload (private Cloud URL uses the per-job read token)
//   gate                  reconcile every shard result, compare with test/requal-expected.json, write one report
//
// No hardened generation, native-host binary or build log is ever uploaded or cached: every shard
// job and the density job rebuilds the generation locally and asserts its manifests and expected
// digests. The only artifacts are non-hardened gate results (result JSON, density prep payloads
// without runtime binaries, parity answers, A5 build json, smoke result lines, density result and
// the gate report). Build logs are captured to a private temp file, parsed, and deleted; only a
// success/digest line or a generic failure is printed.
//
// A task is a Bash script run from the repository root with Bun 1.4.5 on PATH, copied from the
// sharded Boat driver (requal-shard.ts) with only host-path changes. Gate semantics and expected
// values are unchanged.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const OUT = join(ROOT, "out/requal-hosted");
const EXPORT = join(OUT, "export");
const LOGS = join(OUT, "logs");
const RESULTS = join(OUT, "results");
const SPECS = join(OUT, "specs");
const DOWNLOADS = join(OUT, "downloads");
const PRIVATE = join(ROOT, "out/requal-hosted-private");
const GENERATION = join(ROOT, "out/requal/generation");
const WCLI = join(ROOT, "out/requal-cli");
const CLOUD_OVERLAY_REV = "4bd427ff2d74cd69ce0e3035200d8d9d9109dc69";
const OVERLAY_HEADERS = [
  { rel: "src/sandbox-hardened.h", sha256: "507115351e66b5e1f0b7ed7279fc19368d9e08a05c0ffbe03eb915895cdbfb50" },
  { rel: "src/quota-common.h", sha256: "964eca90d3c5c1c69f09535710a23383565c6dba550283d7d79664dd22e851b8" },
] as const;
const HARDENED_TARGET = "x86_64-linux-gnu.2.31";
const DEFAULT_EXPECTED = process.env.REQUAL_EXPECTED || "test/requal-expected.json";
const CORPUS_SHARDS = Math.max(1, Math.min(32, Number(process.env.REQUAL_CORPUS_SHARDS || "14")));
const A5_SHARDS = 2;
const PARITY_SHARDS = 10;
const SMOKE_GROUPS = 6;
const SHARDS = 8;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

class BuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BuildError";
  }
}

type BuildSummary = {
  out?: string;
  channel: string;
  provider?: string;
  target?: string;
  abi: string;
  matchesExpected?: boolean | null;
  "module-a.so": string;
  "libsprout-native.so": string;
  "native-host": string;
};
type ScanTaskSpec = {
  taskName: string;
  label: string;
  spec: string;
  specLength: number;
  allowRejected: (number | string)[];
  failFast: boolean;
  probeUnits: boolean;
};

function ensureDirs(): void {
  for (const d of [OUT, EXPORT, LOGS, RESULTS, SPECS, DOWNLOADS]) mkdirSync(d, { recursive: true });
}
function shq(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}
function numSort(a: number | string, b: number | string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return String(a).localeCompare(String(b));
}
function markerValue(out: string, marker: string): string | undefined {
  const at = out.indexOf(marker);
  if (at < 0) return undefined;
  const rest = out.slice(at + marker.length);
  const nl = rest.indexOf("\n");
  return (nl < 0 ? rest : rest.slice(0, nl)).trim();
}
function extractJsonObject(text: string): any {
  for (let end = text.lastIndexOf("}"); end >= 0; end = text.lastIndexOf("}", end - 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = end; i >= 0; i--) {
      const c = text[i]!;
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "}") depth++;
      else if (c === "{") {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(text.slice(i, end + 1));
          } catch {
            break;
          }
        }
      }
    }
  }
  return undefined;
}
function gitOut(cwd: string, args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
}
function fileHex(relPath: string): string {
  return createHash("sha256").update(readFileSync(join(ROOT, relPath))).digest("hex");
}
function sourceTreeHash(): string {
  const skipDir = new Set([".git", "node_modules", "out", "benchmarks", "history", "prototype", "docs", "kit", "deploy", "__pycache__"]);
  const hash = createHash("sha256");
  const visit = (dir: string, relDir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name === ".DS_Store" || name.startsWith("._")) continue;
      const abs = join(dir, name);
      const relPath = relDir ? `${relDir}/${name}` : name;
      let st;
      try {
        st = statSync(abs);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (skipDir.has(name)) continue;
        visit(abs, relPath);
      } else if (st.isFile()) {
        hash.update(relPath);
        hash.update("\0");
        hash.update(String(st.size));
        hash.update("\0");
        hash.update(readFileSync(abs));
        hash.update("\0");
      }
    }
  };
  visit(ROOT, "");
  return hash.digest("hex");
}
function expectedFile(): string {
  return resolve(ROOT, DEFAULT_EXPECTED);
}
function loadExpected(): { path: string; data: any } {
  const path = expectedFile();
  if (!existsSync(path)) throw new Error(`expected file missing: ${DEFAULT_EXPECTED}`);
  return { path, data: JSON.parse(readFileSync(path, "utf8")) };
}
function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
function loadBuildExpected(): { abi: string; "module-a.so": string; "libsprout-native.so": string; "native-host": string } {
  const path = join(ROOT, "inputs/expected.json");
  if (!existsSync(path)) throw new BuildError("inputs/expected.json is missing");
  let data: any;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new BuildError("inputs/expected.json is not valid JSON");
  }
  const g = data?.generation;
  for (const k of ["abi", "module-a.so", "libsprout-native.so", "native-host"]) {
    if (typeof g?.[k] !== "string" || !/^[0-9a-f]{64}$/.test(g[k])) throw new BuildError(`inputs/expected.json: generation.${k} is missing or invalid`);
  }
  return {
    abi: g.abi,
    "module-a.so": g["module-a.so"],
    "libsprout-native.so": g["libsprout-native.so"],
    "native-host": g["native-host"],
  };
}
function digestsOf(s: BuildSummary): { abi: string; "module-a.so": string; "libsprout-native.so": string; "native-host": string } {
  return { abi: s.abi, "module-a.so": s["module-a.so"], "libsprout-native.so": s["libsprout-native.so"], "native-host": s["native-host"] };
}
function publicBuildSummary(s: BuildSummary): BuildSummary {
  return {
    channel: s.channel,
    provider: s.provider,
    target: s.target,
    abi: s.abi,
    matchesExpected: s.matchesExpected,
    "module-a.so": s["module-a.so"],
    "libsprout-native.so": s["libsprout-native.so"],
    "native-host": s["native-host"],
  };
}
function assertOverlayHeaders(): void {
  for (const h of OVERLAY_HEADERS) {
    const path = join(ROOT, h.rel);
    if (!existsSync(path)) throw new BuildError(`required overlay header is missing: ${h.rel}`);
    if (sha256File(path) !== h.sha256) throw new BuildError(`overlay header does not match Cloud commit ${CLOUD_OVERLAY_REV}: ${h.rel}`);
  }
}
function assertHardenedManifest(outDirRel: string, expectedAbi: string): void {
  for (const rel of ["generation/manifest.json", "generation/native-host/manifest.json"]) {
    const path = join(ROOT, outDirRel, rel);
    if (!existsSync(path)) throw new BuildError(`manifest missing after build: ${rel}`);
    let m: any;
    try {
      m = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      throw new BuildError(`manifest unreadable after build: ${rel}`);
    }
    if (m?.provider !== "hardened") throw new BuildError(`manifest records provider ${String(m?.provider ?? "none")}, expected hardened`);
  }
  const root = JSON.parse(readFileSync(join(ROOT, outDirRel, "generation/manifest.json"), "utf8")) as { abi?: string; provider?: string };
  if (root.abi !== expectedAbi) throw new BuildError("generation manifest abi does not match the build summary");
  if (root.provider !== "hardened") throw new BuildError("generation manifest provider is not hardened");
}
function buildGeneration(outDirRel: string, envOverrides: NodeJS.ProcessEnv = {}, timeoutMs = 3600000): { summary: BuildSummary; digests: { abi: string; "module-a.so": string; "libsprout-native.so": string; "native-host": string }; wallSec: number; startedAt: string; finishedAt: string } {
  assertOverlayHeaders();
  const expected = loadBuildExpected();
  const privateDir = mkdtempSync(join(tmpdir(), "sproutd-requal-build-"));
  const logPath = join(privateDir, "build.log");
  const fd = openSync(logPath, "w", 0o600);
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  let status: number | null = null;
  let signal: string | null = null;
  let finished = 0;
  let finishedAt = "";
  let text = "";
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, ...envOverrides };
    delete env.SPROUTD_REQUIRE_CLOSED;
    env.SPROUTD_PROVIDER = "hardened";
    env.SPROUTD_TARGET = HARDENED_TARGET;
    try {
      const r = spawnSync(process.execPath || "bun", ["build/build.ts", outDirRel], {
        cwd: ROOT,
        env,
        stdio: ["ignore", fd, fd],
        timeout: timeoutMs,
      });
      status = r.status;
      signal = r.signal;
    } finally {
      try {
        closeSync(fd);
      } catch {
        /* closed */
      }
    }
    finished = Date.now();
    finishedAt = new Date(finished).toISOString();
    text = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
  } finally {
    rmSync(privateDir, { recursive: true, force: true });
  }
  if (!finished) {
    finished = Date.now();
    finishedAt = new Date(finished).toISOString();
  }
  if (status !== 0) throw new BuildError(`generation build failed (exit ${status ?? signal ?? "unknown"})`);
  const summary = extractJsonObject(text) as BuildSummary | undefined;
  if (!summary?.abi || !summary["native-host"] || !summary["module-a.so"] || !summary["libsprout-native.so"]) throw new BuildError("generation build produced no summary");
  if (summary.channel !== "alpha-28") throw new BuildError(`generation channel is ${String(summary.channel)}, expected alpha-28`);
  if (summary.provider !== "hardened") throw new BuildError(`generation provider is ${String(summary.provider ?? "none")}, expected hardened`);
  if (summary.target !== HARDENED_TARGET) throw new BuildError(`generation target is ${String(summary.target ?? "none")}, expected ${HARDENED_TARGET}`);
  const got = digestsOf(summary);
  for (const k of ["abi", "module-a.so", "libsprout-native.so", "native-host"] as const) {
    if (got[k] !== expected[k]) throw new BuildError(`generation digest mismatch: ${k}`);
  }
  if (summary.matchesExpected !== true) throw new BuildError("generation does not match inputs/expected.json");
  assertHardenedManifest(outDirRel, expected.abi);
  return { summary: publicBuildSummary(summary), digests: got, wallSec: Math.round((finished - started) / 100) / 10, startedAt, finishedAt };
}
function localSpecLength(relOrAbs: string): number {
  const data = JSON.parse(readFileSync(resolve(ROOT, relOrAbs), "utf8"));
  if (!Array.isArray(data)) throw new Error(`${relOrAbs} is not a spec array`);
  return data.length;
}
function corpusRanges(count: number): { lo: number; hi: number }[] {
  const workload = JSON.parse(readFileSync(join(ROOT, "test/corpus/density-workloads.json"), "utf8")) as unknown[];
  return Array.from({ length: count }, (_, i) => ({
    lo: Math.floor((workload.length * i) / count),
    hi: Math.floor((workload.length * (i + 1)) / count),
  }));
}
function writeSpecs(): void {
  mkdirSync(SPECS, { recursive: true });
  const workload = JSON.parse(readFileSync(join(ROOT, "test/corpus/density-workloads.json"), "utf8")) as unknown[];
  for (let i = 0; i < CORPUS_SHARDS; i++) {
    const lo = Math.floor((workload.length * i) / CORPUS_SHARDS);
    const hi = Math.floor((workload.length * (i + 1)) / CORPUS_SHARDS);
    writeFileSync(join(SPECS, `requal-shard-corpus-${i}.json`), JSON.stringify(workload.slice(lo, hi)));
  }
}
function specRel(i: number): string {
  return `out/requal-hosted/specs/requal-shard-corpus-${i}.json`;
}
function passEnvLines(): string {
  const lines: string[] = [];
  for (const name of [
    "SPROUTD_PROVIDER",
    "SPROUTD_REQUIRE_CLOSED",
    "SPROUTD_TARGET",
    "SPROUTD_COMPAT_TIMEOUT_S",
    "SPROUTD_COMPILE_RAM_MB",
    "SPROUTD_LINK_SPLIT_KB",
    "REQUAL_JOBS",
    "SPROUTD_EXAMPLES_CACHE",
    "SPROUTD_CACHE",
  ]) {
    const v = process.env[name];
    if (v !== undefined && v !== "" && /^[A-Za-z0-9_.:/=+-]+$/.test(v)) lines.push(`export ${name}=${shq(v)}`);
  }
  return lines.join("\n");
}
function envPreamble(): string {
  return `export PATH="$HOME/.bun/bin:$PATH"
BUN_BIN=$(command -v bun)
export SPROUTD_BUN="$BUN_BIN"
export SB_BUN="$BUN_BIN"
export SPROUTD_CACHE="\${SPROUTD_CACHE:-$HOME/.cache/sproutd}"
${passEnvLines()}
cd ${shq(ROOT)}`;
}

interface RunResult {
  code: number;
  out: string;
  err: string;
  all: string;
  wallSec: number;
  startedAt: string;
  finishedAt: string;
}
function runShell(name: string, script: string, timeoutMs = 3600000): RunResult {
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const r = spawnSync("bash", ["-c", script], {
    cwd: ROOT,
    env: { ...process.env, REQUAL_ROOT: ROOT },
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 128 * 1024 * 1024,
  });
  const out = r.stdout ?? "";
  const err = r.stderr ?? "";
  const all = `${out}${err ? `\n[stderr]\n${err}` : ""}`;
  const finished = Date.now();
  const finishedAt = new Date(finished).toISOString();
  mkdirSync(LOGS, { recursive: true });
  writeFileSync(join(LOGS, `${name}.log`), all);
  // Logs stay local to the runner: only explicitly written gate results are exported.
  return {
    code: r.status ?? 1,
    out,
    err,
    all,
    wallSec: Math.round((finished - started) / 100) / 10,
    startedAt,
    finishedAt,
  };
}
function writeResult(name: string, data: Record<string, unknown>): void {
  const text = JSON.stringify(data, null, 2);
  mkdirSync(RESULTS, { recursive: true });
  writeFileSync(join(RESULTS, `${name}.json`), text);
  mkdirSync(EXPORT, { recursive: true });
  writeFileSync(join(EXPORT, `result-${name}.json`), text);
}
function taskError(name: string, r: RunResult, detail: string): Error {
  return new Error(`${name}: ${detail}${r.all ? `; tail: ${r.all.slice(-900).replace(/\s+/g, " ")}` : ""}`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Plan, local hardened build and base payload fetch
// ---------------------------------------------------------------------------------------------------------------------
function channelName(): string {
  const m = /A21_LINE_CHANNEL:\s*A21LineChannel\s*=\s*"([^"]+)"/.exec(readFileSync(join(ROOT, "build/a21/base.ts"), "utf8"));
  return m?.[1] ?? "unknown";
}
async function planArchivesMain(): Promise<number> {
  const started = Date.now();
  console.log("== plan: cache public pinned archives");
  const deps = await import("./deps");
  await Promise.all([deps.porfforPatched(), deps.bearssl(), deps.sqlite(), deps.zig()]);
  const wallSec = Math.round((Date.now() - started) / 100) / 10;
  console.log(`== public pinned archives cached (${wallSec}s)`);
  return wallSec;
}
async function planWarmMain(): Promise<number> {
  ensureDirs();
  console.log("== plan: warm CLI toolchain cache");
  const warm = runShell(
    "plan-warm-cli",
    `${envPreamble()}
set -uo pipefail
rm -rf out/requal-warm-cli
cp -R test/fixtures/copies-app out/requal-warm-cli
(cd out/requal-warm-cli && bun ${shq(join(WCLI, "src/main.ts"))} build "$PWD" --standalone)
`,
    1800000,
  );
  if (warm.code !== 0) throw taskError("plan-warm-cli", warm, "CLI warm standalone build failed");
  rmSync(join(ROOT, "out/requal-warm-cli"), { recursive: true, force: true });
  console.log(`== CLI cache warmed (${warm.wallSec}s)`);
  return warm.wallSec;
}
async function planExamplesMain(): Promise<number> {
  ensureDirs();
  console.log("== plan: warm Cloudflare examples cache");
  const ex = runShell(
    "plan-fetch-examples",
    `${envPreamble()}
set -uo pipefail
rm -rf out/requal-a5-examples-plan
bun test/fetch-examples.ts out/requal-a5-examples-plan
`,
    900000,
  );
  if (ex.code !== 0) throw taskError("plan-fetch-examples", ex, "examples fetch failed");
  rmSync(join(ROOT, "out/requal-a5-examples-plan"), { recursive: true, force: true });
  console.log(`== examples cache warmed (${ex.wallSec}s)`);
  return ex.wallSec;
}
async function planMain(): Promise<void> {
  ensureDirs();
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const sha = gitOut(ROOT, ["rev-parse", "HEAD"]);
  const cliSha = existsSync(WCLI) ? gitOut(WCLI, ["rev-parse", "HEAD"]) : "";
  console.log(`== plan: warm public caches (repo ${sha.slice(0, 12)}, cli ${cliSha.slice(0, 12)})`);
  const archivesWallSec = await planArchivesMain();
  const cliWarmWallSec = await planWarmMain();
  const examplesWallSec = await planExamplesMain();
  const finished = Date.now();
  writeResult("plan", {
    kind: "plan",
    ok: true,
    schema: "sproutd-requal-hosted-v2",
    repoCommit: sha,
    cliCommit: cliSha,
    cliRef: process.env.REQUAL_CLI_REF || "",
    channel: channelName(),
    startedAt,
    sourceHash: sourceTreeHash(),
    expected: DEFAULT_EXPECTED,
    corpusShards: CORPUS_SHARDS,
    archivesWallSec,
    cliWarmWallSec,
    examplesWallSec,
    wallSec: Math.round((finished - started) / 100) / 10,
    finishedAt: new Date(finished).toISOString(),
  });
  console.log(`== plan done: public caches warmed (${Math.round((finished - started) / 100) / 10}s, no generation artifact)`);
}
function loadPlanState(): any {
  const p = join(DOWNLOADS, "result-plan.json");
  if (!existsSync(p)) throw new Error("plan result missing");
  const data = JSON.parse(readFileSync(p, "utf8"));
  if (!data?.ok || !data.startedAt) throw new Error("plan result unreadable");
  return data;
}
async function buildMain(): Promise<void> {
  ensureDirs();
  try {
    const res = buildGeneration("out/requal");
    mkdirSync(PRIVATE, { recursive: true });
    writeFileSync(join(PRIVATE, "build-state.json"), JSON.stringify(res, null, 2));
    console.log(
      `== generation ${res.summary.abi.slice(0, 8)} built (provider hardened, abi ${res.summary.abi}, native-host ${res.summary["native-host"]}, matchesExpected true, ${res.wallSec}s)`,
    );
  } catch (e) {
    const msg = e instanceof BuildError ? e.message : "internal error";
    console.error(`== generation build failed: ${msg}`);
    process.exit(1);
  }
}
function loadBuildState(): { summary: BuildSummary; digests: { abi: string; "module-a.so": string; "libsprout-native.so": string; "native-host": string }; wallSec: number; startedAt: string; finishedAt: string } {
  const p = join(PRIVATE, "build-state.json");
  if (!existsSync(p)) throw new Error("local hardened build state missing; run `build` first");
  let st: any;
  try {
    st = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    throw new Error("local hardened build state is unreadable");
  }
  if (!st?.summary || st.summary.provider !== "hardened" || st.summary.target !== HARDENED_TARGET) throw new Error("local build is not a hardened x86-64-linux-gnu.2.31 generation");
  const expected = loadBuildExpected();
  if (canonical(digestsOf(st.summary)) !== canonical(expected)) throw new Error("local build digests do not match inputs/expected.json");
  if (!existsSync(GENERATION) || !existsSync(join(GENERATION, "manifest.json"))) throw new Error("local generation directory is missing");
  return st;
}
class BasePayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BasePayloadError";
  }
}
function cloudHostedBaseUrl(u: URL): boolean {
  return (
    (u.hostname === "api.github.com" && u.pathname.startsWith("/repos/sproutboat/cloud/")) ||
    (u.hostname === "github.com" && u.pathname.startsWith("/sproutboat/cloud/")) ||
    (u.hostname === "raw.githubusercontent.com" && u.pathname.startsWith("/sproutboat/cloud/"))
  );
}
async function fetchBasePayload(raw: string): Promise<Uint8Array> {
  if (!raw) throw new BasePayloadError("density_base_payload_url is empty");
  let current: URL;
  try {
    current = new URL(raw);
  } catch {
    throw new BasePayloadError("invalid URL");
  }
  if (current.protocol !== "https:" || current.username || current.password) throw new BasePayloadError("URL must be https without userinfo");
  const headers: Record<string, string> = {};
  if (cloudHostedBaseUrl(current)) {
    const token = process.env.REQUAL_BASE_TOKEN || "";
    if (!token) throw new BasePayloadError("Cloud-hosted base payload requires the read token");
    headers.Authorization = `Bearer ${token}`;
    headers.Accept = "application/octet-stream";
  }
  for (let hop = 0; hop < 6; hop++) {
    let res: Response;
    try {
      res = await fetch(current.toString(), { headers, redirect: "manual" });
    } catch {
      throw new BasePayloadError("network error");
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) throw new BasePayloadError("redirect without location");
      const next = new URL(loc, current);
      if (next.protocol !== "https:") throw new BasePayloadError("redirect to non-https URL");
      if (next.origin !== current.origin) delete headers.Authorization;
      current = next;
      continue;
    }
    if (!res.ok) throw new BasePayloadError(`HTTP ${res.status}`);
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length < 1024 * 1024) throw new BasePayloadError("payload is unexpectedly small");
    return buf;
  }
  throw new BasePayloadError("too many redirects");
}
async function fetchBaseMain(rawUrl: string, outRel: string): Promise<void> {
  try {
    const bytes = await fetchBasePayload(rawUrl);
    const outPath = resolve(ROOT, outRel);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, bytes);
    const digest = createHash("sha256").update(bytes).digest("hex");
    console.log(`== density base payload fetched (${(bytes.length / 1048576).toFixed(1)} MiB, sha256 ${digest})`);
  } catch (e) {
    console.error(`== density base payload fetch failed: ${e instanceof BasePayloadError ? e.message : "internal error"}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Admission scans
// ---------------------------------------------------------------------------------------------------------------------
function scanScript(spec: ScanTaskSpec, extra = ""): string {
  const allow = spec.allowRejected.join(",");
  return `${envPreamble()}
set -uo pipefail
LABEL=${shq(spec.label)}
TASK=${shq(spec.taskName)}
SPEC=${shq(spec.spec)}
WORK="$PWD/out/requal-auto/scan-$TASK"
rm -rf "$WORK"
mkdir -p "$WORK"
LOG="$PWD/out/requal-scan-$TASK.log"
ARGS="--slim --work $WORK"
if [ ${spec.failFast ? "1" : "0"} = 1 ]; then ARGS="$ARGS --fail-fast --stop-file $PWD/out/requal-stop --allow-rejected ${allow}"; fi
bun build/a21/scan-dynamic-compatibility.ts "$PWD/out/requal/generation" "$SPEC" $ARGS > "$LOG" 2>&1
RC=$?
LAST=$(tail -1 "$LOG")
SCAN_OUT=$(printf '%s' "$LAST" | jq -r '.output // empty' 2>/dev/null || true)
SCAN_SUMMARY=$(printf '%s' "$LAST" | jq -c '.summary // empty' 2>/dev/null || true)
echo "REQUAL_SCAN_BEGIN $TASK"
echo "REQUAL_SCAN_RC $TASK $RC"
echo "REQUAL_SCAN_OUT $TASK $SCAN_OUT"
echo "REQUAL_SCAN_SUMMARY $TASK $SCAN_SUMMARY"
if [ -n "$SCAN_OUT" ] && [ -f "$SCAN_OUT/results.json" ]; then
  echo "REQUAL_SCAN_ROWS $TASK $(jq -c '[.results[]|{id,status}]' "$SCAN_OUT/results.json")"
else
  echo "REQUAL_SCAN_ROWS $TASK []"
  tail -25 "$LOG"
  exit 1
fi
if [ ${spec.probeUnits ? "1" : "0"} = 1 ]; then
  if ! bun test/probe-units.ts "$SCAN_OUT/results.json" > "$PWD/out/requal-probe-units-$TASK.log" 2>&1; then
    echo "REQUAL_PROBE_UNITS_FAIL $TASK"
    tail -15 "$PWD/out/requal-probe-units-$TASK.log"
    exit 1
  fi
  echo "REQUAL_PROBE_UNITS_OK $TASK"
fi
${extra}
exit 0
`;
}
interface ScanResult {
  rc: number;
  summary: any;
  rows: { id: number | string; status: string }[];
  output: string;
}
function parseScanResult(taskName: string, out: string): ScanResult {
  const rc = Number(markerValue(out, `REQUAL_SCAN_RC ${taskName} `) ?? "1");
  const outPath = markerValue(out, `REQUAL_SCAN_OUT ${taskName} `) ?? "";
  const sumText = markerValue(out, `REQUAL_SCAN_SUMMARY ${taskName} `) ?? "";
  const rowsText = markerValue(out, `REQUAL_SCAN_ROWS ${taskName} `) ?? "";
  let summary: any;
  let rows: any;
  try {
    summary = JSON.parse(sumText);
  } catch {
    throw new Error(`admission ${taskName}: no scan summary (rc ${rc})`);
  }
  try {
    rows = JSON.parse(rowsText);
  } catch {
    rows = [];
  }
  return { rc, summary, rows, output: outPath };
}
function densityPrepExtra(idx: number): string {
  return `PACK_ROOT="$PWD/out/requal-auto/pack-${idx}"
PREP_DIR="$PWD/out/requal-auto/density-prep-${idx}"
rm -rf "$PACK_ROOT" "$PREP_DIR"
mkdir -p "$PACK_ROOT" "$PWD/out/requal-hosted/export"
PACK=$(bun build/a21/pack-compatibility-proof.ts "$PWD/out/requal/generation" "$SCAN_OUT" --work "$PACK_ROOT" 2>"$PWD/out/requal-pack-${idx}.err" | tail -1)
PRC=$?
if [ $PRC -ne 0 ] || [ -z "$PACK" ] || [ ! -d "$PACK" ]; then echo "REQUAL_DENSITY_PREP_ERROR ${idx} pack rc=$PRC"; tail -20 "$PWD/out/requal-pack-${idx}.err"; exit 1; fi
if ! bun build/a21/build-dynamic-apps.ts "$PACK" > "$PWD/out/requal-link-${idx}.log" 2>&1; then echo "REQUAL_DENSITY_PREP_ERROR ${idx} link"; tail -25 "$PWD/out/requal-link-${idx}.log"; exit 1; fi
if ! bun test/bench-distinct.ts prepare "$PACK" "$PREP_DIR" > "$PWD/out/requal-prepare-${idx}.log" 2>&1; then echo "REQUAL_DENSITY_PREP_ERROR ${idx} prepare"; tail -25 "$PWD/out/requal-prepare-${idx}.log"; exit 1; fi
N=$(jq '.programs | length' "$PREP_DIR/programs.json")
echo "REQUAL_DENSITY_PREP_COUNT ${idx} $N"
rm -rf "$PACK_ROOT"
tar --no-xattrs -czf "$PWD/out/requal-hosted/export/density-prep-${idx}.tgz" -C "$PREP_DIR" --exclude=native/native-host --exclude=native/module-a.so --exclude=native/libsprout-native.so programs.json workers native
echo "REQUAL_DENSITY_PREP_OK ${idx} $(stat -c%s "$PWD/out/requal-hosted/export/density-prep-${idx}.tgz")"`;
}
function runScanTask(name: string, spec: ScanTaskSpec, timeoutMs = 3600000): void {
  const extra = spec.taskName.startsWith("corpus-") ? densityPrepExtra(Number(spec.taskName.split("-").pop())) : "";
  const r = runShell(name, scanScript(spec, extra), timeoutMs);
  try {
    if (r.code !== 0 && !r.out.includes("REQUAL_SCAN_SUMMARY")) throw taskError(name, r, `task script failed (${r.code})`);
    const parsed = parseScanResult(spec.taskName, r.all);
    if (parsed.rc !== 0 && parsed.summary?.status !== "failed_fast") throw taskError(name, r, `scan exited ${parsed.rc}`);
    if (markerValue(r.all, `REQUAL_PROBE_UNITS_FAIL ${spec.taskName}`)) throw taskError(name, r, "probe-units failed");
    let densityPrep: { ok: boolean; count?: number } | undefined;
    if (extra) {
      const ok = r.out.includes(`REQUAL_DENSITY_PREP_OK ${Number(spec.taskName.split("-").pop())} `);
      if (!ok) throw taskError(name, r, "density prep failed");
      densityPrep = { ok: true, count: Number(markerValue(r.out, `REQUAL_DENSITY_PREP_COUNT ${Number(spec.taskName.split("-").pop())} `) ?? "0") };
    }
    writeResult(name, {
      kind: "scan",
      ok: true,
      task: spec.taskName,
      label: spec.label,
      specLength: spec.specLength,
      rc: parsed.rc,
      summary: parsed.summary,
      rows: parsed.rows,
      ...(densityPrep ? { densityPrep } : {}),
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
      wallSec: r.wallSec,
    });
  } catch (e) {
    if (!existsSync(join(RESULTS, `${name}.json`))) {
      writeResult(name, { kind: "scan", ok: false, task: spec.taskName, label: spec.label, specLength: spec.specLength, error: e instanceof Error ? e.message : String(e), startedAt: r.startedAt, finishedAt: r.finishedAt, wallSec: r.wallSec });
    }
    throw e;
  }
}
function probesTask(): void {
  const { data } = loadExpected();
  const specs: ScanTaskSpec[] = [
    { taskName: "probe-analysis", label: "analysis-probes.json", spec: "test/corpus/analysis-probes.json", specLength: localSpecLength("test/corpus/analysis-probes.json"), allowRejected: data.admission["analysis-probes.json"].rejectedIds ?? [], failFast: true, probeUnits: true },
  ];
  if (data.admission["globals-probes.json"])
    specs.push({ taskName: "probe-globals", label: "globals-probes.json", spec: "test/corpus/globals-probes.json", specLength: localSpecLength("test/corpus/globals-probes.json"), allowRejected: data.admission["globals-probes.json"].rejectedIds ?? [], failFast: true, probeUnits: false });
  specs.push(
    { taskName: "b10", label: "b10-specs.json", spec: "test/corpus/b10-specs.json", specLength: localSpecLength("test/corpus/b10-specs.json"), allowRejected: data.admission["b10-specs.json"].rejectedIds ?? [], failFast: true, probeUnits: false },
    { taskName: "b10-real", label: "b10-real-specs.json", spec: "test/corpus/b10-real-specs.json", specLength: localSpecLength("test/corpus/b10-real-specs.json"), allowRejected: data.admission["b10-real-specs.json"].rejectedIds ?? [], failFast: true, probeUnits: false },
  );
  for (const s of specs) runScanTask(s.taskName, s, 1200000);
}
function corpusTask(i: number): void {
  const { data } = loadExpected();
  const expected = data.admission["density-workloads.json"];
  const ranges = corpusRanges(CORPUS_SHARDS);
  const r = ranges[i]!;
  runScanTask(`corpus-${i}`, {
    taskName: `corpus-${i}`,
    label: "density-workloads.json",
    spec: specRel(i),
    specLength: r.hi - r.lo,
    allowRejected: expected.rejectedIds ?? [],
    failFast: true,
    probeUnits: false,
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// A5, parity, smokes, reproducibility
// ---------------------------------------------------------------------------------------------------------------------
function a5Task(idx: number): void {
  const script = `${envPreamble()}
set -uo pipefail
IDX=${idx}
NSHARDS=${A5_SHARDS}
G="$PWD/out/requal/generation"
WCLI="$PWD/out/requal-cli"
EMIT=$(grep -q -- '--emit-only' "$WCLI/src/main.ts" 2>/dev/null && echo --emit-only || true)
EX="out/requal-a5-examples-$IDX"
IN="out/requal-a5-in-$IDX"
OUT="out/requal-a5-$IDX"
rm -rf "$EX" "$IN" "$OUT"
mkdir -p "$IN"
if ! bun test/fetch-examples.ts "$EX" > "out/requal-a5-fetch-$IDX.log" 2>&1; then
  echo "REQUAL_A5_FETCH_FAIL $IDX"
  tail -20 "out/requal-a5-fetch-$IDX.log"
  exit 1
fi
cp test/corpus/a5-probes/*.js "$EX/"
i=0
for f in $(ls "$EX" | sort); do
  if [ $((i % NSHARDS)) -eq $IDX ]; then cp "$EX/$f" "$IN/"; fi
  i=$((i + 1))
done
NFILES=$(ls "$IN" | wc -l | tr -d ' ')
echo "REQUAL_A5_FILES $IDX $NFILES"
if ! bun test/a5-build.ts "$IN" "$G" "$OUT" --cli "$WCLI/src/main.ts" --jobs 4 $EMIT > "out/requal-a5-$IDX.log" 2>&1; then
  echo "REQUAL_A5_FAIL $IDX"
  tail -30 "out/requal-a5-$IDX.log"
  exit 1
fi
tail -1 "out/requal-a5-$IDX.log" | sed "s|^|REQUAL_A5_SUMMARY $IDX |"
cp "$OUT/build.json" "out/requal-hosted/export/a5-$IDX.json"
exit 0
`;
  const r = runShell(`a5-${idx}`, script, 1800000);
  try {
    if (r.code !== 0 || !r.out.includes(`REQUAL_A5_SUMMARY ${idx} `)) throw taskError(`a5-${idx}`, r, `A5 shard failed (${r.code})`);
    const files = Number(markerValue(r.out, `REQUAL_A5_FILES ${idx} `) ?? "0");
    writeResult(`a5-${idx}`, { kind: "a5", ok: true, idx, files, startedAt: r.startedAt, finishedAt: r.finishedAt, wallSec: r.wallSec });
  } catch (e) {
    writeResult(`a5-${idx}`, { kind: "a5", ok: false, idx, error: e instanceof Error ? e.message : String(e), startedAt: r.startedAt, finishedAt: r.finishedAt, wallSec: r.wallSec });
    throw e;
  }
}
function parityAppNames(): string[] {
  const names: string[] = [];
  for (const f of readdirSync(join(ROOT, "conformance")).filter((f) => f.endsWith(".js")).sort()) names.push(basename(f, ".js"));
  for (const f of readdirSync(join(ROOT, "conformance/bindings")).filter((f) => f.endsWith(".js")).sort()) names.push(basename(f, ".js"));
  return names.filter((n, i, all) => all.indexOf(n) === i).sort();
}
function parityPartition(shards: number): string[][] {
  const all = parityAppNames();
  const isolated = all.filter((n) => n === "queues");
  if (shards >= 10) {
    const out: string[][] = Array.from({ length: shards }, () => []);
    all.forEach((name, i) => out[i % shards]!.push(name));
    return out.map((a) => a.sort());
  }
  const out: string[][] = Array.from({ length: shards }, () => []);
  all.forEach((name, i) => out[i % shards]!.push(name));
  return out.map((a) => a.sort());
}
function parityTask(idx: number): void {
  const apps = parityPartition(PARITY_SHARDS)[idx]!;
  const script = `${envPreamble()}
set -uo pipefail
IDX=${idx}
APPS=${shq(apps.join(","))}
OUT="out/requal-parity-$IDX"
G="$PWD/out/requal/generation"
WCLI="$PWD/out/requal-cli"
rm -rf "$OUT" "out/requal-parity-answers-$IDX"
mkdir -p "$SPROUTD_CACHE/standalone-parity" out/requal-hosted/export
KEY=$( { git -C "$PWD" rev-parse HEAD; git -C "$WCLI" rev-parse HEAD; } | shasum -a 256 | cut -c1-16)
if ! bun test/parity-build.ts "$OUT" --generation "$G" --cli "$WCLI/src/main.ts" --jobs 2 --only "$APPS" --cache "$SPROUTD_CACHE/standalone-parity" --key "$KEY" > "out/requal-parity-build-$IDX.log" 2>&1; then
  echo "REQUAL_PARITY_BUILD_FAIL $IDX"
  tail -30 "out/requal-parity-build-$IDX.log"
  exit 1
fi
echo "REQUAL_PARITY_BUILD_OK $IDX"
RT="$PWD/out/requal-runtime-$IDX"
V1="$OUT-sproutd-view"
V2="$OUT-standalone-view"
OUT1="out/requal-parity-answers-$IDX-sproutd"
OUT2="out/requal-parity-answers-$IDX-standalone"
rm -rf "$RT" "$V1" "$V2" "$OUT1" "$OUT2" "out/requal-parity-answers-$IDX"
mkdir -p "$RT/proof" "$V1" "$V2"
cp "$G/native-host/native-host" "$G/native-host/module-a.so" "$G/native-host/libsprout-native.so" "$RT/"
cp "$G/native-host/proof"/*.so "$RT/proof/" 2>/dev/null || true
ln -s "$PWD/$OUT/modules" "$V1/modules"
ln -s "$PWD/$OUT/standalone" "$V1/standalone"
ln -s "$PWD/$OUT/modules" "$V2/modules"
ln -s "$PWD/$OUT/standalone" "$V2/standalone"
jq '.apps |= with_entries(.value.standalone = "skip")' "$OUT/apps.json" > "$V1/apps.json"
jq '.apps |= with_entries(.value.sproutd = "skip")' "$OUT/apps.json" > "$V2/apps.json"
bun test/parity-answers.ts "$V1" "$RT" "$OUT1" --only "$APPS" > "out/requal-parity-answers-$IDX-sproutd.log" 2>&1 &
P1=$!
bun test/parity-answers.ts "$V2" "$RT" "$OUT2" --only "$APPS" > "out/requal-parity-answers-$IDX-standalone.log" 2>&1 &
P2=$!
wait $P1; RC1=$?
wait $P2; RC2=$?
if [ $RC1 -ne 0 ] || [ $RC2 -ne 0 ]; then
  echo "REQUAL_PARITY_ANSWERS_FAIL $IDX rc=$RC1/$RC2"
  tail -10 "out/requal-parity-answers-$IDX-sproutd.log"
  tail -10 "out/requal-parity-answers-$IDX-standalone.log"
  exit 1
fi
mkdir -p "out/requal-parity-answers-$IDX"
cp "$OUT1"/*.sproutd.json "out/requal-parity-answers-$IDX/" 2>/dev/null || true
cp "$OUT2"/*.standalone.json "out/requal-parity-answers-$IDX/" 2>/dev/null || true
jq -n --arg apps "$APPS" --slurpfile b1 "$OUT1/build.json" --slurpfile b2 "$OUT2/build.json" --slurpfile orig "$OUT/apps.json" '
  {apps: ($apps | split(",") | map(. as $k | {key:$k, value:{
    sproutd: (if (($b1[0].apps[$k].sproutd? // "skip") != "skip") then $b1[0].apps[$k].sproutd else ($orig[0].apps[$k].sproutd // "not built") end),
    standalone: (if (($b2[0].apps[$k].standalone? // "skip") != "skip") then $b2[0].apps[$k].standalone else ($orig[0].apps[$k].standalone // "not built") end)
  }}) | from_entries)}' > "out/requal-parity-answers-$IDX/build.json"
tar -czf "out/requal-parity-answers-$IDX.tgz" -C "out/requal-parity-answers-$IDX" --exclude=logs .
cp "out/requal-parity-answers-$IDX.tgz" "out/requal-hosted/export/parity-answers-$IDX.tgz"
echo "REQUAL_PARITY_ANSWERS_OK $IDX"
exit 0
`;
  const r = runShell(`parity-${idx}`, script, 2400000);
  try {
    if (r.code !== 0 || !r.out.includes(`REQUAL_PARITY_ANSWERS_OK ${idx}`)) throw taskError(`parity-${idx}`, r, `parity shard failed (${r.code})`);
    writeResult(`parity-${idx}`, { kind: "parity", ok: true, idx, apps, startedAt: r.startedAt, finishedAt: r.finishedAt, wallSec: r.wallSec });
  } catch (e) {
    writeResult(`parity-${idx}`, { kind: "parity", ok: false, idx, apps, error: e instanceof Error ? e.message : String(e), startedAt: r.startedAt, finishedAt: r.finishedAt, wallSec: r.wallSec });
    throw e;
  }
}

type FixtureSpec =
  | { kind: "fixture"; name: string; date?: string; source?: string }
  | { kind: "project"; name: string }
  | { kind: "dated"; name: string; date: string; out: string }
  | { kind: "standalone"; name: string; bin: string };
const smokeFixtures: Record<number, FixtureSpec[]> = {
  0: [{ kind: "fixture", name: "cpu" }, { kind: "project", name: "copies" }, { kind: "project", name: "memory-burst" }, { kind: "project", name: "compat2" }, { kind: "project", name: "secret-delete" }],
  1: [{ kind: "fixture", name: "stream" }, { kind: "fixture", name: "background" }, { kind: "fixture", name: "logs" }, { kind: "fixture", name: "logs-cpu", date: "2026-11-02", source: "logs" }, { kind: "fixture", name: "limits" }],
  2: [{ kind: "project", name: "ws" }, { kind: "fixture", name: "stream" }, { kind: "project", name: "body" }, { kind: "project", name: "r2-large" }, { kind: "standalone", name: "r2-large", bin: "r2-large" }],
  3: [{ kind: "project", name: "triggers" }],
  4: [{ kind: "project", name: "ws-hib" }, { kind: "project", name: "ws-hib-evict" }, { kind: "dated", name: "ws-hib", date: "2026-11-22", out: "ws-hib-1122" }, { kind: "dated", name: "soak-org", date: "2026-11-21", out: "soak-org-evict" }, { kind: "fixture", name: "limits" }],
  5: [{ kind: "fixture", name: "logs" }, { kind: "fixture", name: "limits" }, { kind: "project", name: "unhandled-rejection" }, { kind: "project", name: "concurrent" }, { kind: "project", name: "als" }, { kind: "project", name: "secrets" }, { kind: "project", name: "secrets-utf8" }],
};
function fixtureBuildScript(group: number): string {
  const specs = smokeFixtures[group] ?? [];
  const calls: string[] = [];
  for (let start = 0; start < specs.length; start += 3) {
    const batch = specs.slice(start, start + 3);
    calls.push(
      batch
        .map((s) => {
          if (s.kind === "fixture") return `fixture ${s.name} ${s.date ?? "2026-10-01"} ${s.source ?? s.name} & pids="$pids $!"`;
          if (s.kind === "project") return `project ${s.name} & pids="$pids $!"`;
          if (s.kind === "dated") return `project_dated ${s.name} ${s.date} ${s.out} & pids="$pids $!"`;
          return `standalone_fixture ${s.name} ${s.bin} & pids="$pids $!"`;
        })
        .join("\n"),
    );
    calls.push(`for p in $pids; do wait $p || ok=0; done\npids=""`);
  }
  return `${envPreamble()}
set -uo pipefail
G="$PWD/out/requal/generation"
WCLI="$PWD/out/requal-cli"
EMIT=$(grep -q -- '--emit-only' "$WCLI/src/main.ts" 2>/dev/null && echo --emit-only || true)
mkdir -p out/requal-apps
APPS="$PWD/out/requal-apps"
fixture() {
  local name=$1 date=$2 src=$3
  if [ -z "$date" ]; then date=2026-10-01; fi
  if [ -z "$src" ]; then src=$name; fi
  local p="$APPS/$name"
  rm -rf "$p"; mkdir -p "$p/src"; cp "test/fixtures/$src-app.js" "$p/src/index.js"
  printf '{"name":"%s","main":"src/index.js","compatibility_date":"%s"}\\n' "$name" "$date" > "$p/sproutboat.jsonc"
  (cd "$p" && bun "$WCLI/src/main.ts" build "$p" --standalone $EMIT >/dev/null) || return 1
  bun build/compile-app.ts "$G" "$p" "$APPS/$name-app.so" --name "$name" | grep -q '"admitted"'
}
project() {
  local name=$1
  local p="$APPS/$name"
  rm -rf "$p"; cp -R "test/fixtures/$name-app" "$p"
  (cd "$p" && bun "$WCLI/src/main.ts" build "$p" --standalone $EMIT >/dev/null) || return 1
  bun build/compile-app.ts "$G" "$p" "$APPS/$name-app.so" --name "$name" | grep -q '"admitted"'
}
project_dated() {
  local src=$1 date=$2 out=$3
  local p="$APPS/$out"
  rm -rf "$p"; cp -R "test/fixtures/$src-app" "$p"
  bun build/requal-hosted.ts --set-date "$p/sproutboat.jsonc" "$date"
  (cd "$p" && bun "$WCLI/src/main.ts" build "$p" --standalone $EMIT >/dev/null) || return 1
  bun build/compile-app.ts "$G" "$p" "$APPS/$out-app.so" --name "$out" | grep -q '"admitted"'
}
standalone_fixture() {
  local name=$1 bin=$2
  local p="$APPS/$name-standalone-build"
  local cache="$SPROUTD_CACHE/standalone"
  local key
  key=$( { git -C "$PWD" rev-parse HEAD; git -C "$WCLI" rev-parse HEAD; (cd "test/fixtures/$name-app" && find . -type f | sort | xargs shasum -a 256); } | shasum -a 256 | cut -c1-16)
  if [ ! -x "$cache/$name-$key" ]; then
    rm -rf "$p"; cp -R "test/fixtures/$name-app" "$p"
    (cd "$p" && bun "$WCLI/src/main.ts" build "$p" --standalone > "$APPS/$name-standalone.log" 2>&1) && [ -x "$p/dist/$bin" ] || return 1
    mkdir -p "$cache"; cp "$p/dist/$bin" "$cache/$name-$key"; rm -rf "$p"
    (cd "$cache" && ls -t | tail -n +4 | xargs rm -f)
  fi
  cp "$cache/$name-$key" "$APPS/$name-standalone"
}
pids=""
ok=1
${calls.join("\n")}
if [ $ok = 0 ]; then echo "REQUAL_FIXTURES_FAIL ${group}"; exit 1; fi
echo "REQUAL_FIXTURES_OK ${group}"
exit 0
`;
}
function smokeGroupCommands(group: number): string {
  switch (group) {
    case 0:
      return `check init-timer bun init-timer-smoke.ts runtime
check app-copies env SB_CAP_MEM=768M SB_CAP_CPU=100% bun app-copies-smoke.ts runtime
check copies-stack-overflow env SB_CAP_MEM=768M SB_CAP_CPU=100% bun copies-stack-overflow-smoke.ts runtime copies-app.so
check storage-s1 bun storage-s1-smoke.ts runtime
mb=0
for i in 1 2 3; do bun memory-burst-smoke.ts runtime memory-burst-app.so > "memory-burst-$i.log" 2>&1 || mb=1; done
if [ $mb = 0 ]; then echo "SMOKE_RESULT memory-burst check ok 0 0" >> "$RESULT"; else echo "SMOKE_RESULT memory-burst check fail 1 0" >> "$RESULT"; echo "SMOKE_CHECK_FAIL memory-burst"; (grep -h ^FAIL memory-burst-*.log | head -3) || true; fi
check cpu-limits bun cpu-limits-smoke.ts runtime cpu-app.so
check egress-limits bun egress-limits-smoke.ts runtime/native-host runtime/proof/egress-module.so
check egress-deadline bun egress-deadline-smoke.ts runtime/native-host runtime/proof/egress-module.so
check egress-v6-fallback bun egress-v6-fallback-smoke.ts runtime/native-host runtime/proof/egress-module.so
check compat2 bun compat2-smoke.ts runtime compat2-app.so
check secret-delete bun secret-delete-smoke.ts runtime secret-delete-app.so
check scrypt-memory bun scrypt-memory-smoke.ts runtime compat2-app.so
check token-isolation bun token-isolation-smoke.ts runtime/native-host runtime/proof/trigger-module.so`;
    case 1:
      return `suite stream stream-app.so
suite background background-app.so
suite logs logs-app.so logs-cpu-app.so
suite limits limits-app.so
suite queue limits-app.so
suite abuse logs-app.so
suite fuzz logs-app.so`;
    case 2:
      return `suite ws ws-app.so stream-app.so
suite abandoned-body ws-app.so
suite request-body body-app.so
suite r2-large r2-large-app.so
suite_standalone`;
    case 3:
      return `bun trigger-smoke.ts runtime/native-host runtime/proof/trigger-module.so > trigger.log 2>&1 &
TP=$!
suite b22 triggers-app.so
wait $TP || true
parse_suite trigger`;
    case 4:
      return `bash do-eviction-smokes.sh porffor > do-eviction.log 2>&1
DE_RC=$?
cat do-eviction.log
if [ $DE_RC -eq 0 ]; then echo "SMOKE_RESULT do-eviction-smokes check ok 0 0" >> "$RESULT"; else echo "SMOKE_RESULT do-eviction-smokes check fail $DE_RC 0" >> "$RESULT"; fi`;
    case 5:
      return `suite ops logs-app.so limits-app.so
suite unhandled-rejection unhandled-rejection-app.so
suite concurrent concurrent-app.so
suite als als-app.so
suite secrets secrets-app.so secrets-utf8-app.so`;
    default:
      return "";
  }
}
function smokeResultScript(group: number): string {
  return `${envPreamble()}
set -uo pipefail
ROOTDIR="$PWD"
G="$PWD/out/requal/generation"
GK="$PWD/out/requal-smokes/group-${group}"
rm -rf "$GK"
mkdir -p "$GK/runtime/proof" "$ROOTDIR/out/requal-auto" "$ROOTDIR/out/requal-hosted/export"
cp "$G/native-host/native-host" "$G/native-host/libsprout-native.so" "$G/native-host/module-a.so" "$GK/runtime/"
cp "$G/native-host/proof/init-timer-module.so" "$G/native-host/proof/trigger-module.so" "$G/native-host/proof/storage-module.so" "$G/native-host/proof/egress-module.so" "$G/native-host/proof/copies-module.so" "$GK/runtime/proof/"
for f in test/*.ts test/*.sh; do ln -s "$PWD/$f" "$GK/$(basename "$f")"; done
ln -s "$PWD/test" "$GK/test"
for f in out/requal-apps/*.so; do if [ -e "$f" ]; then ln -sf "$PWD/$f" "$GK/$(basename "$f")"; fi; done
if [ -x out/requal-apps/r2-large-standalone ]; then ln -sf "$PWD/out/requal-apps/r2-large-standalone" "$GK/r2-large-standalone"; fi
cd "$GK"
sudo -n sysctl -w vm.dirty_background_bytes=1048576 vm.dirty_bytes=8388608 vm.dirty_writeback_centisecs=100 >/dev/null 2>&1 || true
RESULT="$GK/result.txt"
: > "$RESULT"
check() {
  local name=$1; shift
  "$@" > "$name.log" 2>&1
  local rc=$?
  if [ $rc -eq 0 ]; then
    echo "SMOKE_RESULT $name check ok 0 0" >> "$RESULT"
  else
    echo "SMOKE_RESULT $name check fail $rc 0" >> "$RESULT"
    echo "SMOKE_CHECK_FAIL $name rc=$rc"
    (grep ^FAIL "$name.log" | head -3) || true
    tail -5 "$name.log" || true
  fi
}
parse_suite() {
  local name=$1
  local r
  r=$(tail -1 "$name.log" | jq -r '[.passed, .total] | @tsv' 2>/dev/null || true)
  if [ -z "$r" ]; then r="0	?"; fi
  local passed total
  passed=$(printf '%s' "$r" | cut -f1)
  total=$(printf '%s' "$r" | cut -f2)
  if [ -z "$passed" ]; then passed=0; fi
  if [ -z "$total" ]; then total="?"; fi
  echo "SMOKE_RESULT $name suite $passed $total 0" >> "$RESULT"
  echo "SMOKE_SUITE $name $passed/$total"
  if [ "$passed" != "$total" ] || [ "$total" = "?" ] || [ "$total" = "0" ]; then
    echo "SMOKE_SUITE_FAIL $name $passed/$total"
    (grep ^FAIL "$name.log" | head -3) || true
    tail -5 "$name.log" || true
  fi
}
suite() {
  local name=$1; shift
  bun "$name-smoke.ts" runtime "$@" > "$name.log" 2>&1
  parse_suite "$name"
}
suite_standalone() {
  chmod +x r2-large-standalone
  bun r2-large-smoke.ts --standalone ./r2-large-standalone > r2-large-standalone.log 2>&1
  parse_suite r2-large-standalone
}
${smokeGroupCommands(group)}
cp "$RESULT" "$ROOTDIR/out/requal-auto/smoke-result-${group}.txt"
cp "$RESULT" "$ROOTDIR/out/requal-hosted/export/smoke-result-${group}.txt"
cat "$RESULT"
exit 0
`;
}
function smokeTask(group: number): void {
  const f = runShell(`smoke-fixtures-${group}`, fixtureBuildScript(group), 1800000);
  try {
    if (f.code !== 0 || !f.out.includes(`REQUAL_FIXTURES_OK ${group}`)) throw taskError(`smoke-${group}`, f, `smoke fixture build failed (${f.code})`);
  } catch (e) {
    writeResult(`smoke-${group}`, { kind: "smoke", ok: false, group, error: e instanceof Error ? e.message : String(e), startedAt: f.startedAt, finishedAt: f.finishedAt, wallSec: f.wallSec });
    throw e;
  }
  const r = runShell(`smoke-${group}`, smokeResultScript(group), 3600000);
  try {
    if (r.code !== 0) throw taskError(`smoke-${group}`, r, `smoke group failed (${r.code})`);
    const lines: string[] = [];
    for (const line of r.out.split("\n")) if (/^SMOKE_RESULT \S+ (check|suite) \S+ \S+ \S+$/.test(line)) lines.push(line);
    if (lines.length === 0) throw taskError(`smoke-${group}`, r, "no SMOKE_RESULT lines");
    writeResult(`smoke-${group}`, {
      kind: "smoke",
      ok: true,
      group,
      lines,
      doEviction: group === 4 ? markerValue(r.out, "do-eviction-smokes check ") ?? "" : undefined,
      startedAt: f.startedAt,
      finishedAt: r.finishedAt,
      wallSec: Math.round((f.wallSec + r.wallSec) * 10) / 10,
    });
  } catch (e) {
    writeResult(`smoke-${group}`, { kind: "smoke", ok: false, group, error: e instanceof Error ? e.message : String(e), startedAt: f.startedAt, finishedAt: r.finishedAt, wallSec: Math.round((f.wallSec + r.wallSec) * 10) / 10 });
    throw e;
  }
}
function reproTask(): void {
  const built = loadBuildState();
  const mainDigests = built.digests;
  const startedAt = new Date().toISOString();
  const RH = join(ROOT, "out/requal-repro-home");
  const reproOut = "out/requal-repro";
  try {
    rmSync(RH, { recursive: true, force: true });
    rmSync(join(ROOT, reproOut), { recursive: true, force: true });
    mkdirSync(join(RH, "sproutd", "archives"), { recursive: true });
    const cacheArchives = join(process.env.SPROUTD_CACHE || join(ROOT, ".sproutd-cache"), "archives");
    if (existsSync(cacheArchives)) cpSync(cacheArchives, join(RH, "sproutd", "archives"), { recursive: true });
    const res = buildGeneration(
      reproOut,
      {
        HOME: RH,
        XDG_CACHE_HOME: join(RH, ".cache"),
        ZIG_GLOBAL_CACHE_DIR: join(RH, "zig-global"),
        ZIG_LOCAL_CACHE_DIR: join(RH, "zig-local"),
        SPROUTD_CACHE: join(RH, "sproutd"),
      },
      1800000,
    );
    if (canonical(res.digests) !== canonical(mainDigests)) throw new BuildError("clean rebuild does not reproduce this shard's generation");
    writeResult("repro", {
      kind: "repro",
      ok: true,
      rc: 0,
      provider: res.summary.provider,
      digests: res.digests,
      wallSec: res.wallSec,
      startedAt: res.startedAt,
      finishedAt: res.finishedAt,
    });
  } catch (e) {
    const msg = e instanceof BuildError ? e.message : "clean rebuild internal error";
    const now = new Date().toISOString();
    writeResult("repro", { kind: "repro", ok: false, error: msg, startedAt, finishedAt: now, wallSec: Math.max(0, Math.round((Date.parse(now) - Date.parse(startedAt)) / 100) / 10) });
    throw new Error(`repro: ${msg}`);
  } finally {
    rmSync(RH, { recursive: true, force: true });
    rmSync(join(ROOT, reproOut), { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Shard dispatch
// ---------------------------------------------------------------------------------------------------------------------
const SHARD_TASKS: string[][] = [
  ["smoke-3", "corpus-6", "corpus-4", "a5-0"],
  ["parity-0", "corpus-3", "corpus-7", "parity-9"],
  ["probes", "parity-2", "parity-4", "parity-8", "smoke-5"],
  ["corpus-10", "corpus-9", "smoke-2", "a5-1"],
  ["corpus-11", "smoke-0", "corpus-13", "smoke-4"],
  ["corpus-5", "parity-6", "corpus-0", "repro", "parity-7"],
  ["corpus-1", "corpus-2", "parity-5", "parity-1"],
  ["corpus-8", "corpus-12", "parity-3", "smoke-1"],
];
async function shardMain(idx: number): Promise<void> {
  ensureDirs();
  const built = loadBuildState();
  if (!existsSync(GENERATION)) throw new Error(`generation dir missing: ${GENERATION}`);
  if (!existsSync(WCLI)) throw new Error(`CLI checkout missing: ${WCLI}`);
  writeSpecs();
  const tasks = SHARD_TASKS[idx];
  if (!tasks) throw new Error(`unknown shard ${idx}`);
  for (const t of tasks) {
    console.log(`== shard ${idx}: ${t}`);
    try {
      if (t === "probes") probesTask();
      else if (t.startsWith("corpus-")) corpusTask(Number(t.split("-")[1]));
      else if (t.startsWith("a5-")) a5Task(Number(t.split("-")[1]));
      else if (t.startsWith("parity-")) parityTask(Number(t.split("-")[1]));
      else if (t.startsWith("smoke-")) smokeTask(Number(t.split("-")[1]));
      else if (t === "repro") reproTask();
      else throw new Error(`unknown task ${t}`);
      console.log(`== shard ${idx}: ${t} done`);
    } catch (e) {
      console.error(`== shard ${idx}: ${t} FAILED: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    }
  }
  writeResult(`shard-${idx}`, {
    kind: "shard",
    ok: true,
    shard: idx,
    tasks,
    build: publicBuildSummary(built.summary),
    buildWallSec: built.wallSec,
    buildStartedAt: built.startedAt,
    buildFinishedAt: built.finishedAt,
  });
  console.log(`== shard ${idx} done (generation ${built.summary.abi.slice(0, 8)}, provider hardened)`);
}

// ---------------------------------------------------------------------------------------------------------------------
// Density
// ---------------------------------------------------------------------------------------------------------------------
function downloadPath(name: string): string {
  for (const dir of [DOWNLOADS, OUT, EXPORT]) {
    const p = join(dir, name);
    if (existsSync(p)) return p;
  }
  return join(DOWNLOADS, name);
}
function validateBasePayloadDir(dir: string, label: string, requireRuntime: boolean): number {
  const programsFile = join(dir, "programs.json");
  if (!existsSync(programsFile)) throw new Error(`${label} has no programs.json`);
  let data: any;
  try {
    data = JSON.parse(readFileSync(programsFile, "utf8"));
  } catch {
    throw new Error(`${label} programs.json is unreadable`);
  }
  const count = Array.isArray(data?.programs) ? data.programs.length : 0;
  if (count < 1000) throw new Error(`${label} has ${count} programs, need at least 1000`);
  if (requireRuntime) {
    for (const name of ["native-host", "module-a.so", "libsprout-native.so"]) {
      if (!existsSync(join(dir, "native", name))) throw new Error(`${label} is missing native/${name}`);
    }
  }
  return count;
}
function densityMain(): void {
  ensureDirs();
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const D = join(ROOT, "out/requal-auto/density");
  rmSync(D, { recursive: true, force: true });
  mkdirSync(join(D, "preps"), { recursive: true });
  mkdirSync(join(D, "merged"), { recursive: true });
  mkdirSync(join(D, "results"), { recursive: true });
  let buildSummary: BuildSummary | undefined;
  let buildWallSec = 0;
  try {
    const built = loadBuildState();
    buildSummary = publicBuildSummary(built.summary);
    buildWallSec = built.wallSec;
    const prepDirs: string[] = [];
    for (let i = 0; i < CORPUS_SHARDS; i++) {
      const tgz = downloadPath(`density-prep-${i}.tgz`);
      if (!existsSync(tgz)) throw new Error(`missing density prep for shard ${i} (${tgz})`);
      const dir = join(D, "preps", String(i));
      mkdirSync(dir, { recursive: true });
      const x = spawnSync("tar", ["-xzf", tgz, "-C", dir], { encoding: "utf8" });
      if (x.status !== 0) throw new Error(`cannot extract density prep ${i}: ${(x.stderr || x.stdout || "").slice(-500)}`);
      prepDirs.push(dir);
    }
    const merged = join(D, "merged");
    const mergeRun = spawnSync("bun", ["build/requal-density-merge.ts", merged, join(GENERATION, "native-host"), ...prepDirs], { cwd: ROOT, encoding: "utf8", timeout: 600000 });
    if (mergeRun.status !== 0) throw new Error(`density merge failed: ${(mergeRun.stderr || mergeRun.stdout || "").slice(-1000)}`);
    const mergeLine = (mergeRun.stdout || "").trim().split("\n").pop() ?? "";
    const merge = JSON.parse(mergeLine);
    if (Number(merge.programs) !== 1000) throw new Error(`density merge has ${merge.programs} programs, expected 1000`);
    validateBasePayloadDir(merged, "candidate payload", true);
    const baseArg = process.env.REQUAL_DENSITY_BASE_PAYLOAD || "";
    if (!baseArg) throw new Error("density base payload is required for the same-runner A/B/A/B gate (no A/A fallback)");
    const abs = resolve(ROOT, baseArg);
    if (!existsSync(abs)) throw new Error("REQUAL_DENSITY_BASE_PAYLOAD does not exist");
    let basePayload: string;
    if (statSync(abs).isDirectory()) {
      basePayload = abs;
    } else {
      const baseDir = join(D, "base");
      mkdirSync(baseDir, { recursive: true });
      const x = spawnSync("tar", ["-xzf", abs, "-C", baseDir], { encoding: "utf8" });
      if (x.status !== 0) throw new Error("cannot extract base payload");
      const direct = join(baseDir, "programs.json");
      if (existsSync(direct)) basePayload = baseDir;
      else {
        const sub = spawnSync("find", [baseDir, "-maxdepth", "3", "-name", "programs.json"], { encoding: "utf8" }).stdout.trim().split("\n")[0] ?? "";
        if (!sub) throw new Error("base payload has no programs.json");
        basePayload = dirname(sub);
      }
    }
    validateBasePayloadDir(basePayload, "base payload", true);
    runShell("density-sysctl", "sudo -n sysctl -w vm.dirty_background_bytes=0 vm.dirty_bytes=0 vm.dirty_writeback_centisecs=500 >/dev/null 2>&1 || true\n", 60000);
    const trials: Record<string, any> = {};
    const failures: string[] = [];
    const labels: [string, string, number][] = [
      ["base-1", basePayload, 1],
      ["cand-1", merged, 1],
      ["base-2", basePayload, 2],
      ["cand-2", merged, 2],
    ];
    for (const [label, payload, trial] of labels) {
      const outJson = join(D, "results", `${label}.json`);
      const logFile = join(LOGS, `density-${label}.log`);
      mkdirSync(LOGS, { recursive: true });
      const r = spawnSync(
        "bun",
        ["build/requal-density-gate.ts", "run", payload, outJson, "--count", "1000", "--memory-max", "1536M", "--trial", String(trial)],
        { cwd: ROOT, encoding: "utf8", timeout: 360000, env: { ...process.env, TMPDIR: "/tmp", SPROUTD_BUN: process.env.SPROUTD_BUN || "bun" } },
      );
      writeFileSync(logFile, `${r.stdout ?? ""}\n${r.stderr ?? ""}`);
      const rc = r.status ?? 1;
      let data: any;
      try {
        data = existsSync(outJson) ? JSON.parse(readFileSync(outJson, "utf8")) : undefined;
      } catch {
        data = undefined;
      }
      const run = data;
      const correct = Number(run?.load?.correct ?? 0);
      const requests = Number(run?.load?.requests ?? 0);
      const oom = Number(run?.afterIdle?.memoryEvents?.oom_kill ?? 0);
      const status = String(run?.status ?? "missing");
      const idleKiB = Math.round(Number(run?.idle?.pssMiB ?? 0) * 1024);
      const reqPerSec = Number(run?.load?.reqPerSec ?? 0);
      const error = run?.error ? String(run.error).slice(0, 400) : null;
      if (status !== "passed") failures.push(`${label}: status=${status} (${error ?? ""})`);
      if (requests !== 5000 || correct !== 5000) failures.push(`${label}: ${correct}/${requests} correct (want 5000/5000)`);
      if (oom !== 0) failures.push(`${label}: oom_kill=${oom} (want 0)`);
      if (rc !== 0 && status === "passed") failures.push(`${label}: exit ${rc}`);
      trials[label] = { rc, status, correct, requests, oom, reqPerSec, idleKiB, error };
      console.log(`== density ${label}: ${status} ${correct}/${requests} oom=${oom} (${Math.round((Date.now() - started) / 1000)}s)`);
    }
    const pass = failures.length === 0;
    writeResult("density", {
      kind: "density",
      ok: pass,
      pass,
      count: 1000,
      memoryMax: "1536M",
      order: "base, cand, base, cand",
      basePayload: "production base payload fetched from workflow input density_base_payload_url (not uploaded)",
      candidatePayload: "built from corpus shards in this run",
      harness: "build/requal-density-gate.ts (open-mode sproutd serve, cgroup off, warmed page cache; same trial semantics as benchmarks/release-2026-12/bench.ts density)",
      merge: { ...merge, out: "out/requal-auto/density/merged" },
      trials,
      failures,
      build: buildSummary,
      buildWallSec,
      startedAt,
      finishedAt: new Date().toISOString(),
      wallSec: Math.round((Date.now() - started) / 100) / 10,
    });
    if (!pass) {
      console.error(`== density FAILED: ${failures.join("; ")}`);
      process.exit(1);
    }
    console.log(`== density passed (${Math.round((Date.now() - started) / 1000)}s)`);
  } catch (e) {
    writeResult("density", {
      kind: "density",
      ok: false,
      pass: false,
      error: e instanceof Error ? e.message : String(e),
      ...(buildSummary ? { build: buildSummary, buildWallSec } : {}),
      startedAt,
      finishedAt: new Date().toISOString(),
      wallSec: Math.round((Date.now() - started) / 100) / 10,
    });
    console.error(`== density FAILED: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Gate reconciliation and report
// ---------------------------------------------------------------------------------------------------------------------
interface Span {
  stage: string;
  task: string;
  vm: string;
  start: number;
  end: number;
  wallSec?: number;
  detail?: any;
  error?: string;
}
const spans: Span[] = [];
const stageMetrics: Record<string, any> = {};
const reportExtras: Record<string, any> = {};
let admissionKey = "";
let T0 = Date.now();
function addSpan(s: Omit<Span, "wallSec"> & { wallSec?: number }): void {
  spans.push({ ...s, wallSec: s.wallSec ?? Math.round((s.end - s.start) / 100) / 10 });
}
function readResult(name: string): any {
  const p = join(DOWNLOADS, `result-${name}.json`);
  if (!existsSync(p)) throw new Error(`missing result for ${name}`);
  return JSON.parse(readFileSync(p, "utf8"));
}
function reconcileAdmission(label: string, expectedEntry: any, parts: { taskName: string; specLength: number; summary: any; rows: { id: number | string; status: string }[] }[], requireCompleted: boolean): void {
  let admitted = 0, abiRejected = 0, compileFailed = 0, tested = 0, skipped = 0;
  const rejected: (number | string)[] = [];
  const seen = new Set<string>();
  for (const p of parts) {
    const s = p.summary;
    if (!s) throw new Error(`admission ${label}/${p.taskName}: no summary`);
    admitted += Number(s.admitted ?? 0);
    abiRejected += Number(s.abiRejected ?? 0);
    compileFailed += Number(s.compileFailed ?? 0);
    tested += Number(s.tested ?? 0);
    skipped += Number(s.skipped ?? 0);
    if (requireCompleted && (s.status !== "completed" || Number(s.skipped ?? 0) !== 0 || Number(s.tested ?? 0) !== p.specLength)) {
      throw new Error(`admission ${label}/${p.taskName}: scan did not complete cleanly (status ${s.status}, tested ${s.tested}/${p.specLength}, skipped ${s.skipped})`);
    }
    for (const r of p.rows) {
      const key = String(r.id);
      if (seen.has(key)) throw new Error(`admission ${label}: duplicate id ${key} across shards`);
      seen.add(key);
      if (r.status === "abi_rejected" || r.status === "compile_failed") rejected.push(r.id);
    }
    const cacheKey = typeof s.cacheKey === "string" ? s.cacheKey : "";
    if (cacheKey && !admissionKey) admissionKey = cacheKey;
    else if (cacheKey && admissionKey && cacheKey !== admissionKey) throw new Error(`admission ${label}: cache keys differ (${admissionKey} vs ${cacheKey})`);
  }
  const got = { admitted, abiRejected, compileFailed };
  const want = { admitted: Number(expectedEntry.admitted), abiRejected: Number(expectedEntry.abiRejected), compileFailed: Number(expectedEntry.compileFailed) };
  const gotRejected = rejected.slice().sort(numSort);
  const wantRejected = ((expectedEntry.rejectedIds ?? []) as (number | string)[]).slice().sort(numSort);
  if (requireCompleted && got.admitted + got.abiRejected + got.compileFailed !== parts.reduce((n, p) => n + p.specLength, 0)) {
    throw new Error(`admission ${label}: counts ${canonical(got)} do not cover ${parts.reduce((n, p) => n + p.specLength, 0)} programs (tested ${tested}, skipped ${skipped})`);
  }
  if (canonical(got) !== canonical(want) || canonical(gotRejected) !== canonical(wantRejected)) {
    throw new Error(`admission ${label}: got ${canonical(got)} rejected ${JSON.stringify(gotRejected)}, expected ${canonical(want)} rejected ${JSON.stringify(wantRejected)}`);
  }
  stageMetrics.admission ??= {};
  stageMetrics.admission[label] = { ...got, rejectedIds: gotRejected, shards: parts.length, ...(admissionKey ? { admissionKey } : {}) };
}
function reconcileA5(expected: any): void {
  const stages: Record<string, number> = {};
  const names = new Set<string>();
  const apps: { name: string; stage: string }[] = [];
  let files = 0;
  for (let i = 0; i < A5_SHARDS; i++) {
    const res = readResult(`a5-${i}`);
    if (!res.ok) throw new Error(`A5 shard ${i} failed: ${res.error ?? "unknown"}`);
    const jsonPath = join(DOWNLOADS, `a5-${i}.json`);
    if (!existsSync(jsonPath)) throw new Error(`A5 shard ${i}: missing a5-${i}.json`);
    const data = JSON.parse(readFileSync(jsonPath, "utf8")) as { stages: Record<string, number>; apps: { name: string; stage: string }[] };
    files += Number(res.files ?? 0);
    for (const [k, v] of Object.entries(data.stages ?? {})) stages[k] = (stages[k] ?? 0) + Number(v);
    for (const a of data.apps ?? []) {
      if (names.has(a.name)) throw new Error(`A5: duplicate app ${a.name}`);
      names.add(a.name);
      apps.push(a);
    }
  }
  if (canonical(stages) !== canonical(expected.a5)) throw new Error(`A5: got ${canonical(stages)}, expected ${canonical(expected.a5)}`);
  const totalApps = Object.values(stages).reduce((n, v) => n + v, 0);
  if (apps.length !== totalApps) throw new Error(`A5: ${apps.length} app rows for ${totalApps} stage counts`);
  stageMetrics.a5 = { pass: true, stages, apps: apps.length, files, shards: A5_SHARDS };
  reportExtras.a5 = { stages, build_failed: apps.filter((a) => a.stage === "build_failed").map((a) => a.name).sort() };
}
function reconcileParity(expectedData: any, expectedPath: string): void {
  const merged = join(OUT, "stages", "parity-merged");
  rmSync(merged, { recursive: true, force: true });
  mkdirSync(merged, { recursive: true });
  const buildApps: Record<string, any> = {};
  const seenAnswers = new Set<string>();
  for (let i = 0; i < PARITY_SHARDS; i++) {
    const res = readResult(`parity-${i}`);
    if (!res.ok) throw new Error(`parity shard ${i} failed: ${res.error ?? "unknown"}`);
    const shardDir = join(OUT, "stages", `parity-shard-${i}`);
    rmSync(shardDir, { recursive: true, force: true });
    mkdirSync(shardDir, { recursive: true });
    const tgz = join(DOWNLOADS, `parity-answers-${i}.tgz`);
    if (!existsSync(tgz)) throw new Error(`parity: missing answers archive for shard ${i}`);
    const x = spawnSync("tar", ["-xzf", tgz, "-C", shardDir]);
    if (x.status !== 0) throw new Error(`parity: cannot extract shard ${i} answers`);
    for (const f of readdirSync(shardDir)) {
      if (!f.endsWith(".sproutd.json") && !f.endsWith(".standalone.json")) continue;
      if (seenAnswers.has(f)) throw new Error(`parity: duplicate answer file ${f}`);
      seenAnswers.add(f);
      copyFileSync(join(shardDir, f), join(merged, f));
    }
    const buildFile = join(shardDir, "build.json");
    if (!existsSync(buildFile)) throw new Error(`parity: shard ${i} has no build.json`);
    const b = JSON.parse(readFileSync(buildFile, "utf8")) as { apps?: Record<string, any> };
    for (const [app, st] of Object.entries(b.apps ?? {})) {
      if (app in buildApps) throw new Error(`parity: duplicate app ${app} in shard build.json`);
      buildApps[app] = st;
    }
  }
  writeFileSync(join(merged, "build.json"), JSON.stringify({ apps: buildApps }, null, 1));
  const expectedApps = parityAppNames();
  for (const app of expectedApps) if (!(app in buildApps)) throw new Error(`parity: no build result for app ${app}`);
  const args = ["test/parity-gate.ts", merged];
  if (expectedData.parity) args.push("--expect", expectedPath);
  const start = Date.now();
  const r = spawnSync(process.execPath, args, { cwd: ROOT, encoding: "utf8", timeout: 300000 });
  addSpan({ stage: "parityGate", task: "parity-gate", vm: "hosted-gate", start, end: Date.now() });
  if (r.status !== 0) throw new Error(`parity gate failed (${r.status}): ${(r.stdout || r.stderr || "").slice(-1500)}`);
  stageMetrics.parity = { pass: true, apps: expectedApps.length, shards: PARITY_SHARDS, expectedChecked: Boolean(expectedData.parity), output: (r.stdout || "").split("\n").slice(-4).join("\n") };
}
const SMOKE_EXPECTED_NAMES = [
  "init-timer", "app-copies", "copies-stack-overflow", "storage-s1", "memory-burst", "cpu-limits",
  "egress-limits", "egress-deadline", "egress-v6-fallback", "compat2", "secret-delete", "scrypt-memory", "token-isolation",
  "stream", "background", "logs", "limits", "queue", "abuse", "fuzz",
  "ws", "abandoned-body", "request-body", "r2-large", "r2-large-standalone",
  "b22", "trigger", "do-eviction-smokes",
  "ops", "unhandled-rejection", "concurrent", "als", "secrets",
];
function reconcileSmokes(): void {
  const smokeResults = new Map<string, { kind: string; a: string; b: string; c: string; group: number }>();
  for (let g = 0; g < SMOKE_GROUPS; g++) {
    const res = readResult(`smoke-${g}`);
    if (!res.ok) throw new Error(`smoke group ${g} failed: ${res.error ?? "unknown"}`);
    for (const line of res.lines ?? []) {
      const m = /^SMOKE_RESULT (\S+) (check|suite) (\S+) (\S+) (\S+)$/.exec(line);
      if (!m) continue;
      if (smokeResults.has(m[1]!)) throw new Error(`smoke result ${m[1]} duplicated`);
      smokeResults.set(m[1]!, { kind: m[2]!, a: m[3]!, b: m[4]!, c: m[5]!, group: g });
    }
    if (g === 4) {
      const ok = /^ok\b/.test(String(res.doEviction ?? ""));
      reportExtras.doEvictionSmokes = { ok, output: [String(res.doEviction ?? "")].filter(Boolean) };
    }
  }
  const missing: string[] = [];
  const bad: string[] = [];
  const rows: Record<string, any> = {};
  for (const name of SMOKE_EXPECTED_NAMES) {
    const r = smokeResults.get(name);
    if (!r) {
      missing.push(name);
      continue;
    }
    if (r.kind === "check") {
      const ok = r.a === "ok";
      rows[name] = { kind: "check", pass: ok, rc: ok ? 0 : r.b, group: r.group };
      if (!ok) bad.push(`${name} (exit ${r.b})`);
    } else {
      const passed = Number(r.a);
      const total = Number(r.b);
      const ok = r.a !== "?" && Number.isFinite(passed) && Number.isFinite(total) && total > 0 && passed === total;
      rows[name] = { kind: "suite", pass: ok, passed: r.a, total: r.b, group: r.group };
      if (!ok) bad.push(`${name} (${r.a}/${r.b})`);
    }
  }
  const extra = [...smokeResults.keys()].filter((n) => !SMOKE_EXPECTED_NAMES.includes(n));
  if (missing.length) bad.push(`missing results: ${missing.join(", ")}`);
  if (extra.length) bad.push(`unexpected results: ${extra.join(", ")}`);
  if (bad.length) {
    stageMetrics.smokes = { pass: false, checks: rows };
    throw new Error(`runtime smokes failed: ${bad.join("; ")}`);
  }
  stageMetrics.smokes = { pass: true, checks: rows, suites: SMOKE_EXPECTED_NAMES.length };
  reportExtras.smokes = rows;
}

const STAGE_BY_PREFIX: [RegExp, string][] = [
  [/^probe-|^b10|^corpus-/, "admission"],
  [/^a5-/, "a5"],
  [/^parity-/, "parity"],
  [/^smoke-/, "smokes"],
  [/^density$/, "density"],
  [/^repro$/, "repro"],
  [/^plan$/, "prep"],
];
function spanStage(task: string): string {
  for (const [re, stage] of STAGE_BY_PREFIX) if (re.test(task)) return stage;
  return "other";
}
function gateMain(): void {
  ensureDirs();
  const expectedInfo = loadExpected();
  let state: any = null;
  let failureMessage = "";
  let green = true;
  const buildEntries: { name: string; build: BuildSummary; wallSec?: number }[] = [];
  const addFailure = (msg: string): void => {
    failureMessage = failureMessage ? `${failureMessage}; ${msg}` : msg;
    green = false;
  };
  try {
    state = loadPlanState();
    T0 = Date.parse(state.startedAt) || Date.now();
  } catch (e) {
    addFailure(`plan state missing: ${e instanceof Error ? e.message : String(e)}`);
    T0 = Date.now();
  }
  // Collect task spans and check failures from result files.
  const resultFiles = existsSync(DOWNLOADS) ? readdirSync(DOWNLOADS).filter((f) => f.startsWith("result-") && f.endsWith(".json")) : [];
  for (const f of resultFiles) {
    try {
      const r = JSON.parse(readFileSync(join(DOWNLOADS, f), "utf8"));
      if (r.startedAt && r.finishedAt) {
        const start = Date.parse(r.startedAt);
        const end = Date.parse(r.finishedAt);
        if (Number.isFinite(start) && Number.isFinite(end)) {
          const name = f.slice("result-".length, -".json".length);
          addSpan({ stage: r.kind === "scan" && name === "probes" ? "admission" : r.kind === "smoke" ? "smokes" : r.kind === "density" ? "density" : r.kind === "repro" ? "repro" : r.kind === "a5" ? "a5" : r.kind === "parity" ? "parity" : spanStage(name), task: name, vm: "github-hosted", start, end, wallSec: r.wallSec });
        }
      }
      if (r.ok === false) addFailure(`${r.task ?? f}: ${r.error ?? "failed"}`);
      if (r.kind === "smoke" && r.ok && r.lines) {
        // save smoke result temp for reconcile? readResult handles it
      }
    } catch {
      /* gate reconciliation reports missing/corrupt result */
    }
  }
  try {
    const expectedDigests = loadBuildExpected();
    const wantCanonical = canonical(expectedDigests);
    const addBuild = (name: string, raw: any, wallSec: any): void => {
      if (!raw || typeof raw !== "object") throw new Error(`${name}: missing build summary`);
      if (raw.provider !== "hardened") throw new Error(`${name}: provider ${String(raw.provider ?? "none")} is not hardened`);
      if (raw.target !== HARDENED_TARGET) throw new Error(`${name}: target ${String(raw.target ?? "none")} is not ${HARDENED_TARGET}`);
      if (raw.matchesExpected !== true) throw new Error(`${name}: build does not match inputs/expected.json`);
      const d = digestsOf(raw as BuildSummary);
      if (canonical(d) !== wantCanonical) throw new Error(`${name}: digests do not match inputs/expected.json`);
      buildEntries.push({ name, build: publicBuildSummary(raw as BuildSummary), wallSec: typeof wallSec === "number" ? wallSec : undefined });
    };
    for (let i = 0; i < SHARDS; i++) {
      const res = readResult(`shard-${i}`);
      if (!res.ok) throw new Error(`shard-${i} failed: ${res.error ?? "unknown"}`);
      addBuild(`shard-${i}`, res.build, res.buildWallSec);
    }
    const dens = readResult("density");
    addBuild("density", dens.build, dens.buildWallSec);
    if (buildEntries.length !== SHARDS + 1) throw new Error(`expected ${SHARDS + 1} hardened builder results, got ${buildEntries.length}`);
    const first = buildEntries[0]!.build;
    stageMetrics.build = {
      pass: true,
      mode: "github-hosted-per-job-rebuild",
      abi: first.abi,
      channel: first.channel,
      provider: "hardened",
      target: HARDENED_TARGET,
      matchesExpected: true,
      digests: expectedDigests,
      identicalAcrossVms: true,
      runners: SHARDS + 2,
      builders: buildEntries.map((b) => b.name),
      buildWallSec: Object.fromEntries(buildEntries.map((b) => [b.name, b.wallSec ?? null])),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    addFailure(`build: ${msg}`);
    stageMetrics.build = { pass: false, error: msg };
  }
  try {
    const exp = expectedInfo.data;
    // Admission: probes + b10 + b10-real + 14 corpus shards.
    const scanning: [string, string, string, number, boolean][] = [
      ["probe-analysis", "analysis-probes.json", "test/corpus/analysis-probes.json", localSpecLength("test/corpus/analysis-probes.json"), true],
      ["probe-globals", "globals-probes.json", "test/corpus/globals-probes.json", localSpecLength("test/corpus/globals-probes.json"), false],
      ["b10", "b10-specs.json", "test/corpus/b10-specs.json", localSpecLength("test/corpus/b10-specs.json"), false],
      ["b10-real", "b10-real-specs.json", "test/corpus/b10-real-specs.json", localSpecLength("test/corpus/b10-real-specs.json"), false],
    ];
    for (const [task, label, , specLength, probeUnits] of scanning) {
      if (!exp.admission[label]) continue;
      const res = readResult(task);
      if (!res.ok) throw new Error(`admission ${task}: ${res.error ?? "failed"}`);
      reconcileAdmission(label, exp.admission[label], [{ taskName: task, specLength, summary: res.summary, rows: res.rows }], true);
      void probeUnits;
    }
    const expCorpus = exp.admission["density-workloads.json"];
    if (!expCorpus) throw new Error("expected file has no density-workloads.json entry");
    const ranges = corpusRanges(Number(state?.corpusShards ?? CORPUS_SHARDS));
    const parts: { taskName: string; specLength: number; summary: any; rows: { id: number | string; status: string }[] }[] = [];
    for (let i = 0; i < ranges.length; i++) {
      const res = readResult(`corpus-${i}`);
      if (!res.ok) throw new Error(`admission corpus-${i}: ${res.error ?? "failed"}`);
      parts.push({ taskName: `corpus-${i}`, specLength: ranges[i]!.hi - ranges[i]!.lo, summary: res.summary, rows: res.rows });
    }
    reconcileAdmission("density-workloads.json", expCorpus, parts, true);
  } catch (e) {
    addFailure(`admission: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    reconcileA5(expectedInfo.data);
  } catch (e) {
    addFailure(`a5: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    reconcileParity(expectedInfo.data, expectedInfo.path);
  } catch (e) {
    addFailure(`parity: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    reconcileSmokes();
  } catch (e) {
    addFailure(`smokes: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    const d = readResult("density");
    if (!d.ok || !d.pass) throw new Error(`${d.error ?? ""} ${(d.failures ?? []).join("; ")}`.trim() || "density failed");
    stageMetrics.density = {
      pass: true,
      count: d.count,
      memoryMax: d.memoryMax,
      order: d.order,
      basePayload: d.basePayload,
      candidatePayload: d.candidatePayload,
      harness: d.harness,
      merge: d.merge,
      trials: d.trials,
      failures: [],
    };
  } catch (e) {
    addFailure(`density: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    const rp = readResult("repro");
    if (!rp.ok) throw new Error(rp.error ?? "failed");
    if (rp.provider !== "hardened") throw new Error(`clean rebuild provider is ${String(rp.provider ?? "none")}, expected hardened`);
    const want = loadBuildExpected();
    if (canonical(rp.digests) !== canonical(want)) throw new Error(`clean build ${canonical(rp.digests)} != expected ${canonical(want)}`);
    stageMetrics.repro = { pass: true, rc: rp.rc, provider: rp.provider, digests: rp.digests, wallSec: rp.wallSec };
  } catch (e) {
    addFailure(`repro: ${e instanceof Error ? e.message : String(e)}`);
  }
  const finishedAt = new Date().toISOString();
  const totalSec = Math.round((Date.now() - T0) / 100) / 10;
  const stageSummary: Record<string, { wallSec: number; startSec: number; endSec: number; tasks: number }> = {};
  for (const s of spans) {
    const cur = stageSummary[s.stage] ?? { wallSec: 0, startSec: Number.POSITIVE_INFINITY, endSec: 0, tasks: 0 };
    cur.startSec = Math.min(cur.startSec, (s.start - T0) / 1000);
    cur.endSec = Math.max(cur.endSec, (s.end - T0) / 1000);
    cur.wallSec = Math.round((cur.endSec - cur.startSec) * 10) / 10;
    cur.tasks += 1;
    stageSummary[s.stage] = cur;
  }
  const cleanup = { deleted: [], remaining: [], wallSec: 0, verifiedAt: new Date().toISOString(), mode: "github-hosted (runners are ephemeral; no VMs created)" };
  const report = {
    schema: "sproutd-requal-report-v1",
    green,
    verdict: green ? "green" : "red",
    exitCode: green ? 0 : 1,
    failure: failureMessage || null,
    runId: process.env.REQUAL_RUN_ID || `hosted-${process.env.GITHUB_RUN_ID || "local"}`,
    startedAt: state?.startedAt ?? null,
    finishedAt,
    totalSec,
    tier: "porffor",
    channel: buildEntries[0]?.build.channel ?? state?.channel ?? "unknown",
    backend: "github-hosted",
    shards: SHARDS,
    runners: SHARDS + 2,
    snapshot: null,
    expected: DEFAULT_EXPECTED,
    generation: {
      abi: stageMetrics.build?.abi ?? null,
      builds: buildEntries.map((b) => ({ vm: `github-hosted-${b.name}`, build: b.build, wallSec: b.wallSec ?? null })),
    },
    admissionKey: admissionKey || null,
    stages: stageMetrics,
    spans: spans.map((s) => ({ stage: s.stage, task: s.task, vm: s.vm, startSec: Math.round((s.start - T0) / 100) / 10, endSec: Math.round((s.end - T0) / 100) / 10, wallSec: s.wallSec, ...(s.detail !== undefined ? { detail: s.detail } : {}), ...(s.error ? { error: s.error } : {}) })),
    cache: { strategy: "actions/cache public pinned archives + public CLI toolchain cache + public examples cache only; no generation or build outputs; per-job hardened rebuild (no generation artifact); non-hardened gate result artifacts only" },
    vms: [],
    cleanup,
    timings: "out/requal-timings.json",
    status: "out/requal.status",
    plan: "out/requal-plan.txt",
    extras: reportExtras,
    refs: { repoCommit: state?.repoCommit ?? null, cliCommit: state?.cliCommit ?? null, cliRef: state?.cliRef ?? null },
  };
  writeFileSync(join(ROOT, "out/requal-report.json"), JSON.stringify(report, null, 2));
  const md: string[] = [];
  md.push(`# Requalification report: ${report.verdict.toUpperCase()} (porffor, ${report.channel})`);
  md.push("");
  md.push(`- Green: **${green}** (exit ${green ? 0 : 1})`);
  if (failureMessage) md.push(`- Failure: ${failureMessage.replace(/\n/g, " ").slice(0, 800)}`);
  md.push(`- Run: \`${report.runId}\`, backend github-hosted, shards ${SHARDS}, generation \`${report.generation.abi ?? "?"}\`, expected \`${DEFAULT_EXPECTED}\``);
  md.push(`- Total: ${totalSec} s; timing JSON \`out/requal-timings.json\`, status \`out/requal.status\`, plan \`out/requal-plan.txt\``);
  md.push("");
  md.push("## Stage wall times (overlapping stages run concurrently)");
  md.push("");
  md.push("| Stage | Wall (s) | Tasks |");
  md.push("| --- | ---: | ---: |");
  for (const [k, v] of Object.entries(stageSummary).sort((a, b) => a[1].startSec - b[1].startSec)) md.push(`| ${k} | ${v.wallSec} | ${v.tasks} |`);
  md.push("");
  md.push("## Gate results");
  md.push("");
  md.push("```json");
  md.push(JSON.stringify(report.stages, null, 2).slice(0, 16000));
  md.push("```");
  md.push("");
  md.push("## Cleanup");
  md.push("");
  md.push("- GitHub-hosted runners are ephemeral; no Boat VMs were created or left behind.");
  md.push("");
  writeFileSync(join(ROOT, "out/requal-report.md"), md.join("\n"));
  writeFileSync(
    join(ROOT, "out/requal-timings.json"),
    JSON.stringify(
      {
        tier: "porffor",
        channel: report.channel,
        shards: SHARDS,
        backend: "github-hosted",
        runId: report.runId,
        startedAt: state?.startedAt ?? null,
        finishedAt,
        totalSec,
        green,
        stages: stageSummary,
        spans: report.spans,
        cache: report.cache,
        cleanup,
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(ROOT, "out/requal.status"),
    [
      `started ${state?.startedAt ?? "unknown"}, ${totalSec} s ago`,
      `backend github-hosted, shards ${SHARDS}, generation ${report.generation.abi ?? "?"}`,
            `admission cache ${admissionKey || "unchanged"}`,
      green ? `done (tier porffor)` : `FAILED: ${failureMessage}`,
      "",
    ].join("\n"),
  );
  const planLines = [
    `tier porffor, generation ${String(report.generation.abi ?? "").slice(0, 8)} (${report.channel}), admission cache ${admissionKey || "unchanged"}, backend github-hosted`,
    `expected ${DEFAULT_EXPECTED}`,
    ...(admissionKey ? [`on promotion set admissionKey in ${DEFAULT_EXPECTED} to ${admissionKey}`] : []),
  ];
  writeFileSync(join(ROOT, "out/requal-plan.txt"), planLines.join("\n") + "\n");
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      writeFileSync(process.env.GITHUB_STEP_SUMMARY, md.join("\n"), { flag: "a" });
    } catch {
      /* best effort */
    }
  }
  if (green) {
    console.log("== every gate passed");
    process.exit(0);
  } else {
    console.error(`FAILED: ${failureMessage}`);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------------------------------------------------
async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] === "--set-date") {
    const file = argv[1];
    const date = argv[2];
    if (!file || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      console.error("usage: bun build/requal-hosted.ts --set-date PATH DATE");
      process.exit(2);
    }
    const text = readFileSync(file, "utf8").replace(/"compatibility_date":\s*"[0-9-]*"/, `"compatibility_date": "${date}"`);
    writeFileSync(file, text);
    process.exit(0);
  }
  if (argv[0] === "plan") return await planMain();
  if (argv[0] === "plan-warm") {
    await planWarmMain();
    return;
  }
  if (argv[0] === "plan-examples") {
    await planExamplesMain();
    return;
  }
  if (argv[0] === "build") return await buildMain();
  if (argv[0] === "fetch-base") {
    const url = argv[1];
    const out = argv[2];
    if (url === undefined || out === undefined) {
      console.error("usage: bun build/requal-hosted.ts fetch-base URL OUT");
      process.exit(2);
    }
    return await fetchBaseMain(url, out);
  }
  if (argv[0] === "shard") {
    const idx = Number(argv[1]);
    if (!Number.isInteger(idx) || idx < 0 || idx >= SHARDS) throw new Error(`shard index must be 0..${SHARDS - 1}`);
    return await shardMain(idx);
  }
  if (argv[0] === "density") return densityMain();
  if (argv[0] === "gate") return gateMain();
  console.error("usage: bun build/requal-hosted.ts plan|plan-warm|plan-examples|build|fetch-base URL OUT|shard <0..7>|density|gate|--set-date PATH DATE");
  process.exit(2);
}
if (import.meta.main) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.stack ?? e.message : String(e));
    process.exit(1);
  });
}
