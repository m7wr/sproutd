// sproutd (open mode) against pinned workerd on one Linux box: one trial per invocation.
//
//   bun bench.ts prepare PAYLOAD PACK [PACK...]     modules, workerd fixtures, and the expected answer of every program
//   bun bench.ts density PAYLOAD --engine sproutd|workerd --count N --memory-max 1536M --trial T --out R.jsonl
//   bun bench.ts cold    PAYLOAD --engine E --samples 100 --trial T --out R.jsonl
//   bun bench.ts wake    PAYLOAD --engine E --count 1000 --trial T --out R.jsonl [--first-timeline]
//   bun bench.ts load    PAYLOAD --engine E --route hello|heavy|bare --rounds 3 --secs 10 --trial T --out R.jsonl
//   bun bench.ts noisy   PAYLOAD --engine E --secs 10 --trial T --out R.jsonl
//   bun bench.ts noisy-wide PAYLOAD --engine E --secs 10 --burners 1,4,8 --ballast-mib 96 --ballast-limit 128 --trial T --out R.jsonl
//   bun bench.ts cpu     PAYLOAD --engine E --warmup 5 --requests 40 --trial T --out R.jsonl
//   bun bench.ts idle    PAYLOAD --engine E --count 100 --secs 60 [--reap-ms 1000] --trial T --out R.jsonl [--hot N [--hot-conns C]] [--cpu-split]
//   bun bench.ts sizes   PAYLOAD --out R.jsonl
//   bun bench.ts ramp    PAYLOAD --engine E --route hello|heavy --mode closed|open ...   (ramp.ts: connection ladder, open-loop rates)
//   bun bench.ts soak    PAYLOAD --engine E --route hello|heavy --secs 3600 ...         (soak.ts: steady load, 10 s samples)
//
// PAYLOAD: native/{native-host,module-a.so,libsprout-native.so,app-N.so}, workers/worker-N.js, programs.json,
// bin/{workerd,loadgen}. CPUs (an 8-vCPU CCX33): server on 2 (its sibling 3 left idle), clients on 4-7, this driver on 0-1.
//
// The survey app set (`prepare ... --survey PAYLOAD/survey-requests.json`, written by appsets/survey/load.ts) measures real
// apps instead of synthetic programs: each app is asked its own request (method, path, body) and a row passes when the app
// answered HTTP at all, which is the rule the survey's MiB figures use. The synthetic default keeps the exact-answer check.
//
// Every stage checks every answer against the one Bun computed in `prepare`. A row says `passed` only when every answer was
// right and the scope saw no OOM kill.
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PINS } from "./versions.ts";
import { appendJsonl, cgroupOf, checkCap, cpuList, cpuUsec, get, option, pct, read, round, sample, scope, sleep, stopUnit, warmPageCache } from "./lib.ts";
import { HOT_MARGIN_MS, HOT_WARM_SECS, cpuSplit, hotField, hotLoadgenArgs, hotPositions, parseHot, parseHotConns, procCpuUsec, slowest, timelinePath, timelineTsv, type FirstRequest } from "./hot.ts";
import { burnerCounts, neighbourConfigs, noisyWide } from "./noisy-wide.ts";
import { SCHEMA_VERSION, sha256File, startClock, timed } from "./schema.ts";

const args = process.argv.slice(2);
const cmd = args[0]!;
const opt = (n: string, d = "") => option(args, "--" + n, d);
const SERVER_CPUS = opt("server-cpus", PINS.serverCpus);
const CLIENT_CPUS = opt("client-cpus", PINS.clientCpus);
const VERSIONS_KEEP = opt("versions-keep");
type Program = { index: number; id: number; family: string; expected: string; verify?: "exact" | "answered" };
type SurveyRequest = { method: "GET" | "POST"; path: string; body?: "item" | "users" | "png" | "bigjson"; headers?: Record<string, string> };
type SurveyRow = {
  index: number;
  id: number;
  family: string;
  group: string;
  name: string;
  boot: string;
  request: SurveyRequest;
  ws?: { path: string; message: string; intervalMs?: number };
  secrets: Record<string, string>;
  worker: string;
  generated: string;
};
type SurveySet = { survey: true; appsRoot: string; apps: SurveyRow[] };
type Payload = { dir: string; programs: Program[]; bench: Record<string, Program>; survey?: SurveySet };

function loadPayload(dir: string): Payload {
  const j = JSON.parse(readFileSync(join(dir, "programs.json"), "utf8"));
  const programs = (j.programs as Program[]).filter((p) => !p.family.startsWith("bench-"));
  const bench = Object.fromEntries((j.programs as Program[]).filter((p) => p.family.startsWith("bench-")).map((p) => [p.family.slice(6), p]));
  const surveyFile = join(dir, "survey-requests.json");
  const survey = existsSync(surveyFile) ? (JSON.parse(readFileSync(surveyFile, "utf8")) as SurveySet) : undefined;
  if (survey && survey.apps.length !== programs.length) throw new Error(`${surveyFile}: ${survey.apps.length} apps, ${programs.length} programs`);
  return { dir, programs, bench, ...(survey ? { survey } : {}) };
}
const surveyRow = (p: Payload, q: Program) => p.survey?.apps.find((r) => r.id === q.id);


// ---------- prepare: the port of test/bench-distinct.py prepare (no Python), plus the bench-* programs ----------
const FAILING = new Set([204, 205, 302, 303]); // Porffor gaps reproduced without sproutd (test/bench-distinct.py)
async function prepare(packs: string[], out: string, surveyFile = "") {
  mkdirSync(join(out, "native"), { recursive: true });
  mkdirSync(join(out, "workers"), { recursive: true });
  if (surveyFile) return prepareSurvey(packs, out, resolve(surveyFile));
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  (globalThis as any).__sbSetCompat = () => {};
  const programs: Program[] = [];
  let abi = "";
  // Several packs (compiled in parts) against the same generation: the runtime files must be the same bytes.
  for (const pack of packs) {
    const manifest = JSON.parse(readFileSync(join(pack, "manifest.json"), "utf8"));
    const specs = new Map<number, { id: number; family: string; body?: string }>(
      (JSON.parse(readFileSync(join(pack, "workloads.json"), "utf8")) as { id: number; family: string; body?: string }[]).map((w) => [w.id, w]),
    );
    if (abi && abi !== manifest.abi) throw new Error(`${pack}: abi ${manifest.abi}, not ${abi}`);
    abi = manifest.abi;
    for (const n of ["native-host", "module-a.so", "libsprout-native.so"]) {
      const dest = join(out, "native", n);
      if (existsSync(dest) && !readFileSync(dest).equals(readFileSync(join(pack, "native-host", n)))) throw new Error(`${pack}: ${n} differs`);
      copyFileSync(join(pack, "native-host", n), dest);
    }
    const START = "const __sbUserHandlers = (() => {\n", END = "\nreturn __sbHandlers;\n})();";
    for (const [slot, row] of (manifest.programs as { id: number; family: string }[]).entries()) {
      const spec = specs.get(row.id);
      if (FAILING.has(row.id) || !spec?.body) continue;
      const source = readFileSync(join(pack, `app-${slot}`, "worker.js"), "utf8");
      const start = source.indexOf(START) + START.length, end = source.indexOf(END, start);
      if (start < START.length || end < 0) throw new Error(`app-${slot}: template markers not found`);
      // The same extraction as the historical workerd fixtures: the app's handler code, host-only helpers stubbed.
      const worker = 'globalThis.__forkInitCount=1;\nconst __forkReadToken=()=>"";\nconst __forkStorage=()=>({found:false});\n' + source.slice(start, end) + "\nexport default __sbHandlers;\n";
      const index = programs.length;
      writeFileSync(join(out, "workers", `worker-${index}.js`), worker);
      const dest = join(out, "native", `app-${index}.so`);
      rmSync(dest, { force: true });
      symlinkSync(join(pack, "native-host", `app-${slot}.so`), dest);
      // The expected answer: the same body run by Bun (V8-free, a third engine), x = 11 as the bench asks.
      const r: Response = await new AsyncFunction("x", spec.body)(11);
      programs.push({ index, id: row.id, family: row.family, expected: await r.text() });
    }
  }
  writeFileSync(join(out, "programs.json"), JSON.stringify({ packs, abi, programs }, null, 1));
  console.log(out, programs.length, "programs");
}

// The survey set: the pack holds the real apps compiled by the scan, the worker.js and the request come from the prepared
// tree, and there is no Bun-computed answer to compare with (a real app's handler is its own). `verify: "answered"` records
// that the row's pass rule is "the app answered HTTP", as in the survey.
function prepareSurvey(packs: string[], out: string, surveyFile: string) {
  if (packs.length !== 1) throw new Error("the survey app set is one pack");
  const survey = JSON.parse(readFileSync(surveyFile, "utf8")) as SurveySet;
  const pack = packs[0]!;
  // The runtime the pack was compiled against: the same three files the synthetic set copies, so sproutd can start the host.
  for (const n of ["native-host", "module-a.so", "libsprout-native.so"]) copyFileSync(join(pack, "native-host", n), join(out, "native", n));
  const manifest = JSON.parse(readFileSync(join(pack, "manifest.json"), "utf8"));
  const rows = new Map<number, SurveyRow>(survey.apps.map((r) => [r.id, r]));
  const programs: Program[] = [];
  for (const [slot, row] of (manifest.programs as { id: number; family: string }[]).entries()) {
    const s = rows.get(row.id);
    if (!s) throw new Error(`pack slot ${slot} (id ${row.id}) is not in ${surveyFile}`);
    const index = programs.length;
    copyFileSync(join(survey.appsRoot, s.worker), join(out, "workers", `worker-${index}.js`));
    const dest = join(out, "native", `app-${index}.so`);
    rmSync(dest, { force: true });
    symlinkSync(join(pack, "native-host", `app-${slot}.so`), dest);
    const body = s.request.body;
    if (body) copyFileSync(join(survey.appsRoot, "payload", `${body}.bin`), join(out, `${body}.bin`));
    programs.push({ index, id: row.id, family: row.family, expected: "", verify: "answered" });
  }
  const missing = survey.apps.filter((s) => !programs.some((q) => q.id === s.id));
  if (missing.length) throw new Error(`${missing.length} survey apps were not packed: ${missing.slice(0, 5).map((s) => s.name).join(", ")}`);
  writeFileSync(join(out, "programs.json"), JSON.stringify({ packs, abi: manifest.abi, programs, survey: true }, null, 1));
  console.log(out, programs.length, "survey apps");
}

// ---------- servers ----------
type Server = {
  engine: string;
  port: number;
  spawnedAt: number;
  url: (app: number | string) => string;
  host: (app: number | string) => string | undefined;
  cg?: string;
  unit?: string;
  pid: number;
  stop: () => Promise<void>;
  child: ReturnType<typeof spawn>;
  stderr: () => string;
};
let scratchCounter = 0;
const scratchDir = (p: Payload) => {
  const d = join(p.dir, "..", "scratch", `${process.pid}-${scratchCounter++}`);
  rmSync(d, { recursive: true, force: true });
  mkdirSync(join(d, "state"), { recursive: true });
  return d;
};
type AppList = [string, Program][];
type StartOpts = {
  memoryMax?: string;
  reapMs?: number;
  inScope?: boolean;
  port?: number;
  experimental?: boolean;
  loader?: Program[];
  limits?: { cpuMs?: number; memoryMb?: number };
  /** Per-app overrides, keyed by app name (the noisy neighbour's ballast). sproutd only; workerd has no per-app limits. */
  appLimits?: Record<string, { cpuMs?: number; memoryMb?: number }>;
};

function sproutdConf(p: Payload, dir: string, apps: AppList, o: StartOpts) {
  for (const n of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(p.dir, "native", n), join(dir, n));
  // Open mode (`sandbox open`, what `sproutd serve` writes): rlimits only, no cgroups, uids, Landlock, seccomp or quota; each
  // app is its own process under the user. `versions-keep` is the saved module copies (default 10).
  const lines = [
    `runtime ${dir}`,
    `state ${join(dir, "state")}`,
    `port ${o.port ?? 0}`,
    "sandbox open",
    "cgroup off",
    "boot lazy",
    `reap-ms ${o.reapMs ?? 3_600_000}`,
    ...(VERSIONS_KEEP ? [`versions-keep ${VERSIONS_KEEP}`] : []),
  ];
  for (const [name, prog] of apps) {
    lines.push(`app ${name} ${join(p.dir, "native", `app-${prog.index}.so`)}`, `host ${name} ${name}.localhost`);
    // The CPU stage raises the per-request limits so no workload is throttled (study 117 used the same numbers).
    const lim = o.limits ?? o.appLimits?.[name];
    if (lim) lines.push(`limits ${name}${lim.cpuMs ? ` cpu-ms ${lim.cpuMs}` : ""}${lim.memoryMb ? ` memory-mb ${lim.memoryMb}` : ""}`);
  }
  writeFileSync(join(dir, "sproutd.conf"), lines.join("\n") + "\n");
  return [join(p.dir, "native", "native-host"), "serve", join(dir, "sproutd.conf")];
}
/** The `assets` service behind an app's ASSETS binding, with the config wrangler writes for the same directory. */
function assetsService(dir: string, name: string, appDir: string, assets: { directory: string; html_handling?: string; not_found_handling?: string; base_path?: string; run_worker_first?: unknown }) {
  const root = resolve(appDir, assets.directory);
  const text = (file: string) => {
    const p = join(root, file);
    return existsSync(p) ? readFileSync(p, "utf8") : null;
  };
  const config = JSON.stringify({
    html_handling: assets.html_handling ?? null,
    not_found_handling: assets.not_found_handling ?? null,
    base_path: assets.base_path ?? null,
    run_worker_first: assets.run_worker_first ?? null,
    headers: text("_headers"),
    redirects: text("_redirects"),
    ignore: text(".assetsignore"),
  });
  // The worker service is `a<name>`: the assets service routes every non-asset request to it, entrypoint AssetWorker.
  return `(name = "a${name}-assets", assets = (path = ${JSON.stringify(root)}, config = ${JSON.stringify(config)}, userWorker = (name = "a${name}")))`;
}

/** The shared KV/D1/R2 services and the per-app disk services every survey stanza's bindings point at. */
function workerdShared(dir: string) {
  const at = (sub: string) => join(dir, "shared", sub);
  const mk = (sub: string) => {
    const d = at(sub);
    mkdirSync(d, { recursive: true });
    return d;
  };
  return [
    `(name = "kv", worker = (modules = [(name = "kv.js", bundled = "/workerd/kv.js")], compatibilityDate = "2026-01-01", durableObjectNamespaces = [(className = "KVNamespace", uniqueKey = "kv-ns", enableSql = true)], durableObjectStorage = (localDisk = "kv-storage"), bindings = [(name = "SHARD", durableObjectNamespace = "KVNamespace"), (name = "BLOBS", service = "kv-blobs")]))`,
    `(name = "kv-storage", disk = (path = ${JSON.stringify(mk("kv"))}, writable = true))`,
    `(name = "kv-blobs", disk = (path = ${JSON.stringify(mk("kv-blobs"))}, writable = true))`,
    `(name = "d1", worker = (modules = [(name = "d1.js", bundled = "/workerd/d1.js")], compatibilityDate = "2026-01-01", durableObjectNamespaces = [(className = "D1Database", uniqueKey = "d1-ns", enableSql = true)], durableObjectStorage = (localDisk = "d1-storage"), bindings = [(name = "DATABASE", durableObjectNamespace = "D1Database")]))`,
    `(name = "d1-storage", disk = (path = ${JSON.stringify(mk("d1"))}, writable = true))`,
    `(name = "r2", worker = (modules = [(name = "r2.js", bundled = "/workerd/r2.js")], compatibilityDate = "2026-01-01", bindings = [(name = "BLOBS", service = "r2-blobs")]))`,
    `(name = "r2-blobs", bucket = (path = "r2", localDisk = "r2-storage"))`,
    `(name = "r2-storage", disk = (path = ${JSON.stringify(mk("r2"))}, writable = true))`,
  ];
}

function workerdConf(p: Payload, dir: string, apps: AppList, o: StartOpts, portBase: number) {
  const services: string[] = [], sockets: string[] = [];
  const shared = { kv: false, d1: false, r2: false };
  apps.forEach(([name, prog], i) => {
    copyFileSync(join(p.dir, "workers", `worker-${prog.index}.js`), join(dir, `w-${name}.js`));
    const row = surveyRow(p, prog);
    // A survey app may keep its worker line in `workerd.capnp` next to its source: the app's bindings (KV, D1, a Durable
    // Object, assets, vars) are the prepared tree's to describe, because workerd's config, not a runtime API, is where
    // they live. `__MODULE__` is replaced with the copied module's name, `__ASSETS__` with the app's assets service, and
    // `__DO_STORAGE__` with its Durable Object disk. Without the file the app runs as a plain module with its dummy
    // secrets as text bindings.
    const appRoot = row ? join(p.survey!.appsRoot, row.group, row.name) : "";
    const stanza = row ? join(appRoot, "workerd.capnp") : "";
    let worker: string;
    if (stanza && existsSync(stanza)) {
      worker = readFileSync(stanza, "utf8").trim().split("__MODULE__").join(`w-${name}.js`);
      if (worker.includes("__ASSETS__")) {
        const cfg = JSON.parse(readFileSync(join(appRoot, "wrangler.jsonc"), "utf8")) as { assets: { directory: string; binding?: string } & Record<string, unknown> };
        services.push(assetsService(dir, name, appRoot, cfg.assets));
        worker = worker.split("__ASSETS__").join(JSON.stringify(`a${name}-assets`));
      }
      if (worker.includes("__DO_STORAGE__")) {
        const disk = `do-${name}`;
        const path = join(dir, "shared", disk);
        mkdirSync(path, { recursive: true });
        services.push(`(name = ${JSON.stringify(disk)}, disk = (path = ${JSON.stringify(path)}, writable = true))`);
        worker = worker.split("__DO_STORAGE__").join(JSON.stringify(disk));
      }
      shared.kv ||= worker.includes("kvNamespace");
      shared.d1 ||= worker.includes("cloudflare-internal:d1-api");
      shared.r2 ||= worker.includes("r2Bucket");
    } else {
      const secrets = row ? Object.entries(row.secrets) : [];
      const bindings = secrets.length ? `, bindings = [${secrets.map(([k, v]) => `(name = ${JSON.stringify(k)}, text = ${JSON.stringify(v)})`).join(", ")}]` : "";
      worker = `modules = [(name = "worker.js", esModule = embed "w-${name}.js")], compatibilityDate = "${PINS.workerdCompatDate}"${bindings}`;
    }
    services.push(`(name = "a${name}", worker = (${worker}))`);
    sockets.push(`(name = "s${name}", address = "127.0.0.1:${portBase + i}", http = (), service = "a${name}")`);
  });
  // Bindings name services that must exist in the same config: add each shared one once, only when some stanza asks.
  if (shared.kv || shared.d1 || shared.r2) {
    const all = workerdShared(dir);
    if (shared.kv) services.push(...all.slice(0, 3));
    if (shared.d1) services.push(...all.slice(3, 5));
    if (shared.r2) services.push(...all.slice(5));
  }
  if (o.loader) {
    // workerd's nearest thing to waking a sleeping app: a Dynamic Worker loaded at run time (workerLoader, experimental).
    writeFileSync(join(dir, "codes.json"), JSON.stringify(Object.fromEntries(o.loader.map((q) => [q.index, readFileSync(join(p.dir, "workers", `worker-${q.index}.js`), "utf8")]))));
    writeFileSync(
      join(dir, "loader.js"),
      `import codes from "codes.json";\nlet n = 0;\nexport default { async fetch(req, env) { const u = new URL(req.url); const i = Number(u.pathname.split("/")[2]);\n` +
        ` const name = u.pathname.startsWith("/keep/") ? "k" + i : "w" + i + "-" + n++;\n` +
        ` const w = env.LOADER.get(name, () => ({ compatibilityDate: "${PINS.workerdCompatDate}", mainModule: "w.js", modules: { "w.js": codes[i] } }));\n` +
        ` return w.getEntrypoint().fetch(new Request("http://x/" + u.pathname.split("/").slice(3).join("/") + u.search)); } };\n`,
    );
    services.push(`(name = "loader", worker = (modules = [(name = "loader.js", esModule = embed "loader.js"), (name = "codes.json", json = embed "codes.json")], compatibilityDate = "${PINS.workerdCompatDate}", bindings = [(name = "LOADER", workerLoader = ())]))`);
    sockets.push(`(name = "sloader", address = "127.0.0.1:${portBase - 1}", http = (), service = "loader")`);
  }
  writeFileSync(join(dir, "bench.capnp"), `using Workerd = import "/workerd/workerd.capnp";\nconst config :Workerd.Config = (services = [${services.join(",\n")}], sockets = [${sockets.join(",\n")}]);\n`);
  // KV, D1, R2 and assets are experimental in workerd: a survey run always needs the flag, the others only on request.
  const experimental = o.experimental ?? !!p.survey;
  return [join(p.dir, "bin", "workerd"), "serve", ...(experimental ? ["--experimental"] : []), join(dir, "bench.capnp")];
}

async function start(p: Payload, engine: string, apps: AppList, o: StartOpts = {}): Promise<Server> {
  const dir = scratchDir(p);
  const portBase = 21000; // below the ephemeral range, so client sockets cannot take them
  const command = engine === "sproutd" ? sproutdConf(p, dir, apps, o) : workerdConf(p, dir, apps, o, portBase);
  let child: ReturnType<typeof spawn>, unit: string | undefined, stderr: () => string, firstLine: Promise<string>;
  const spawnedAt = performance.now();
  if (o.inScope !== false) {
    const s = scope(command, { cwd: join(dir, "state"), tag: engine, memoryMax: o.memoryMax ?? "8G", cpus: SERVER_CPUS });
    ({ child, unit, stderr, firstLine } = s);
  } else {
    child = spawn("taskset", ["-c", SERVER_CPUS, ...command], { cwd: join(dir, "state"), stdio: ["ignore", "pipe", "pipe"], detached: true });
    let e = "";
    child.stderr!.on("data", (d) => (e = (e + d).slice(-100_000)));
    stderr = () => e;
    firstLine = new Promise((done) => {
      let b = "";
      child.stdout!.on("data", (d) => {
        b += d;
        const i = b.indexOf("\n");
        if (i >= 0) done(b.slice(0, i));
      });
      child.on("close", () => done(b));
    });
  }
  let port = portBase;
  if (engine === "sproutd") {
    if (o.port) port = o.port;
    else {
      const line = await Promise.race([firstLine, sleep(120_000).then(() => "")]);
      try {
        port = JSON.parse(line).port;
      } catch {
        throw new Error(`sproutd did not start: ${line} ${stderr().slice(-600)}`);
      }
    }
  }
  const names = apps.map(([n]) => n);
  const server: Server = {
    engine,
    port,
    spawnedAt,
    url: (app) => (engine === "sproutd" ? `http://127.0.0.1:${port}` : app === "loader" ? `http://127.0.0.1:${portBase - 1}` : `http://127.0.0.1:${portBase + names.indexOf(String(app))}`),
    host: (app) => (engine === "sproutd" ? `${app}.localhost` : undefined),
    pid: child.pid!,
    unit,
    child,
    stderr,
    stop: async () => {
      if (unit) stopUnit(unit);
      else {
        try {
          process.kill(-child.pid!, "SIGTERM");
        } catch {}
        const t = Date.now();
        while (child.exitCode === null && child.signalCode === null && Date.now() - t < 5000) await sleep(5);
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {}
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
  if (unit) {
    server.cg = cgroupOf(child.pid!, unit);
    checkCap(server.cg, o.memoryMax ?? "8G");
  }
  return server;
}
const ask = (s: Server, app: string, path: string, timeoutMs = 20_000) => get(s.url(app) + path, timeoutMs, s.host(app));
/** One survey app's own request: its method, path, headers and (for POST) the body the loader wrote into the payload. */
async function askApp(p: Payload, s: Server, q: Program, app: string, timeoutMs = 120_000) {
  const row = surveyRow(p, q);
  if (!row) throw new Error(`program ${q.id} is not in the survey request table`);
  // sproutd routes by Host, so the harness's own host header must win over an app request's Host header.
  const headers: Record<string, string> = { ...(row.request.headers ?? {}) };
  if (s.host(app)) {
    for (const k of Object.keys(headers)) if (k.toLowerCase() === "host") delete headers[k];
    headers.host = s.host(app)!;
  }
  const body = row.request.body ? readFileSync(join(p.dir, `${row.request.body}.bin`)) : undefined;
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  const t0 = performance.now();
  try {
    const r = await fetch(s.url(app) + row.request.path, { method: row.request.method, headers, body, signal: c.signal });
    return { status: r.status, body: (await r.text()).slice(0, 300), ms: performance.now() - t0 };
  } catch (e) {
    return { status: 0, body: String(e).slice(0, 200), ms: performance.now() - t0 };
  } finally {
    clearTimeout(t);
  }
}
async function waitReady(s: Server, app: string, path: string, deadlineMs = 300_000) {
  const t = Date.now();
  for (;;) {
    const r = await ask(s, app, path, 10_000);
    if (r.status === 200) return r;
    if (Date.now() - t > deadlineMs || s.child.exitCode !== null) throw new Error(`${s.engine} not ready: ${r.status} ${r.body.slice(0, 100)} ${s.stderr().slice(-400)}`);
    await sleep(20);
  }
}
/** The survey's readiness rule: any HTTP answer, including an app's own 403, but not 404 (sproutd answers `404 app not found` without waking the app). */
const surveyAnswered = (status: number) => status > 0 && status !== 404;
async function waitAnswered(p: Payload, s: Server, q: Program, app: string, deadlineMs = 300_000) {
  const t = Date.now();
  for (;;) {
    const r = await askApp(p, s, q, app, 15_000);
    if (surveyAnswered(r.status)) return r;
    if (Date.now() - t > deadlineMs || s.child.exitCode !== null) throw new Error(`${s.engine} not ready: ${r.status} ${r.body.slice(0, 100)} ${s.stderr().slice(-400)}`);
    await sleep(20);
  }
}
const mainPid = (s: Server) => s.pid;

// ---------- density: N different apps awake in one memory cap ----------
async function density(p: Payload, engine: string, count: number, memoryMax: string, trial: number, outFile: string) {
  if (count > p.programs.length) throw new Error(`only ${p.programs.length} programs`);
  const survey = !!p.survey;
  const clock = startClock();
  const warmed = warmPageCache([join(p.dir, "native"), join(p.dir, "workers"), join(p.dir, "bin")]);
  const apps: AppList = p.programs.slice(0, count).map((q) => [String(q.index), q]);
  const row: any = { schema: SCHEMA_VERSION, kind: "density", engine, count, memoryMax, trial, versionsKeep: VERSIONS_KEEP ? Number(VERSIONS_KEEP) : PINS.versionsKeep, at: clock.startedAt, pageCacheWarmed: warmed, verify: survey ? "answered" : "exact" };
  let s: Server | undefined;
  try {
    const t0 = performance.now();
    s = await start(p, engine, apps, { memoryMax });
    if (survey) await waitAnswered(p, s, apps[0]![1], apps[0]![0]);
    else await waitReady(s, apps[0]![0], "/runtime-app");
    row.serverReadyMs = round(performance.now() - t0, 0);
    const tWarm = performance.now();
    // Warm every app and prove it is the right, distinct program (survey: prove every app answers).
    for (const [name, q] of apps) {
      if (survey) {
        const a = await askApp(p, s, q, name);
        if (!surveyAnswered(a.status)) throw new Error(`app ${name} did not answer: ${a.body}`);
        continue;
      }
      const a = await ask(s, name, "/proof?x=11"), b = await ask(s, name, "/runtime-app");
      if (a.status !== 200 || a.body !== q.expected || b.body !== `proof-${q.id}`) throw new Error(`app ${name} wrong: ${a.status} ${a.body.slice(0, 80)} ${b.body.slice(0, 40)}`);
    }
    row.warmAppsMs = round(performance.now() - tWarm, 0);
    row.readyMs = round(performance.now() - t0, 0);
    const idle = [];
    for (let i = 0; i < 3; i++) {
      await sleep(1000);
      idle.push(sample(s.cg!, mainPid(s)));
    }
    row.idle = idle[2];
    const bad: unknown[] = [];
    const one = async (i: number, phase: string) => {
      const [name, q] = apps[i]!;
      const r = survey ? await askApp(p, s!, q, name) : await ask(s!, name, "/proof?x=11");
      const ok = survey ? surveyAnswered(r.status) : r.status === 200 && r.body === q.expected;
      if (!ok && bad.length < 200) bad.push({ app: i, id: q.id, phase, status: r.status, body: r.body.slice(0, 160), ms: round(r.ms, 1) });
      return { ok, ms: r.ms };
    };
    const serial: number[] = [];
    for (let i = 0; i < count; i++) for (let k = 0; k < 2; k++) serial.push((await one(i, "serial")).ms);
    row.serialMs = { p50: round(pct(serial, 0.5), 3), p95: round(pct(serial, 0.95), 3), p99: round(pct(serial, 0.99), 3) };
    // 5,000 requests to random apps, 32 at a time (the same plan for both engines).
    let seed = trial * 1000 + count;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed / 2147483648);
    const plan = Array.from({ length: 5000 }, () => Math.floor(rand() * count));
    const lat: number[] = [];
    let next = 0,
      correct = 0;
    const tl = performance.now();
    await Promise.all(
      Array.from({ length: 32 }, async () => {
        while (next < plan.length) {
          const r = await one(plan[next++]!, "load");
          lat.push(r.ms);
          correct += r.ok ? 1 : 0;
        }
      }),
    );
    const el = (performance.now() - tl) / 1000;
    row.load = {
      requests: plan.length,
      correct,
      errorPct: round((100 * (plan.length - correct)) / plan.length, 3),
      reqPerSec: round(plan.length / el, 0),
      p50ms: round(pct(lat, 0.5), 2),
      p95ms: round(pct(lat, 0.95), 2),
      p99ms: round(pct(lat, 0.99), 2),
    };
    row.afterTraffic = sample(s.cg!, mainPid(s));
    await sleep(3000);
    row.afterIdle = sample(s.cg!, mainPid(s));
    row.wrongCount = bad.length;
    row.wrong = bad.slice(0, 20);
    const oom = Number(row.afterIdle.memoryEvents.oom_kill ?? 0);
    // A server the OOM killer took down leaves no scope behind (its memory.events are gone): requests are refused or reset.
    const died = s.child.exitCode !== null || s.child.signalCode !== null;
    row.status = died ? "server-killed" : correct !== plan.length ? "incorrect" : oom ? "oom-killed" : "passed";
  } catch (e) {
    row.status = "error";
    row.error = String(e).slice(0, 800);
    if (s?.cg) row.atError = sample(s.cg, mainPid(s));
  } finally {
    if (s) {
      row.stderrTail = s.stderr().slice(-400);
      await s.stop();
    }
  }
  Object.assign(row, timed(clock.startedAt, clock.startedAtMs));
  appendJsonl(outFile, row);
  console.log(engine, count, memoryMax, trial, row.status, row.idle?.pssMiB, row.idle?.cgroupCurrentMiB, row.afterIdle?.cgroupPeakMiB, row.load?.reqPerSec, row.error ?? "");
}

// ---------- cold start: spawn the server to the first correct answer, one app, no scope (a scope's own start is not the engine's) ----------
async function cold(p: Payload, engine: string, samples: number, trial: number, outFile: string) {
  const survey = !!p.survey;
  const clock = startClock();
  const q = survey ? p.programs[0] : p.bench.hello;
  if (!q) throw new Error("cold: the payload has no app to start");
  const app = "hello";
  const ms: number[] = [];
  for (let i = 0; i < samples; i++) {
    const port = 23500 + (i % 50);
    const s = await start(p, engine, [[app, q]], { inScope: false, port });
    const t0 = s.spawnedAt; // just before the spawn: the config files are already written
    const url = engine === "sproutd" ? `http://127.0.0.1:${port}/proof?x=11` : `http://127.0.0.1:21000/proof?x=11`;
    let r;
    for (;;) {
      r = survey ? await askApp(p, s, q, app, 3000) : await get(url, 2000, engine === "sproutd" ? "hello.localhost" : undefined);
      if (survey ? surveyAnswered(r.status) : r.status === 200) break;
      if (performance.now() - t0 > 30_000) throw new Error(`cold: no answer ${r.status} ${s.stderr().slice(-300)}`);
      await sleep(0.5);
    }
    ms.push(performance.now() - t0);
    if (!survey && r.body !== "hello") throw new Error("cold: wrong body " + r.body);
    await s.stop();
  }
  const row = {
    schema: SCHEMA_VERSION,
    kind: "cold",
    engine,
    trial,
    samples,
    ...timed(clock.startedAt, clock.startedAtMs),
    verify: survey ? "answered" : "exact",
    p50: round(pct(ms, 0.5)),
    p95: round(pct(ms, 0.95)),
    p99: round(pct(ms, 0.99)),
    min: round(Math.min(...ms)),
    max: round(Math.max(...ms)),
    ms: ms.map((x) => round(x, 2)),
  };
  appendJsonl(outFile, row);
  console.log("cold", engine, trial, row.p50, row.p95, row.p99);
}

// ---------- wake: sproutd apps asleep (reaped) woken by a request; workerd's nearest: a Dynamic Worker loaded per request ----------
async function wake(p: Payload, engine: string, count: number, trial: number, outFile: string) {
  const clock = startClock();
  const progs = p.programs.slice(0, count);
  const row: any = { schema: SCHEMA_VERSION, kind: "wake", engine, count, trial, at: clock.startedAt };
  const tStart = performance.now();
  const s =
    engine === "sproutd"
      ? await start(p, engine, progs.map((q) => [String(q.index), q]), { memoryMax: "4G", reapMs: 1000 })
      : await start(p, engine, [], { memoryMax: "4G", experimental: true, loader: progs });
  try {
    const path = (q: Program) => (engine === "sproutd" ? ["" + q.index, "/proof?x=11"] : ["loader", `/load/${q.index}/proof?x=11`]);
    if (engine === "sproutd") {
      row.spawnMs = round(performance.now() - tStart, 0);
      await sleep(1500);
      row.deployedAsleep = sample(s.cg!, mainPid(s));
    } else {
      await waitReady(s, "loader", `/keep/${progs[0]!.index}/runtime-app`);
      row.serverReadyMs = round(performance.now() - tStart, 0);
    }
    const first: number[] = [], again: number[] = [];
    // --first-timeline: one line per first request (request index, app, start offset from the first request, latency) in a file
    // next to the results; the row keeps the slowest ten. Off: nothing is recorded and the row has no `firstTimeline`.
    const timeline: FirstRequest[] | undefined = args.includes("--first-timeline") ? [] : undefined;
    const tl0 = performance.now(), tl0At = new Date().toISOString();
    for (const q of progs) {
      const [a, pth] = path(q);
      const startMs = timeline ? performance.now() - tl0 : 0;
      const r = await ask(s, a!, pth!);
      if (r.status !== 200 || r.body !== q.expected) throw new Error(`wake first ${q.index}: ${r.status} ${r.body.slice(0, 80)}`);
      timeline?.push({ request: first.length, app: q.index, startMs, ms: r.ms });
      first.push(r.ms);
    }
    if (timeline) {
      const file = timelinePath(outFile, count, trial);
      writeFileSync(file, timelineTsv(timeline));
      row.firstTimeline = { file: file.slice(file.lastIndexOf("/") + 1), n: timeline.length, startedAt: tl0At, slowest: slowest(timeline, 10) };
    }
    row.afterFirst = sample(s.cg!, mainPid(s));
    if (engine === "sproutd") {
      // Every app was used once; wait for the reaper (reap-ms 1000) to stop them all.
      for (let i = 0; i < 60; i++) {
        await sleep(1000);
        if (sample(s.cg!, mainPid(s)).workers === 0) break;
      }
      row.reaped = sample(s.cg!, mainPid(s));
    }
    for (const q of progs) {
      const [a, pth] = path(q);
      const r = await ask(s, a!, pth!);
      if (r.status !== 200 || r.body !== q.expected) throw new Error(`wake again ${q.index}: ${r.status}`);
      again.push(r.ms);
    }
    // Warm: the same app asked again at once (no wake), for reference. workerd: one loaded Worker kept under a fixed name.
    const warm: number[] = [];
    const q0 = progs[0]!;
    for (let i = 0; i < 200; i++) {
      const [a, pth] = path(q0);
      warm.push((await ask(s, a!, engine === "sproutd" ? pth! : `/keep/${q0.index}/proof?x=11`)).ms);
    }
    const stat = (v: number[]) => ({ p50: round(pct(v, 0.5), 3), p95: round(pct(v, 0.95), 3), p99: round(pct(v, 0.99), 3), max: round(Math.max(...v), 2) });
    row.firstMs = stat(first);
    row.wakeMs = stat(again);
    row.warmMs = stat(warm);
    row.afterWake = sample(s.cg!, mainPid(s));
    row.status = "passed";
  } catch (e) {
    row.status = "error";
    row.error = String(e).slice(0, 600);
  } finally {
    await s.stop();
  }
  Object.assign(row, timed(clock.startedAt, clock.startedAtMs));
  appendJsonl(outFile, row);
  console.log("wake", engine, trial, row.status, JSON.stringify(row.wakeMs), JSON.stringify(row.firstMs), row.error ?? "");
}

// ---------- throughput and latency on one hot app: the Go closed-loop load generator (test/wonder-bench/loadgen) ----------
let loadgenDir = "";
function loadgen(s: Server, app: string, path: string, conns: number, secs: number, warm = 2): Promise<any> {
  const target = s.engine === "sproutd" ? `127.0.0.1:${s.port}|${app}.localhost` : s.url(app).replace("http://", "");
  return runLoadgen(["-c", String(conns), "-d", `${secs}s`, "-warm", `${warm}s`, "-path", path, "-target", target]);
}
function runLoadgen(lgArgs: string[]): Promise<any> {
  return new Promise((done, fail) => {
    const lg = spawn("taskset", ["-c", CLIENT_CPUS, join(loadgenDir, "loadgen"), ...lgArgs], { stdio: ["ignore", "pipe", "inherit"] });
    let o = "";
    lg.stdout!.on("data", (d) => (o += d));
    lg.on("close", () => {
      try {
        done(JSON.parse(o.trim().split("\n").pop()!));
      } catch {
        fail(new Error("loadgen: " + o.slice(0, 300)));
      }
    });
  });
}
const statCpu = () => {
  const m = new Map<number, [number, number]>();
  for (const l of read("/proc/stat").split("\n")) {
    const f = l.split(/\s+/);
    const mm = /^cpu(\d+)$/.exec(f[0] ?? "");
    if (mm) {
      const v = f.slice(1).map(Number);
      m.set(Number(mm[1]), [v[3]! + (v[4] ?? 0), v.reduce((q, x) => q + x, 0)]);
    }
  }
  return m;
};
const busyPct = (a: Map<number, [number, number]>, b: Map<number, [number, number]>, ids: number[]) => {
  let idle = 0,
    tot = 0;
  for (const id of ids) {
    idle += b.get(id)![0] - a.get(id)![0];
    tot += b.get(id)![1] - a.get(id)![1];
  }
  return tot ? round(100 - (100 * idle) / tot, 1) : NaN;
};
async function loadTest(p: Payload, engine: string, route: string, rounds: number, secs: number, conns: number, trial: number, outFile: string) {
  // "bare": a one-line Worker with no app template around it (workerd only: sproutd apps are always compiled into the template).
  if (route === "bare") writeFileSync(join(p.dir, "workers", "worker-bare.js"), 'export default { fetch() { return new Response("hello"); } };\n');
  const prog = route === "hello" ? p.bench.hello! : route === "bare" ? ({ index: "bare", id: 0, family: "bare", expected: "hello" } as unknown as Program) : p.programs[0]!;
  const s = await start(p, engine, [["app", prog]], { memoryMax: "4G" });
  try {
    const r = await waitReady(s, "app", "/proof?x=11");
    if (r.body !== prog.expected) throw new Error(`wrong body ${r.body.slice(0, 80)}`);
    for (let k = 0; k < rounds; k++) {
      const roundClock = startClock();
      const a = statCpu(), c0 = cpuUsec(s.cg!);
      const j = await loadgen(s, "app", "/proof?x=11", conns, secs);
      const b = statCpu(), c1 = cpuUsec(s.cg!);
      const check = await ask(s, "app", "/proof?x=11");
      const attempts = Number(j.ok ?? 0) + Number(j.badStatus ?? 0) + Number(j.errors ?? 0);
      const row = {
        schema: SCHEMA_VERSION,
        kind: "load",
        engine,
        route,
        trial,
        round: k,
        conns,
        secs,
        ...timed(roundClock.startedAt, roundClock.startedAtMs),
        serverCpus: SERVER_CPUS,
        rps: round(j.rps, 0),
        p50: j.p50ms,
        p95: j.p95ms ?? null,
        p99: j.p99ms,
        ok: j.ok,
        bad: j.badStatus,
        errors: j.errors,
        attempts,
        errorPct: attempts ? round((100 * ((j.badStatus ?? 0) + (j.errors ?? 0))) / attempts, 3) : 100,
        cpuUsPerReq: round((c1 - c0) / Math.max(1, j.all), 1),
        serverBusyPct: busyPct(a, b, cpuList(SERVER_CPUS)),
        clientBusyPct: busyPct(a, b, cpuList(CLIENT_CPUS)),
        bodyAfter: check.body === prog.expected,
        mem: sample(s.cg!, mainPid(s)).pssMiB,
      };
      appendJsonl(outFile, row);
      console.log("load", engine, route, trial, k, row.rps, row.p50, row.p95, row.p99, row.serverBusyPct, row.clientBusyPct);
    }
  } finally {
    await s.stop();
  }
}

// ---------- noisy neighbour: hello timed while a CPU-heavy app on the same core is busy ----------
async function noisy(p: Payload, engine: string, secs: number, trial: number, outFile: string) {
  const clock = startClock();
  const s = await start(p, engine, [["hello", p.bench.hello!], ["fib", p.bench.fib27!]], { memoryMax: "4G" });
  const timeHello = async (forSecs: number) => {
    const v: number[] = [];
    const end = performance.now() + forSecs * 1000;
    while (performance.now() < end) {
      const r = await ask(s, "hello", "/proof?x=11");
      if (r.status !== 200 || r.body !== "hello") throw new Error("hello wrong");
      v.push(r.ms);
    }
    return v;
  };
  try {
    await waitReady(s, "hello", "/proof?x=11");
    await waitReady(s, "fib", "/proof?x=11");
    const idle = await timeHello(Math.max(1, secs / 2));
    // Four clients loop on fib(30) against the neighbour (fib's body is fib(x + 16), so x = 14); hello is timed meanwhile.
    const burn = loadgen(s, "fib", "/proof?x=14", 4, secs + 2, 0);
    await sleep(1000);
    const busy = await timeHello(secs);
    const j = await burn;
    const st = (v: number[]) => ({ n: v.length, p50: round(pct(v, 0.5), 3), p95: round(pct(v, 0.95), 3), p99: round(pct(v, 0.99), 3), max: round(Math.max(...v), 2) });
    const row = { schema: SCHEMA_VERSION, kind: "noisy", engine, trial, secs, ...timed(clock.startedAt, clock.startedAtMs), idle: st(idle), busy: st(busy), fibDone: j.all, fibPerSec: round(j.rps, 1) };
    appendJsonl(outFile, row);
    console.log("noisy", engine, trial, JSON.stringify(row.idle), JSON.stringify(row.busy), row.fibDone);
  } finally {
    await s.stop();
  }
}

// ---------- noisy neighbour, widened: N CPU burners, or one app at its memory limit ----------
async function noisyWideStage(p: Payload, engine: string, trial: number, outFile: string) {
  const programs = { hello: p.bench.hello!, fib27: p.bench.fib27!, ballast: p.bench.ballast! };
  const missing = Object.entries(programs).filter(([, q]) => !q).map(([n]) => n);
  if (missing.length) throw new Error(`noisy-wide needs bench-* programs ${missing.join(", ")} in the payload (rebuild it)`);
  await noisyWide({
    engine,
    trial,
    out: outFile,
    secs: Number(opt("secs", "10")),
    memoryMax: opt("memory-max", "4G"),
    programs,
    configs: neighbourConfigs(burnerCounts(opt("burners", "1,4,8")), Number(opt("ballast-mib", "96"))),
    ballastLimitMb: Number(opt("ballast-limit", "128")),
    clientCpus: CLIENT_CPUS,
    loadgenDir,
    start: (apps, o) => start(p, engine, apps as AppList, o),
    waitReady: (s, app, path) => waitReady(s as unknown as Server, app, path),
    ask: (s, app, path) => ask(s as unknown as Server, app, path),
    sampleScope: (s) => sample((s as unknown as Server).cg!, mainPid(s as unknown as Server)),
  });
}

// ---------- CPU-heavy code: every workload, one at a time, client-side time ----------
async function cpu(p: Payload, engine: string, warmup: number, requests: number, trial: number, outFile: string) {
  // The ballast is a memory workload, not a CPU one: the noisy neighbour measures it on its own.
  const names = Object.keys(p.bench).filter((n) => n !== "hello" && n !== "ballast");
  const apps: AppList = names.map((n) => [n, p.bench[n]!]);
  // One server for all workloads: each app boots on its first request. Limits are raised so nothing is throttled.
  const s = await start(p, engine, apps, { memoryMax: "8G", limits: PINS.cpuStage });
  try {
    for (const name of names) {
      const q = p.bench[name]!;
      const first = await waitReady(s, name, "/proof?x=11", 300_000);
      if (first.body !== q.expected) throw new Error(`${name}: answer ${first.body.slice(0, 60)} != ${q.expected.slice(0, 60)}`);
      for (let i = 0; i < warmup; i++) {
        const r = await ask(s, name, "/proof?x=11", 120_000);
        if (r.status !== 200 || r.body !== q.expected) throw new Error(`${name}: changed answer during warm-up`);
      }
      const v: number[] = [];
      for (let i = 0; i < requests; i++) {
        const r = await ask(s, name, "/proof?x=11", 120_000);
        if (r.status !== 200 || r.body !== q.expected) throw new Error(`${name}: changed answer`);
        v.push(r.ms);
      }
      const row = { schema: SCHEMA_VERSION, kind: "cpu", engine, trial, case: name, at: new Date().toISOString(), answer: q.expected.slice(0, 40), firstMs: round(first.ms, 2), p50: round(pct(v, 0.5), 2), p95: round(pct(v, 0.95), 2), min: round(Math.min(...v), 2), max: round(Math.max(...v), 2), requests, warmup };
      appendJsonl(outFile, row);
      console.log("cpu", engine, trial, name, row.p50, row.min, row.max);
    }
    const mem = sample(s.cg!, mainPid(s));
    appendJsonl(outFile.replace(/\.jsonl$/, "-memory.jsonl"), { schema: SCHEMA_VERSION, kind: "cpu-memory", engine, trial, pssMiB: mem.pssMiB, cgroupCurrentMiB: mem.cgroupCurrentMiB, processes: mem.processes });
  } finally {
    await s.stop();
  }
}

// ---------- idle cost: N apps used once, then left alone; memory and CPU over a window ----------
//   --hot N        while N of the apps (spread evenly over the list) are driven closed-loop by loadgen, the rest stay asleep; the
//                  window and its memory rows are then taken under that load (see SCHEMA.md "idle"). 0 or absent: no load.
//   --hot-conns C  loadgen workers for the hot apps (default N)
//   --cpu-split    add `cpuSplit`: the window's CPU as the main process (the frontend) and everything else in the scope
async function idleCost(p: Payload, engine: string, count: number, reapMs: number | undefined, secs: number, trial: number, outFile: string) {
  const hot = parseHot(opt("hot"), count, engine, reapMs);
  const hotConns = parseHotConns(opt("hot-conns"), hot);
  if (hot > 0 && secs * 1000 <= 4 * HOT_MARGIN_MS) throw new Error("--secs is too short for --hot");
  const split = args.includes("--cpu-split");
  const clock = startClock();
  const apps: AppList = p.programs.slice(0, count).map((q) => [String(q.index), q]);
  const s = await start(p, engine, apps, { memoryMax: "8G", reapMs });
  try {
    await waitReady(s, apps[0]![0], "/runtime-app");
    for (const [n, q] of apps) {
      const r = await ask(s, n, "/proof?x=11");
      if (r.body !== q.expected) throw new Error("idle: wrong answer");
    }
    await sleep(Math.max(5000, (reapMs ?? 0) + 4000));
    // With --hot the loadgen window opens HOT_WARM_SECS after it starts (the hot apps wake in that time) and lasts `secs`; the
    // CPU and memory window sits inside it, so the load is steady at both ends.
    const hotApps = hotPositions(count, hot).map((i) => apps[i]!);
    const lg = hot
      ? runLoadgen(hotLoadgenArgs({ conns: hotConns, secs, warmSecs: HOT_WARM_SECS, path: "/proof?x=11", targets: hotApps.map(([n]) => `127.0.0.1:${s.port}|${n}.localhost`) })).then(
          (v) => ({ v }),
          (e) => ({ e }),
        )
      : undefined;
    if (hot) await sleep(HOT_WARM_SECS * 1000 + HOT_MARGIN_MS);
    const t0 = performance.now(), c0 = cpuUsec(s.cg!), p0 = split ? procCpuUsec(read(`/proc/${mainPid(s)}/stat`)) : 0, m0 = sample(s.cg!, mainPid(s));
    await sleep(hot ? secs * 1000 - 2 * HOT_MARGIN_MS : secs * 1000);
    const c1 = cpuUsec(s.cg!), p1 = split ? procCpuUsec(read(`/proc/${mainPid(s)}/stat`)) : 0, m1 = sample(s.cg!, mainPid(s)), t1 = performance.now();
    // Without load the window is `secs` as before; with load it is what was timed, a little shorter than `secs`.
    const winSecs = hot ? (t1 - t0) / 1000 : secs;
    const row: any = { schema: SCHEMA_VERSION, kind: "idle", engine, count, reapMs: reapMs ?? null, secs, trial, ...timed(clock.startedAt, clock.startedAtMs), cpuMsPerMin: round(((c1 - c0) / 1000) * (60 / winSecs), 1), start: m0, end: m1 };
    if (split) row.cpuSplit = cpuSplit({ scopeUsec: c1 - c0, mainUsec: p1 - p0, secs: winSecs });
    if (lg) {
      const r = await lg;
      if ("e" in r) throw new Error(`hot load: ${r.e}`);
      row.hot = hotField({ n: hot, apps: hotApps.map(([n]) => n), conns: hotConns, warmSecs: HOT_WARM_SECS, windowSecs: winSecs, lg: r.v, workersStart: m0.workers, workersEnd: m1.workers });
    }
    appendJsonl(outFile, row);
    console.log("idle", engine, count, reapMs ?? "-", trial, row.cpuMsPerMin, m1.pssMiB, m1.cgroupCurrentMiB, m1.processes);
    if (row.hot) console.log("idle hot", row.hot.n, row.hot.status, row.hot.loadgen.rps, row.hot.loadgen.p50ms, row.hot.loadgen.p99ms, row.hot.loadgen.maxms, "workers", row.hot.workersStart, row.hot.workersEnd);
  } finally {
    await s.stop();
  }
}

function sizes(p: Payload, outFile: string) {
  const sz = (f: string) => statSync(f).size;
  const hash = (f: string) => (existsSync(f) ? sha256File(f) : null);
  const mods = p.programs.map((q) => sz(join(p.dir, "native", `app-${q.index}.so`))).sort((a, b) => a - b);
  const js = p.programs.map((q) => sz(join(p.dir, "workers", `worker-${q.index}.js`))).sort((a, b) => a - b);
  const row = {
    schema: SCHEMA_VERSION,
    kind: "sizes",
    at: new Date().toISOString(),
    sproutd: {
      nativeHost: sz(join(p.dir, "native/native-host")),
      moduleA: sz(join(p.dir, "native/module-a.so")),
      libsproutNative: sz(join(p.dir, "native/libsprout-native.so")),
      helloModule: p.bench.hello ? sz(join(p.dir, "native", `app-${p.bench.hello.index}.so`)) : null,
      appModule: { median: medianOf(mods), p90: pct(mods, 0.9), max: mods[mods.length - 1] },
    },
    workerd: { binary: sz(join(p.dir, "bin/workerd")), workerJs: { median: medianOf(js), max: js[js.length - 1] } },
    hashes: {
      "native-host": hash(join(p.dir, "native/native-host")),
      "module-a.so": hash(join(p.dir, "native/module-a.so")),
      "libsprout-native.so": hash(join(p.dir, "native/libsprout-native.so")),
      "workerd": hash(join(p.dir, "bin/workerd")),
      "loadgen": hash(join(p.dir, "bin/loadgen")),
      helloModule: p.bench.hello ? hash(join(p.dir, "native", `app-${p.bench.hello.index}.so`)) : null,
    },
  };
  appendJsonl(outFile, row);
  console.log(JSON.stringify(row));
}
const medianOf = (a: number[]) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};

// ---------- main ----------
if (cmd === "prepare") {
  const survey = opt("survey");
  const packs = args
    .slice(2)
    .filter((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--survey")
    .map((a) => resolve(a));
  await prepare(packs, resolve(args[1]!), survey);
} else {
  const p = loadPayload(resolve(args[1]!));
  loadgenDir = join(p.dir, "bin");
  const engine = opt("engine", "sproutd"), trial = Number(opt("trial", "0")), out = resolve(opt("out", "results.jsonl"));
  if (!["sproutd", "workerd"].includes(engine)) throw new Error("--engine sproutd|workerd");
  // The survey set has no bench-* programs and no /proof route: only the stages that ask the apps their own requests run.
  if (p.survey && ["wake", "load", "noisy", "noisy-wide", "cpu", "idle"].includes(cmd))
    throw new Error(`${cmd} is not wired to the survey app set (it needs the synthetic bench-* programs)`);
  if (cmd === "density") await density(p, engine, Number(opt("count")), opt("memory-max", "1536M"), trial, out);
  else if (cmd === "cold") await cold(p, engine, Number(opt("samples", "100")), trial, out);
  else if (cmd === "wake") await wake(p, engine, Number(opt("count", "1000")), trial, out);
  else if (cmd === "load") await loadTest(p, engine, opt("route", "hello"), Number(opt("rounds", "3")), Number(opt("secs", "10")), Number(opt("conns", "32")), trial, out);
  else if (cmd === "noisy") await noisy(p, engine, Number(opt("secs", "10")), trial, out);
  else if (cmd === "noisy-wide") await noisyWideStage(p, engine, trial, out);
  else if (cmd === "cpu") await cpu(p, engine, Number(opt("warmup", "5")), Number(opt("requests", "40")), trial, out);
  else if (cmd === "idle") await idleCost(p, engine, Number(opt("count", "100")), opt("reap-ms") ? Number(opt("reap-ms")) : undefined, Number(opt("secs", "60")), trial, out);
  else if (cmd === "sizes") sizes(p, out);
  else if (cmd === "ramp" || cmd === "soak") {
    // S5/S6 live in ramp.ts and soak.ts; they get this file's start-up helpers through a context.
    const route = opt("route", "hello");
    const program = route === "hello" ? p.bench.hello! : p.programs[0]!;
    const ctx = { engine, trial, out, route, program, serverCpus: SERVER_CPUS, clientCpus: CLIENT_CPUS, loadgenDir, startApp: () => start(p, engine, [["app", program]], { memoryMax: "4G" }), waitReady, ask };
    if (cmd === "ramp") await (await import("./ramp.ts")).ramp(ctx, args);
    else await (await import("./soak.ts")).soak(ctx, args);
  }
  else throw new Error("unknown command " + cmd);
}
process.exit(0);
