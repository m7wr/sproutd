import {
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { at, sha256Hex } from "./c-text";
import {
  IDENTITY_KEYS,
  commonIdentity,
  commonUnitNames,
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
  /** Design 069: set on an abi_rejected row when the generation was built with another Bun than this compile runs. */
  bunMismatch?: string;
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
  /**
   * Tell the compiler's JavaScriptCore how much RAM it may assume (`SPROUTD_COMPILE_RAM_MB`), so it collects earlier.
   * It is applied only to a program source of `compileRamMinBytes` or more (see `compileRamHint`).
   */
  compileRamMb?: number;
  /** The smallest program source, in bytes, that gets the hint. Default `COMPILE_RAM_HINT_MIN_BYTES`; 0 gives every program the hint. */
  compileRamMinBytes?: number;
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

/**
 * The smallest program source (the generated file, bytes) that gets the RAM hint. Below it the hint costs 1.0 to 1.7 s of Porffor time for
 * 75 to 170 MiB that a 2 GiB Machine does not need (hello, 311 KB, and a real app, 791 KB); above it (Alchemy, 2.1 MB) memory is what is short.
 */
export const COMPILE_RAM_HINT_MIN_BYTES = 1_500_000;

/** The RAM hint, in MB, for a program source of `sourceBytes`: `ramMb` when the source is large enough, otherwise none. */
export function compileRamHint(
  ramMb: number | undefined,
  sourceBytes: number,
  minBytes: number = COMPILE_RAM_HINT_MIN_BYTES,
): number | undefined {
  return ramMb !== undefined && ramMb > 0 && sourceBytes >= minBytes ? ramMb : undefined;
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
  // 069: app-0/interface.json is part of the generation and its admission key (design 11 section 7). Older
  // generations without it are refused rather than silently keyed on the rest of the tree.
  const interfaceFile = join(frozen, "app-0/interface.json");
  if (!existsSync(interfaceFile)) throw new Error(`${frozen} has no app-0/interface.json (069 interface dump)`);
  const template = ["shared-prelude.js", "anchor-ns.js", "app.js", "worker.js", "metadata.json", "interface.json"].map((file) =>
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

/** Compile flags other than the generation and the program source that can change the result. */
export interface CompileCacheFlags {
  allowIntrinsics: boolean;
  bunVersion: string;
}

export interface AdmissionCacheLocation {
  cacheRoot: string;
  frozen: string;
  generationKey: string;
  cacheKey: string;
  dir: string;
}

export interface AdmissionCacheQuery {
  location: AdmissionCacheLocation;
  sourceSha256: string;
  flags: CompileCacheFlags;
}

export interface AdmissionCacheWrite extends AdmissionCacheQuery {
  row: ScanRow;
  app?: string;
  appIsThinned?: boolean;
}

export interface AdmissionCacheHit {
  row: ScanRow;
  entryDir: string;
  appDir: string;
  materialize: (target: string, full: boolean) => void;
}

const CACHE_FORMAT = 1;
const CACHE_OMITTED_ROW_KEYS = ["id", "family", "command", "cached"];

interface CacheManifest {
  format: number;
  key: string;
  generationKey: string;
  sourceSha256: string;
  allowIntrinsics: boolean;
  bunVersion: string;
  rowSha256: string;
  appSha256?: string;
  appFiles?: number;
  appBytes?: number;
  /** Design 069: the app ABI (64 hex) and build id (64 hex) of the generation this entry was compiled against, from its manifest.json. */
  generationAbi?: string;
  generationBuildId?: string;
}

/** The app ABI and build id the generation's manifest.json records, for the cache entry stamp (undefined when it records none). */
function generationStamp(frozen: string): { generationAbi?: string; generationBuildId?: string } {
  try {
    const manifest = JSON.parse(readFileSync(join(frozen, "manifest.json"), "utf8")) as Record<string, unknown>;
    const out: { generationAbi?: string; generationBuildId?: string } = {};
    if (typeof manifest.abi === "string" && /^[0-9a-f]{64}$/.test(manifest.abi)) out.generationAbi = manifest.abi;
    if (typeof manifest.buildId === "string" && /^[0-9a-f]{64}$/.test(manifest.buildId)) out.generationBuildId = manifest.buildId;
    return out;
  } catch {
    return {};
  }
}

/** The compiler flags for one program; the key records both values so a different flag set cannot hit. */
export function compileCacheFlags(allowIntrinsics: boolean, bunVersion: string = Bun.version): CompileCacheFlags {
  return { allowIntrinsics, bunVersion };
}

/** Where a generation's admission cache lives: keyed by the first 16 hex of `admissionKey(frozen)`. */
export function admissionCacheLocation(cacheRoot: string, frozen: string): AdmissionCacheLocation {
  const generationKey = admissionKey(frozen);
  const cacheKey = generationKey.slice(0, 16);
  return { cacheRoot, frozen, generationKey, cacheKey, dir: join(cacheRoot, "admission", cacheKey) };
}

/** The full content-addressed key of one program compile: generation/compiler identity, source hash and flags. */
export function compileCacheEntryKey(generationKey: string, sourceSha256: string, flags: CompileCacheFlags): string {
  return sha256Hex(
    JSON.stringify({
      format: CACHE_FORMAT,
      generationKey,
      sourceSha256,
      allowIntrinsics: flags.allowIntrinsics,
      bunVersion: flags.bunVersion,
    }),
  );
}

function flagSuffix(flags: CompileCacheFlags): string {
  return sha256Hex(`${flags.allowIntrinsics}\u0000${flags.bunVersion}`).slice(0, 8);
}

function treeDigest(root: string): { sha256: string; files: number; bytes: number } | undefined {
  if (!existsSync(root)) return undefined;
  const hash = createHash("sha256");
  let files = 0;
  let bytes = 0;
  let supported = true;
  const walk = (dir: string, prefix: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (!supported) return;
      const full = join(dir, entry.name);
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const info = lstatSync(full);
      if (info.isDirectory()) {
        hash.update(`D\u0000${rel}\u0000`);
        walk(full, rel);
      } else if (info.isFile()) {
        const data = readFileSync(full);
        hash.update(`F\u0000${rel}\u0000${data.length}\u0000`);
        hash.update(data);
        files++;
        bytes += data.length;
      } else supported = false;
    }
  };
  try {
    walk(root, "");
  } catch {
    return undefined;
  }
  return supported ? { sha256: hash.digest("hex"), files, bytes } : undefined;
}

function materializeApp(entryDir: string, target: string, frozen: string, full: boolean): void {
  rmSync(target, { recursive: true, force: true });
  cpSync(join(entryDir, "app"), target, { recursive: true, verbatimSymlinks: true });
  if (!full) return;
  for (const [compressed, plain] of [
    ["c/porf_main.c.gz", "c/porf_main.c"],
    ["metadata.json.bin.gz", "metadata.json.bin"],
  ] as const) {
    const source = join(target, compressed);
    if (existsSync(source)) {
      mkdirSync(dirname(join(target, plain)), { recursive: true });
      writeFileSync(join(target, plain), gunzipSync(readFileSync(source)));
      rmSync(source, { force: true });
    }
  }
  const frozenApp = join(frozen, "app-0");
  for (const file of ["shared-prelude.js", "anchor-ns.js"]) copyFileSync(join(frozenApp, file), join(target, file));
  for (const unit of commonUnitNames(join(frozenApp, "c"))) {
    const dest = join(target, "c", unit);
    if (!existsSync(dest)) copyFileSync(join(frozenApp, "c", unit), dest);
  }
}

function readCacheEntry(
  dir: string,
  location: AdmissionCacheLocation,
  sourceSha256: string,
  flags: CompileCacheFlags,
  programKey: string,
): { row: ScanRow; app: boolean } | undefined {
  try {
    const manifest = readJson<CacheManifest>(join(dir, "entry.json"));
    if (
      manifest.format !== CACHE_FORMAT ||
      manifest.key !== programKey ||
      manifest.generationKey !== location.generationKey ||
      manifest.sourceSha256 !== sourceSha256 ||
      manifest.allowIntrinsics !== flags.allowIntrinsics ||
      manifest.bunVersion !== flags.bunVersion
    )
      return undefined;
    const rowText = readFileSync(join(dir, "row.json"), "utf8");
    if (sha256Hex(rowText) !== manifest.rowSha256) return undefined;
    const row: ScanRow = JSON.parse(rowText);
    if (
      row.sourceSha256 !== sourceSha256 ||
      (row.status !== "admitted" && row.status !== "abi_rejected" && row.status !== "compile_failed")
    )
      return undefined;
    const appDir = join(dir, "app");
    if (row.status === "admitted") {
      if (manifest.appSha256 === undefined || !existsSync(join(appDir, "metadata.json"))) return undefined;
      const digest = treeDigest(appDir);
      if (
        digest === undefined ||
        digest.sha256 !== manifest.appSha256 ||
        digest.files !== manifest.appFiles ||
        digest.bytes !== manifest.appBytes
      )
        return undefined;
      return { row, app: true };
    }
    if (manifest.appSha256 !== undefined || existsSync(appDir)) return undefined;
    return { row, app: false };
  } catch {
    return undefined;
  }
}

/** A validated cache entry for a program, or undefined on a miss, tamper, or different generation/flags. */
export function readAdmissionCache(query: AdmissionCacheQuery): AdmissionCacheHit | undefined {
  const { location, sourceSha256, flags } = query;
  const programKey = compileCacheEntryKey(location.generationKey, sourceSha256, flags);
  for (const dir of [join(location.dir, sourceSha256), join(location.dir, `${sourceSha256}.${flagSuffix(flags)}`)]) {
    const entry = readCacheEntry(dir, location, sourceSha256, flags, programKey);
    if (entry !== undefined)
      return {
        row: entry.row,
        entryDir: dir,
        appDir: join(dir, "app"),
        materialize: (target, full) => materializeApp(dir, target, location.frozen, full),
      };
  }
  return undefined;
}

function otherFlagsEntry(
  dir: string,
  location: AdmissionCacheLocation,
  sourceSha256: string,
  programKey: string,
): boolean {
  try {
    const manifest = readJson<CacheManifest>(join(dir, "entry.json"));
    return (
      manifest.format === CACHE_FORMAT &&
      manifest.generationKey === location.generationKey &&
      manifest.sourceSha256 === sourceSha256 &&
      manifest.key !== programKey &&
      manifest.key.length === 64
    );
  } catch {
    return false;
  }
}

async function withCacheLock(lock: string, body: () => void): Promise<void> {
  const deadline = Date.now() + 2 * 60_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (!String(error).includes("EEXIST")) throw error;
      try {
        const info = statSync(lock);
        if (Date.now() - info.mtimeMs > 10 * 60_000) rmSync(lock, { recursive: true, force: true });
      } catch {
        // Another writer released the lock between mkdir and stat.
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for compile cache lock ${lock}`);
      await Bun.sleep(20 + Math.floor(Math.random() * 25));
    }
  }
  try {
    body();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/** Store a program's row (and, for an admitted program, its thinned app tree) atomically under the cache lock. */
export async function writeAdmissionCache(write: AdmissionCacheWrite): Promise<void> {
  const { location, sourceSha256, flags, row, app } = write;
  if (row.sourceSha256 !== undefined && row.sourceSha256 !== sourceSha256)
    throw new Error("cache row source does not match its key");
  if (row.status === "admitted" && app === undefined) throw new Error("admitted cache entry needs an app tree");
  if (row.status !== "admitted" && app !== undefined) throw new Error("only admitted cache entries carry an app tree");
  mkdirSync(location.dir, { recursive: true });
  const lock = join(location.dir, `.${sourceSha256}.lock`);
  const programKey = compileCacheEntryKey(location.generationKey, sourceSha256, flags);
  await withCacheLock(lock, () => {
    if (readAdmissionCache(write) !== undefined) return;
    const primary = join(location.dir, sourceSha256);
    const alternate = join(location.dir, `${sourceSha256}.${flagSuffix(flags)}`);
    const target =
      existsSync(primary) && otherFlagsEntry(primary, location, sourceSha256, programKey) ? alternate : primary;
    const token = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
    const temporary = join(location.dir, `.tmp-${sourceSha256}-${token}`);
    try {
      mkdirSync(temporary, { recursive: true });
      if (app !== undefined) {
        cpSync(app, join(temporary, "app"), { recursive: true, verbatimSymlinks: true });
        if (write.appIsThinned !== true) thin(join(temporary, "app"));
      }
      const rowText = pythonJson(jsonWithout(row, CACHE_OMITTED_ROW_KEYS));
      writeFileSync(join(temporary, "row.json"), rowText);
      const appDigest = app === undefined ? undefined : treeDigest(join(temporary, "app"));
      if (app !== undefined && appDigest === undefined) return;
      const manifest: CacheManifest = {
        format: CACHE_FORMAT,
        key: programKey,
        generationKey: location.generationKey,
        sourceSha256,
        allowIntrinsics: flags.allowIntrinsics,
        bunVersion: flags.bunVersion,
        rowSha256: sha256Hex(rowText),
        ...generationStamp(location.frozen),
      };
      if (appDigest !== undefined) {
        manifest.appSha256 = appDigest.sha256;
        manifest.appFiles = appDigest.files;
        manifest.appBytes = appDigest.bytes;
      }
      writeFileSync(join(temporary, "entry.json"), `${JSON.stringify(manifest, null, 2)}\n`);
      let displaced: string | undefined;
      if (existsSync(target)) {
        displaced = join(location.dir, `.trash-${basename(target)}-${token}`);
        renameSync(target, displaced);
      }
      try {
        renameSync(temporary, target);
      } catch (error) {
        if (displaced !== undefined && !existsSync(target)) {
          try {
            renameSync(displaced, target);
            displaced = undefined;
          } catch {
            // Keep the displaced entry for inspection; the caller sees the original rename error.
          }
        }
        throw error;
      }
      if (displaced !== undefined) rmSync(displaced, { recursive: true, force: true });
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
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
  for (const file of [join(app, "c/porf_main.c"), join(app, "metadata.json.bin")])
    writeFileSync(`${file}.gz`, gzipSync(readFileSync(file), { level: 6 }));
  const keep = (name: string): boolean =>
    name.startsWith("worker.js.") || name.startsWith("node_modules") || name === "porf_main.c.gz" || name === "porf.h";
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
  const frozenManifest = readJson<{ abi: string; interfaceSha256?: string; bunVersion?: string }>(join(frozen, "manifest.json"));
  const frozenInterface = join(frozen, "app-0/interface.json");
  if (!existsSync(frozenInterface)) throw new Error(`${frozen} has no app-0/interface.json (069 interface dump)`);
  const frozenInterfaceSha = sha256Hex(readFileSync(frozenInterface));
  if (frozenManifest.interfaceSha256 !== frozenInterfaceSha) {
    throw new Error(`${frozen}: app-0/interface.json sha256 ${frozenInterfaceSha.slice(0, 12)} differs from manifest.json interfaceSha256 ${String(frozenManifest.interfaceSha256 ?? "missing").slice(0, 12)}`);
  }
  const expected = readJson<DynamicMeta>(join(frozen, "app-0/metadata.json"));
  const expectedCount = expected.fnBase[expected.appUnit] ?? 0;
  const frozenC = join(frozen, "app-0/c");
  const baseline: CommonIdentity = commonIdentity(join(frozen, "app-0"), expected, frozenC);
  const location = admissionCacheLocation(options.cacheRoot, frozen);
  const cache = location.dir;
  if (options.useCache) {
    mkdirSync(cache, { recursive: true });
    utimesSync(cache, new Date(), new Date());
  }
  const templateWorker = readFileSync(join(frozen, "app-0/worker.js"), "utf8");
  if (templateWorker.split(ANCHOR).length !== 2)
    throw new Error("the template worker has no single /runtime-init anchor");
  // Read once per scan: the host's CPUs do not change between its apps.
  const jitEnv = porfforJitEnv(options.environment, options.usableCpus ?? hostUsableCpus());
  const compilerEnv = (app: string, sourceBytes: number): CompilerEnvironment => {
    const env: CompilerEnvironment = {};
    for (const name of ["PATH", "TMPDIR"]) {
      const value = options.environment[name];
      if (value !== undefined) env[name] = value;
    }
    env.SB_DYNAMIC_META = join(app, "metadata.json");
    if (Array.isArray(expected.pinnedGlobals)) env.SB_GLOBALS_PIN = pythonJson(expected.pinnedGlobals);
    const ramMb = compileRamHint(options.compileRamMb, sourceBytes, options.compileRamMinBytes);
    if (ramMb !== undefined) env.BUN_JSC_forceRAMSize = String(ramMb * 1048576);
    Object.assign(env, jitEnv);
    return env;
  };
  const bun = Bun.which(options.bun, { PATH: options.environment.PATH ?? "" }) ?? options.bun;
  let stopped = false;

  const store = async (
    row: ScanRow,
    app: string | undefined,
    appIsThinned: boolean,
    flags: CompileCacheFlags,
  ): Promise<void> => {
    if (!options.useCache || row.sourceSha256 === undefined) return;
    await writeAdmissionCache({
      location,
      sourceSha256: row.sourceSha256,
      flags,
      row,
      app,
      appIsThinned,
    });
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
    const allowIntrinsics = spec.generated === undefined || spec.firstParty === true;
    if (allowIntrinsics) command.push("--sb-allow-intrinsics");
    const flags = compileCacheFlags(allowIntrinsics);
    const sourceSha256 = sha256Hex(readFileSync(join(app, "worker.js")));
    const row: ScanRow = {
      id: spec.id,
      family: spec.family,
      sourceSha256,
      command,
    };
    const hit = options.useCache ? readAdmissionCache({ location, sourceSha256, flags }) : undefined;
    if (hit !== undefined) {
      const cachedRow = hit.row;
      if (cachedRow.status === "admitted") hit.materialize(app, keep || !slim);
      for (const [name, value] of Object.entries(cachedRow)) if (!(name in row)) Object.assign(row, { [name]: value });
      row.cached = true;
      return row;
    }
    const started = performance.now();
    const reason = `the compile timed out after ${options.timeoutSeconds} s (raise SPROUTD_COMPAT_TIMEOUT_S, or give the build more CPU)`;
    const outcome = await runCompiler(
      command,
      compilerEnv(
        app,
        spec.generated !== undefined ? statSync(spec.generated).size : statSync(join(app, "worker.js")).size,
      ),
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
      await store(row, undefined, false, flags);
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
    // Design 069: the generation records the Bun that ran its compiler; a different Bun can compile the shared units differently, so
    // a refusal names both versions instead of leaving only the changed parts to explain it.
    if (changed.length > 0 && typeof frozenManifest.bunVersion === "string" && frozenManifest.bunVersion !== Bun.version) {
      row.bunMismatch = `the generation was built with Bun ${frozenManifest.bunVersion}, this compile runs Bun ${Bun.version}`;
    }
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
    await store(row, row.status === "admitted" ? app : undefined, keptThin, flags);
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
    frozenABI: frozenManifest.abi,
    cacheKey: basename(cache),
    scope: SCOPE,
  };
  writeFileSync(join(outDir, "summary.json"), pythonJson({ ...summary }, 2));
  return { rows, summary };
}
