import {
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { at, sha256Hex } from "./c-text";
import {
  IDENTITY_KEYS,
  commonIdentity,
  deepEqual,
  readJson,
  type CommonIdentity,
  type DynamicMeta,
} from "./common-identity";
import { pythonJson, type PythonJsonValue } from "./python-json";

/** One program to admit: a handler `body` inserted into the template app, or `generated`, the standalone build's source of a real project. */
export interface ScanSpec {
  id: number;
  family: string;
  body?: string;
  generated?: string;
  firstParty?: boolean;
}

export interface ScanRow {
  id: number;
  family: string;
  status?: string;
  sourceSha256?: string;
  command?: string[];
  error?: string;
  reason?: string;
  timeoutS?: number;
  changed?: string[];
  commonFunctionCount?: number;
  compileMs?: number;
  changedGlobals?: string[];
  changedUnits?: string[];
  cached?: boolean;
}

export interface ScanOptions {
  /** The generation (the frozen runtime and its template app). */
  frozen: string;
  specs: ScanSpec[];
  /** A directory that does not exist yet: the scan's apps, `results.json`, `summary.json`. */
  outDir: string;
  /** The Bun that runs the Porffor compiler: the kit's own, or the one on `PATH`. */
  bun: string;
  /** Where the compiler runs: its relative lookups (a home directory, a config) start there. */
  cwd?: string;
  jobs: number;
  slim: boolean;
  useCache: boolean;
  /** The admission cache: `<cacheRoot>/admission/<key>/`. */
  cacheRoot: string;
  failFast: boolean;
  allowRejected: ReadonlySet<number>;
  stopFile?: string;
  /** The per-program compile limit, in seconds. */
  timeoutSeconds: number;
  /** Tell the compiler's JavaScriptCore how much RAM it may assume (`SPROUTD_COMPILE_RAM_MB`), so it collects earlier. */
  compileRamMb?: number;
  /** CPUs the scan may use, for `SPROUTD_PORFFOR_FTL=auto`; the host's own (`hostUsableCpus()`) when not given. */
  usableCpus?: number;
  environment: Readonly<Record<string, string | undefined>>;
  onRow?: (row: ScanRow) => void;
}

export interface ScanSummary {
  status: "completed" | "failed_fast";
  tested: number;
  skipped: number;
  families: number;
  admitted: number;
  abiRejected: number;
  compileFailed: number;
  compileTimeout: number;
  cached: number;
  frozenABI: string;
  cacheKey: string;
  scope: string;
}

const MARKER = "globalThis.__sbCompat = ";
const EXPORT_DEFAULT = "export default {";
const ANCHOR = 'if (new URL(request.url).pathname === "/runtime-init")';
const SCOPE =
  "Independent JavaScript source compilation and frozen-ABI admission only. No execution or broad compatibility claim for rejected programs.";

function pathParts(path: string): string[] {
  return path.split(sep);
}

function comparePaths(left: string, right: string): number {
  const a = pathParts(left);
  const b = pathParts(right);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i] ?? "";
    const y = b[i] ?? "";
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

function listFiles(root: string, recursive: boolean): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && recursive) walk(path);
      else if (entry.name.endsWith(".js") && !entry.isDirectory()) found.push(path);
    }
  };
  walk(root);
  return found.sort(comparePaths);
}

/** Everything an admission result depends on: the manifest, the template app and the compiler, not the native host. */
export function admissionKey(frozen: string): string {
  const key = createHash("sha256");
  const template = ["shared-prelude.js", "anchor-ns.js", "app.js", "worker.js", "metadata.json"].map((file) =>
    join(frozen, "app-0", file),
  );
  const files = [
    join(frozen, "manifest.json"),
    ...template,
    ...listFiles(join(frozen, "compiler/compiler"), true),
    ...listFiles(join(frozen, "compiler/runtime"), false),
  ];
  for (const file of files) {
    key.update(Buffer.from(`${relative(frozen, file).split(sep).join("/")}\0`));
    key.update(readFileSync(file));
    key.update(Buffer.from("\0"));
  }
  return key.digest("hex");
}

function pythonRepr(items: readonly string[]): string {
  return `[${items.map((item) => `'${item}'`).join(", ")}]`;
}

interface CompilerEnvironment {
  [name: string]: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// The Porffor child's JIT: FTL on or off (SPROUTD_PORFFOR_FTL=on|off|auto)
// ---------------------------------------------------------------------------------------------------------------------
//
// The compiler is JavaScript running on Bun (JavaScriptCore). Its top JIT tier, FTL, spends about 1.5 s of CPU on
// worker threads compiling the compiler's own hot code during one app compile. On a host with free cores that runs beside
// the main thread and costs no wall time. On a host that delivers about one CPU however many it lists, the FTL threads
// compete with the main thread: measured on a 4-vCPU guest with heavy steal, `BUN_JSC_useFTLJIT=0` took a cold compile of
// the shared prelude from 6.05 s to 5.05 s (paired runs 1.0 to 1.6 s faster) with byte-identical output, and made no
// difference on an M1 with real cores. So the setting is:
//   off   FTL off in the Porffor child (BUN_JSC_useFTLJIT=0), whatever the host
//   on    FTL on, Bun's default: what every release did before this setting
//   auto  FTL off only when this process can use at most one CPU (see `usableCpus`); in every other case, and whenever
//         that cannot be read, FTL stays on. This is the default.
// The variable goes into the Porffor child's environment only (the child gets a clean one: PATH, TMPDIR and the
// `SB_*`/`BUN_JSC_*` entries below), never into the daemon, the bundler or the link. A host that merely looks like one CPU
// (a VM with steal and no quota) cannot be told from a real one inside the guest, so `auto` leaves it alone: set `off` there.

export type PorfforFtl = "on" | "off" | "auto";

/** `SPROUTD_PORFFOR_FTL`: unset, empty or anything but on/off is `auto`. */
export function parsePorfforFtl(value: string | undefined): PorfforFtl {
  const v = (value ?? "").trim().toLowerCase();
  return v === "on" || v === "off" ? v : "auto";
}

/**
 * The CPU quota that applies to this process's cgroup or any above it, in CPUs (cgroup v2 `cpu.max` "<quota> <period>",
 * else v1 `cpu.cfs_quota_us` / `cpu.cfs_period_us`; the lowest wins), or undefined when there is none or it cannot be read.
 * `procCgroup` and `root` are parameters so a test can stand in for /proc/self/cgroup and /sys/fs/cgroup.
 */
export function cgroupCpuQuota(procCgroup = "/proc/self/cgroup", root = "/sys/fs/cgroup"): number | undefined {
  let lines: string[];
  try {
    lines = readFileSync(procCgroup, "utf8").split("\n");
  } catch {
    return undefined;
  }
  let lowest: number | undefined;
  const take = (cpus: number): void => {
    if (Number.isFinite(cpus) && cpus > 0 && (lowest === undefined || cpus < lowest)) lowest = cpus;
  };
  const read = (file: string): string[] | undefined => {
    try {
      return readFileSync(file, "utf8").trim().split(/\s+/);
    } catch {
      return undefined;
    }
  };
  for (const line of lines) {
    const [id, controllers, ...rest] = line.split(":");
    if (id === undefined || controllers === undefined) continue;
    let path = rest.join(":");
    const v2 = id === "0" && controllers === "";
    const v1 = controllers.split(",").includes("cpu");
    if (!v2 && !v1) continue;
    const base = v2 ? root : join(root, "cpu");
    // The limit of a parent holds for its children: walk from the process's cgroup up to the mount.
    for (;;) {
      if (v2) {
        const [quota, period] = read(join(base, path, "cpu.max")) ?? [];
        if (quota !== undefined && /^\d+$/.test(quota)) take(Number(quota) / Number(period ?? 100000));
      } else {
        const quota = read(join(base, path, "cpu.cfs_quota_us"))?.[0];
        const period = read(join(base, path, "cpu.cfs_period_us"))?.[0] ?? "100000";
        if (quota !== undefined && /^\d+$/.test(quota)) take(Number(quota) / Number(period));
      }
      if (path === "" || path === "/") break;
      path = path.slice(0, path.lastIndexOf("/"));
    }
  }
  return lowest;
}

/**
 * How many CPUs this process can use: the lower of the affinity count (`affinityCpus`: sched_getaffinity, which a cpuset
 * cgroup narrows too) and the cgroup CPU quota, which stays fractional (a quota of 1.5 CPUs is 1.5, not the 1 that
 * `availableParallelism` rounds it to). Undefined when neither number exists. Steal on a shared VM is not visible from
 * here and is not counted.
 */
export function usableCpus(affinity: number | undefined, quota: number | undefined): number | undefined {
  const counts = [affinity, quota].filter((n): n is number => n !== undefined && Number.isFinite(n) && n > 0);
  return counts.length === 0 ? undefined : Math.min(...counts);
}

/** The number of CPUs in a kernel CPU list ("0-3,6"), or undefined for text that is not one. */
export function cpuListCount(list: string): number | undefined {
  let count = 0;
  for (const part of list.trim().split(",")) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part.trim());
    if (m === null) return undefined;
    const low = Number(m[1]);
    const high = m[2] === undefined ? low : Number(m[2]);
    if (high < low) return undefined;
    count += high - low + 1;
  }
  return count > 0 ? count : undefined;
}

/**
 * The CPUs this process may run on: `Cpus_allowed_list` of /proc/self/status on Linux (sched_getaffinity, cpuset
 * cgroups included), else `availableParallelism` (macOS and others, where it is the core count). `status` is a parameter so
 * a test can stand in for the file.
 */
export function affinityCpus(status = "/proc/self/status"): number | undefined {
  try {
    const list = /^Cpus_allowed_list:\s*(.+)$/m.exec(readFileSync(status, "utf8"))?.[1];
    const count = list === undefined ? undefined : cpuListCount(list);
    if (count !== undefined) return count;
  } catch {
    // no /proc: fall through
  }
  try {
    return availableParallelism();
  } catch {
    return undefined;
  }
}

/** `usableCpus` for this host: its affinity count and the quota of this process's cgroup. */
export function hostUsableCpus(): number | undefined {
  return usableCpus(affinityCpus(), cgroupCpuQuota());
}

/** Whether the Porffor child runs with FTL off: `off` always, `on` never, `auto` when at most one CPU is usable. */
export function porfforFtlOff(setting: PorfforFtl, cpus: number | undefined): boolean {
  if (setting === "off") return true;
  if (setting === "on") return false;
  return cpus !== undefined && cpus <= 1;
}

/** The JIT settings for the Porffor child's environment, from the daemon's own: nothing, or `BUN_JSC_useFTLJIT=0`. */
export function porfforJitEnv(
  environment: Readonly<Record<string, string | undefined>>,
  cpus: number | undefined,
): Record<string, string> {
  return porfforFtlOff(parsePorfforFtl(environment.SPROUTD_PORFFOR_FTL), cpus) ? { BUN_JSC_useFTLJIT: "0" } : {};
}

interface CompileOutcome {
  kind: "ok" | "failed" | "timeout";
  exitCode: number | null;
}

async function runCompiler(
  command: string[],
  env: CompilerEnvironment,
  cwd: string | undefined,
  logPath: string,
  timeoutSeconds: number,
  reason: string,
): Promise<CompileOutcome> {
  const log = openSync(logPath, "w");
  try {
    const child = Bun.spawn(command, { env, cwd, stdin: "ignore", stdout: log, stderr: log });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutSeconds * 1000);
    const exitCode = await child.exited;
    clearTimeout(timer);
    if (timedOut) {
      writeSync(log, `\n${reason}\n`);
      return { kind: "timeout", exitCode: null };
    }
    return { kind: exitCode === 0 ? "ok" : "failed", exitCode };
  } finally {
    closeSync(log);
  }
}

function programSource(spec: ScanSpec, templateWorker: string): string {
  if (spec.generated !== undefined) {
    const generated = readFileSync(spec.generated, "utf8");
    const cut = generated.indexOf(MARKER);
    const tail = generated.lastIndexOf(EXPORT_DEFAULT);
    if (cut < 0 || tail < 0) throw new Error(`${spec.generated} is not a standalone build's generated source`);
    return `import "./shared-prelude.js";\nglobalThis.__forkInitCount = globalThis.__forkInitCount + 1;\n${generated.slice(cut, tail)}const __forkExport = {${generated.slice(tail + EXPORT_DEFAULT.length)}\nglobalThis.__forkHandler = __forkExport;\n`;
  }
  const handler = `if (new URL(request.url).pathname === "/proof") { const x=Number(new URL(request.url).searchParams.get("x")||11); ${spec.body} }\n    ${ANCHOR}`;
  return templateWorker.split("independent-0").join(`proof-${spec.id}`).split(ANCHOR).join(handler);
}

/** Packing needs only the first admitted app's full tree; for the rest it reads the entry and the metadata image, kept gzipped. */
function thin(app: string): void {
  for (const file of [join(app, "c/porf__main.c"), join(app, "metadata.json.bin")])
    writeFileSync(`${file}.gz`, gzipSync(readFileSync(file), { level: 6 }));
  const keep = (name: string): boolean =>
    name.startsWith("worker.js.") || name.startsWith("node_modules") || name === "porf__main.c.gz" || name === "porf.h";
  const doomed = [
    join(app, "metadata.json.bin"),
    join(app, "shared-prelude.js"),
    join(app, "anchor-ns.js"),
    ...readdirSync(join(app, "c"))
      .filter((name) => !keep(name))
      .map((name) => join(app, "c", name)),
  ];
  for (const path of doomed) rmSync(path, { recursive: true, force: true });
}

interface JsonRecord {
  [key: string]: PythonJsonValue;
}

function jsonWithout<T extends object>(record: T, omitted: readonly string[]): JsonRecord {
  const kept: JsonRecord = {};
  for (const [key, value] of Object.entries(record)) if (!omitted.includes(key)) kept[key] = value;
  return kept;
}

/**
 * Compile independent programs against the frozen runtime and admit those whose common code is byte-for-byte the runtime's.
 * Results are cached per program source under the admission key, so a second scan of the same program costs nothing.
 */
export async function scanPrograms(options: ScanOptions): Promise<{ rows: ScanRow[]; summary: ScanSummary }> {
  const { frozen, specs, slim } = options;
  mkdirSync(options.outDir);
  // The compiler names modules by their path under the entry, and resolves symlinks in the paths it reads: so must the paths it is given (/tmp is one on macOS).
  const outDir = realpathSync(options.outDir);
  writeFileSync(
    join(outDir, "workloads.json"),
    pythonJson(
      specs.map((spec) => jsonWithout(spec, [])),
      2,
    ),
  );
  const expected = readJson<DynamicMeta>(join(frozen, "app-0/metadata.json"));
  const expectedCount = expected.fnBase[expected.appUnit] ?? 0;
  const frozenC = join(frozen, "app-0/c");
  const baseline: CommonIdentity = commonIdentity(join(frozen, "app-0"), expected, frozenC);
  const key = admissionKey(frozen);
  const cache = join(options.cacheRoot, "admission", key.slice(0, 16));
  if (options.useCache) {
    mkdirSync(cache, { recursive: true });
    utimesSync(cache, new Date(), new Date());
  }
  const templateWorker = readFileSync(join(frozen, "app-0/worker.js"), "utf8");
  if (templateWorker.split(ANCHOR).length !== 2)
    throw new Error("the template worker has no single /runtime-init anchor");
  // Read once per scan: the host's CPUs do not change between its apps.
  const jitEnv = porfforJitEnv(options.environment, options.usableCpus ?? hostUsableCpus());
  const compilerEnv = (app: string): CompilerEnvironment => {
    const env: CompilerEnvironment = {};
    for (const name of ["PATH", "TMPDIR"]) {
      const value = options.environment[name];
      if (value !== undefined) env[name] = value;
    }
    env.SB_DYNAMIC_META = join(app, "metadata.json");
    if (Array.isArray(expected.pinnedGlobals)) env.SB_GLOBALS_PIN = pythonJson(expected.pinnedGlobals);
    if (options.compileRamMb !== undefined && options.compileRamMb > 0)
      env.BUN_JSC_forceRAMSize = String(options.compileRamMb * 1048576);
    Object.assign(env, jitEnv);
    return env;
  };
  const bun = Bun.which(options.bun, { PATH: options.environment.PATH ?? "" }) ?? options.bun;
  let stopped = false;

  const store = (row: ScanRow, app: string | undefined): void => {
    if (!options.useCache || row.sourceSha256 === undefined) return;
    const hit = join(cache, row.sourceSha256);
    const temporary = join(cache, `.${row.sourceSha256}.${process.pid}.${Math.random().toString(36).slice(2)}`);
    if (existsSync(join(hit, "row.json")) || (row.status === "admitted" && app === undefined)) return;
    mkdirSync(temporary, { recursive: true });
    if (app !== undefined) cpSync(app, join(temporary, "app"), { recursive: true, verbatimSymlinks: true });
    writeFileSync(join(temporary, "row.json"), pythonJson(jsonWithout(row, ["id", "family", "command"])));
    try {
      renameSync(temporary, hit);
    } catch {
      rmSync(temporary, { recursive: true, force: true });
    }
  };

  const scan = async (spec: ScanSpec, keep: boolean): Promise<ScanRow> => {
    if (options.stopFile !== undefined && existsSync(options.stopFile)) stopped = true;
    if (stopped) return { id: spec.id, family: spec.family, status: "skipped" };
    const app = join(outDir, `app-${spec.id}`);
    mkdirSync(app);
    for (const file of ["shared-prelude.js", "anchor-ns.js", "app.js"])
      copyFileSync(join(frozen, "app-0", file), join(app, file));
    writeFileSync(join(app, "worker.js"), programSource(spec, templateWorker));
    const command = [
      bun,
      join(frozen, "compiler/runtime/index.js"),
      "c",
      join(app, "app.js"),
      "-o",
      join(app, "c"),
      "--sb-entry-file=/sproutd/app.js",
    ];
    if (spec.generated === undefined || spec.firstParty === true) command.push("--sb-allow-intrinsics");
    const row: ScanRow = {
      id: spec.id,
      family: spec.family,
      sourceSha256: sha256Hex(readFileSync(join(app, "worker.js"))),
      command,
    };
    const hit = join(cache, row.sourceSha256 ?? "");
    const cachedRow =
      options.useCache && !keep && existsSync(join(hit, "row.json"))
        ? readJson<ScanRow>(join(hit, "row.json"))
        : undefined;
    if (cachedRow && (cachedRow.status !== "admitted" || slim)) {
      if (cachedRow.status === "admitted") {
        rmSync(app, { recursive: true, force: true });
        cpSync(join(hit, "app"), app, { recursive: true, verbatimSymlinks: true });
      }
      for (const [name, value] of Object.entries(cachedRow)) if (!(name in row)) Object.assign(row, { [name]: value });
      row.cached = true;
      return row;
    }
    const started = performance.now();
    const reason = `the compile timed out after ${options.timeoutSeconds} s (raise SPROUTD_COMPAT_TIMEOUT_S, or give the build more CPU)`;
    const outcome = await runCompiler(
      command,
      compilerEnv(app),
      options.cwd,
      join(app, "compile.log"),
      options.timeoutSeconds,
      reason,
    );
    if (outcome.kind === "timeout") {
      Object.assign(row, {
        status: "compile_timeout",
        error: `Command ${pythonRepr(command)} timed out after ${options.timeoutSeconds} seconds`,
        reason,
        timeoutS: options.timeoutSeconds,
      });
      return row;
    }
    if (outcome.kind === "failed") {
      Object.assign(row, {
        status: "compile_failed",
        error: `Command ${pythonRepr(command)} returned non-zero exit status ${outcome.exitCode}.`,
      });
      store(row, undefined);
      return row;
    }
    const actual = commonIdentity(app, readJson<DynamicMeta>(join(app, "metadata.json")), frozenC);
    const changed = IDENTITY_KEYS.filter((name) => !deepEqual(baseline[name], actual[name]));
    Object.assign(row, {
      status: changed.length === 0 ? "admitted" : "abi_rejected",
      changed,
      commonFunctionCount: actual.commonFunctionCount,
      compileMs: Math.round(performance.now() - started),
    });
    if (changed.includes("commonGlobals")) {
      const known = new Set(baseline.commonGlobals.map((global) => global.name));
      const added = new Set(
        actual.commonGlobals
          .filter((global) => !known.has(global.name))
          .map((global) => global.name.replace(/^_23gsync_/, "")),
      );
      row.changedGlobals = [...added].sort().slice(0, 20);
    }
    if (changed.length > 0) {
      row.changedUnits = Object.keys(baseline.commonUnits)
        .filter((unit) => baseline.commonUnits[unit] !== actual.commonUnits[unit])
        .map((unit) => unit.replace(/(\.js)?\.\w+\.c$/, "").replace(/^_porffor-runtime_/, ""));
    }
    const keptThin = slim && !keep && row.status === "admitted";
    if (keptThin) thin(app);
    store(row, keptThin ? app : undefined);
    return row;
  };

  const results = new Map<number, ScanRow>();
  const sortedRows = (): ScanRow[] =>
    [...results.entries()].sort((left, right) => left[0] - right[0]).map(([, row]) => row);
  const writeResults = (): void => {
    const rows = sortedRows();
    writeFileSync(
      join(outDir, "results.json"),
      pythonJson(
        {
          frozenBuild: frozen,
          expectedCommonFunctions: expectedCount,
          results: rows.map((row) => jsonWithout(row, [])),
        },
        2,
      ),
    );
  };
  const unexpected = (row: ScanRow): boolean =>
    row.status !== "admitted" && row.status !== "skipped" && !options.allowRejected.has(row.id);
  const record = (index: number, row: ScanRow): void => {
    if (options.failFast && unexpected(row)) stopped = true;
    results.set(index, row);
    writeResults();
    options.onRow?.(row);
  };

  let next = 0;
  while (next < specs.length && !stopped) {
    const row = await scan(at(specs, next), true);
    record(next, row);
    next++;
    if (row.status === "admitted") break;
  }
  const queue = Array.from({ length: Math.max(0, specs.length - next) }, (_, offset) => next + offset);
  const worker = async (): Promise<void> => {
    for (let index = queue.shift(); index !== undefined; index = queue.shift())
      record(index, await scan(at(specs, index), false));
  };
  await Promise.all(Array.from({ length: Math.max(1, options.jobs) }, worker));

  const rows = sortedRows();
  writeResults();
  const skipped = rows.filter((row) => row.status === "skipped").length;
  const count = (status: string): number => rows.filter((row) => row.status === status).length;
  const summary: ScanSummary = {
    status: skipped > 0 || (options.failFast && rows.some(unexpected)) ? "failed_fast" : "completed",
    tested: rows.length - skipped,
    skipped,
    families: new Set(rows.map((row) => row.family)).size,
    admitted: count("admitted"),
    abiRejected: count("abi_rejected"),
    compileFailed: count("compile_failed"),
    compileTimeout: count("compile_timeout"),
    cached: rows.filter((row) => row.cached).length,
    frozenABI: readJson<{ abi: string }>(join(frozen, "manifest.json")).abi,
    cacheKey: basename(cache),
    scope: SCOPE,
  };
  writeFileSync(join(outDir, "summary.json"), pythonJson({ ...summary }, 2));
  return { rows, summary };
}
