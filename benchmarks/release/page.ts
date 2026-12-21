// The benchmark page: bun benchmarks/release/page.ts <results-dir> [more-results-dirs...]
//
// Writes <first-dir>/BENCHMARKS.md from the run's own manifest and stage rows. Box type, versions, pins, app set, load
// shape and durations are read from those files. Nothing on the page is a number typed in here. A second directory is how
// a Rivet run (its own stack, its own results) joins the sproutd/workerd tables; Rivet is a column only where it has rows.
//
// A loss is a metric whose sproutd median is worse than another engine the harness measures the same way. Wake is listed
// with the README's label (a reaped process against a Dynamic Worker loader). Rivet cold, density and CPU are a different
// unit and are not losses. No cell divides a measured number by an allocated cap.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { median, readJsonl, round } from "./lib.ts";
import { formatStat, noisyRuleText, stat, type Stat } from "./stats.ts";

type Row = Record<string, any>;
const ENGINES = ["sproutd", "workerd", "rivet"] as const;
type Engine = (typeof ENGINES)[number];

/** Fairness labels. The wake, bare-worker and "does not measure" sentences are the README's. */
export const LABELS = {
  sameBox: "Same box, same core, same memory caps, one engine at a time. The server is pinned to the CPUs recorded in the manifest; the client is pinned off that core.",
  sameApps: "Same apps. The handlers are the density corpus, or the survey set when the manifest says so; workerd runs the same handler body as a module Worker.",
  sameClient: "Same client. Density, cold, wake, CPU and idle use the Bun driver. Routes, the noisy neighbour, ramp and soak use the Go closed-loop load generator.",
  rule: "The rule is fixed before the run. An engine keeps N apps awake in a cap when every trial at that count passed. The step above is reported with its own score.",
  wake: "The wake row compares a reaped process with a Dynamic Worker loader that keeps what it loads.",
  bare: "workerd's bare one-line Worker has no sproutd counterpart.",
  notMeasured: "Nothing here measures TLS, storage, cost, or many busy apps.",
  versionsKeep: "versions-keep is the value on the row. 10 is the default; 0 is the variant with no stored module copies.",
  noRatio: "No cell divides a measured number by an allocated cap. Apps awake in a cap is the density number.",
  openMode: "The sproutd side of this harness is open mode (sandbox open, rlimits only), boot lazy.",
  rivetUnit: "Unit: actor instances of one actor type. They are not compiled apps.",
  rivetCold: "Cold start: an actor start (scheduling, actor storage creation and framework startup). sproutd forks a pre-loaded runtime and workerd loads a Dynamic Worker, which are different operations.",
  rivetNoisy: "Noisy neighbour: a shared event loop. A CPU-heavy actor delays every other actor on that node.",
  rivetBox: "Deployment: one box. The engine container, the node and the client share it. The engine is outside the node's cgroup.",
  rivetClient: "Routes and ramp use the same Go generator as sproutd and workerd, through the engine gateway. Cold, density and CPU use the RivetKit client and are not that measurement.",
} as const;

export type Cell = { engine: string; stat: Stat; compared: number; text: string };
export type Metric = {
  id: string;
  name: string;
  unit: string;
  lowerBetter: boolean;
  digits: number;
  cells: Cell[];
  /** Engines sproutd may be called worse than. An engine with no cell is skipped. */
  comparable: string[];
  caveat?: string;
};
export type Loss = {
  id: string;
  metric: string;
  unit: string;
  against: string;
  sproutd: string;
  other: string;
  caveat?: string;
  noisy: boolean;
};
export type Page = {
  markdown: string;
  losses: Loss[];
  engines: string[];
  metrics: Metric[];
  outPath: string;
};

const dash = "–";
const cellText = (s: string) => s.replace(/\|/g, "/").replace(/\n/g, " ");
const uniq = <T>(xs: T[]) => [...new Set(xs)];
const nlabel = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const get = (row: Row, path: string): number => {
  let cur: any = row;
  for (const p of path.split(".")) {
    if (cur == null) return NaN;
    cur = cur[p];
  }
  return typeof cur === "number" && Number.isFinite(cur) ? cur : NaN;
};
const enginesOf = (rows: Row[]): Engine[] => ENGINES.filter((e) => rows.some((r) => r.engine === e));
const byEngine = (rows: Row[], e: string) => rows.filter((r) => r.engine === e);

/** One number per trial: the median of that trial's rows. Repeats are trials, not rounds inside a trial. */
function trialValues(rows: Row[], path: string): number[] {
  const finite = (rs: Row[]) => rs.map((r) => get(r, path)).filter((n) => Number.isFinite(n));
  if (!rows.length) return [];
  if (rows.some((r) => r.trial === undefined)) return finite(rows);
  const out: number[] = [];
  for (const t of uniq(rows.map((r) => r.trial))) {
    const v = finite(rows.filter((r) => r.trial === t));
    if (v.length) out.push(median(v));
  }
  return out;
}

function measured(rows: Row[], path: string, digits: number, extra = ""): { stat: Stat; text: string } {
  const s = stat(trialValues(rows, path));
  const tail = extra ? `; ${extra}` : "";
  return { stat: s, text: s.n ? `${formatStat(s, digits)}${tail}` : dash };
}

function worse(lowerBetter: boolean, a: number, b: number, digits: number): boolean {
  const ar = round(a, digits);
  const br = round(b, digits);
  if (!Number.isFinite(ar) || !Number.isFinite(br)) return false;
  return lowerBetter ? ar > br : ar < br;
}

export function lossesOf(metrics: Metric[]): Loss[] {
  const out: Loss[] = [];
  for (const m of metrics) {
    const s = m.cells.find((c) => c.engine === "sproutd");
    if (!s || !s.stat.n || !Number.isFinite(s.compared)) continue;
    for (const against of m.comparable) {
      const o = m.cells.find((c) => c.engine === against);
      if (!o || !o.stat.n || !Number.isFinite(o.compared)) continue;
      if (!worse(m.lowerBetter, s.compared, o.compared, m.digits)) continue;
      out.push({
        id: m.id,
        metric: m.name,
        unit: m.unit,
        against,
        sproutd: s.text,
        other: o.text,
        caveat: m.caveat,
        noisy: s.stat.noisy || o.stat.noisy,
      });
    }
  }
  return out;
}

const table = (head: string[], body: string[][]) =>
  [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...body.map((r) => `| ${r.map(cellText).join(" | ")} |`)].join("\n");

function metricTable(metrics: Metric[], engines: string[]): string {
  if (!metrics.length || !engines.length) return "";
  const head = ["metric", ...engines];
  const body = metrics.map((m) => [m.name, ...engines.map((e) => m.cells.find((c) => c.engine === e)?.text ?? dash)]);
  return table(head, body);
}

function addMetric(metrics: Metric[], m: Metric) {
  if (m.cells.some((c) => c.stat.n > 0)) metrics.push(m);
}

function cellsFor(rows: Row[], path: string, digits: number, engines: string[], extra: (e: string, rs: Row[]) => string = () => ""): Cell[] {
  return engines.flatMap((e) => {
    const rs = byEngine(rows, e);
    if (!rs.length) return [];
    const got = measured(rs, path, digits, extra(e, rs));
    return [{ engine: e, stat: got.stat, compared: got.stat.median, text: got.text }];
  });
}

const passedNote = (rows: Row[]) => {
  const trials = rows.length;
  const passed = rows.filter((r) => r.status === "passed").length;
  return trials && passed !== trials ? `${passed}/${trials} passed` : "";
};

// ---------- readers ----------

export function resolveResultsDir(p: string): string {
  const dir = resolve(p);
  if (!existsSync(dir)) throw new Error(`no such directory: ${dir}`);
  const has = (d: string) => existsSync(join(d, "run.json")) || readdirSync(d).some((f) => f.endsWith(".jsonl"));
  if (has(dir)) return dir;
  const nested = join(dir, "results");
  if (existsSync(nested) && has(nested)) return nested;
  return dir;
}

function readOne(dir: string): { run?: Row; rows: Row[] } {
  const run = existsSync(join(dir, "run.json")) ? JSON.parse(readFileSync(join(dir, "run.json"), "utf8")) : undefined;
  const rows: Row[] = [];
  if (!existsSync(dir)) return { run, rows };
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort()) {
    for (const row of readJsonl(join(dir, f))) rows.push({ ...row, _file: f.replace(/\.jsonl$/, "") });
  }
  return { run, rows };
}

// ---------- method, from the manifest and the rows ----------

function list(xs: unknown[]): string {
  return uniq(xs.filter((x) => x !== undefined && x !== null)).join(", ") || "not recorded";
}

function method(runs: { dir: string; run?: Row }[], rows: Row[]): string[] {
  const out: string[] = ["## Method", ""];
  if (!runs.some((r) => r.run)) out.push("No run.json in this directory. Versions, box type and pins were not recorded.", "");
  else out.push("### Hardware and versions", "");
  for (const { dir, run } of runs) {
    if (!run) continue;
    const pins = run.pins ?? {};
    const host = run.host ?? {};
    const tool = run.toolchain ?? {};
    const go = String(tool.go ?? pins.go ?? "not recorded").replace(/^go version\s+/, "");
    const where = runs.length > 1 ? ` from \`${dir}\`` : "";
    const lines = [
      `Run ${run.startedAt ?? "time not recorded"}${where}.`,
      `Box: ${pins.serverType ?? "type not recorded"} in ${pins.location ?? "location not recorded"}, ${host.model ?? "CPU model not recorded"}, ${host.cpus ?? "?"} vCPUs, ${host.memoryGiB ?? "?"} GiB, kernel ${host.kernel ?? "not recorded"}${host.serverId ? `, server id ${host.serverId}` : ""}.`,
      `Profile: ${run.profile ?? "not recorded"}. App set: ${appSetLine(run.appSet)}. Trials: ${run.trials ?? "not recorded in the manifest"}.`,
      `Versions, from this run's manifest: Bun ${tool.bun ?? pins.bun ?? "not recorded"}, workerd ${String(tool.workerd ?? pins.workerd ?? "not recorded").replace(/^workerd\s+/, "")}, compatibility date ${pins.workerdCompatDate ?? "not recorded"}, Go ${go}, image ${pins.image ?? "not recorded"}.`,
      `Commit \`${run.source?.commit ?? "not recorded"}\`${run.source?.dirty ? " (dirty tree: the commit may not be the bytes that ran)" : ""}${run.source?.archiveSha256 ? `; checkout tarball sha256 \`${String(run.source.archiveSha256).slice(0, 16)}…\`` : ""}.`,
    ];
    if (pins.serverCpus || pins.clientCpus) lines.push(`Pinning, from the manifest: server CPUs ${pins.serverCpus ?? "not recorded"}, client CPUs ${pins.clientCpus ?? "not recorded"}.`);
    if (pins.versionsKeep !== undefined) lines.push(`versions-keep in the manifest: ${pins.versionsKeep}. ${LABELS.versionsKeep}`);
    const gen = generationLine(run.generation);
    if (gen) lines.push(gen);
    if (run.note) lines.push(String(run.note));
    out.push(...lines, "");
  }
  out.push(...loadShape(rows), "");
  out.push(LABELS.sameBox, "", LABELS.sameApps, "", LABELS.sameClient, "", LABELS.rule, "", LABELS.openMode, "", LABELS.noRatio, "", LABELS.notMeasured, "");
  const absent = ENGINES.filter((e) => !rows.some((r) => r.engine === e));
  if (absent.length) out.push(...absent.map((e) => `${e}: no rows in this directory.`), "");
  if (rows.some((r) => r.engine === "rivet")) {
    const pins = runs.map((r) => r.run?.pins?.rivet).find(Boolean);
    out.push("### Rivet, where it ran", "");
    out.push(LABELS.rivetUnit, "", LABELS.rivetCold, "", LABELS.rivetNoisy, "", LABELS.rivetBox, "", LABELS.rivetClient, "");
    if (pins) out.push(`Rivet pins, from the manifest: engine ${pins.engine ?? "not recorded"}, rivetkit ${pins.rivetkit ?? "not recorded"}.`, "");
  }
  return out;
}

function appSetLine(appSet: unknown): string {
  if (appSet === "survey") return "survey (the memory survey's real apps; any HTTP response counts as an answer except sproutd's own `app not found` 404, with no body computed by Bun)";
  if (appSet === "synthetic") return "synthetic (handlers from the density corpus)";
  if (appSet) return String(appSet);
  return "not recorded";
}

function generationLine(g: any): string | undefined {
  if (!g || typeof g !== "object") return undefined;
  const abi = g.abi ? String(g.abi).slice(0, 12) : "abi not recorded";
  const digests = ["module-a.so", "libsprout-native.so", "native-host"].filter((k) => g[k]).map((k) => `${k} ${String(g[k]).slice(0, 12)}`);
  const match = g.matchesExpected === undefined ? "" : `, matchesExpected: ${g.matchesExpected}`;
  return `Generation: ${abi}${digests.length ? `; ${digests.join(", ")}` : ""}${match}.`;
}

function loadShape(rows: Row[]): string[] {
  const lines: string[] = ["Load shape and durations, from the rows:"];
  const say = (kind: string, text: string) => {
    if (rows.some((r) => r.kind === kind || r._file === kind)) lines.push(`- ${text}`);
  };
  const load = rows.filter((r) => r.kind === "load" && r.route !== "bare");
  if (load.length) say("load", `hot app: ${list(load.map((r) => r.conns))} keep-alive connections, ${list(load.map((r) => r.secs))} s per round, rounds ${list(load.map((r) => r.round))}, ${nlabel(uniq(load.map((r) => r.trial)).length, "trial")}, routes ${list(load.map((r) => r.route))}.`);
  const cold = rows.filter((r) => r.kind === "cold");
  if (cold.length) say("cold", `cold start: ${list(cold.map((r) => r.samples))} samples per trial, ${nlabel(uniq(cold.map((r) => r.trial)).length, "trial")}.`);
  const cpu = rows.filter((r) => r.kind === "cpu");
  if (cpu.length) say("cpu", `CPU workloads: ${list(cpu.map((r) => r.warmup))} warm-up requests, ${list(cpu.map((r) => r.requests))} measured requests, ${nlabel(uniq(cpu.map((r) => r.trial)).length, "trial")}.`);
  const wake = rows.filter((r) => r.kind === "wake");
  if (wake.length) say("wake", `wake: ${list(wake.map((r) => r.count))} apps, ${nlabel(uniq(wake.map((r) => r.trial)).length, "trial")}.`);
  const noisy = rows.filter((r) => r.kind === "noisy" || r.kind === "noisy-wide");
  if (noisy.length) say("noisy", `noisy neighbour: ${list(noisy.map((r) => r.secs))} s, ${nlabel(uniq(noisy.map((r) => r.trial)).length, "trial")}.`);
  const ramp = rows.filter((r) => r.kind === "ramp");
  if (ramp.length) say("ramp", `ramp: ${list(ramp.map((r) => r.mode))} loop, ${list(ramp.map((r) => r.stepSecs))} s per step, routes ${list(ramp.map((r) => r.route))}.`);
  const soak = rows.filter((r) => r.kind === "soak");
  if (soak.length) say("soak", `soak: ${list(soak.map((r) => r.secs))} s, ${soak.some((r) => r.rate) ? `open loop at ${list(soak.map((r) => r.rate))} req/s` : `closed loop, ${list(soak.map((r) => r.conns))} connections`}, route ${list(soak.map((r) => r.route))}.`);
  const idle = rows.filter((r) => r.kind === "idle");
  if (idle.length) say("idle", `idle: ${list(idle.map((r) => r.secs))} s with no requests, ${list(idle.map((r) => r.count))} apps.`);
  if (lines.length === 1) lines.push("- no stage rows.");
  return lines;
}

function rerun(runs: { run?: Row }[], rows: Row[]): string[] {
  const run = runs.find((r) => r.run)?.run;
  const pins = run?.pins ?? {};
  const flags = [run?.profile ? `--profile ${run.profile}` : "", run?.appSet && run.appSet !== "synthetic" ? `--app-set ${run.appSet}` : "", pins.serverType ? `--type ${pins.serverType}` : "", pins.location ? `--location ${pins.location}` : ""].filter(Boolean).join(" ");
  const has = (e: string) => rows.some((r) => r.engine === e);
  const cmds: string[] = [];
  if (has("sproutd") || has("workerd") || !has("rivet")) cmds.push(`HCLOUD_TOKEN=... bun benchmarks/release/up.ts ${flags}`.trim());
  if (has("rivet")) cmds.push(`HCLOUD_TOKEN=... bun benchmarks/release/up.ts --engine rivet ${flags}`.trim());
  return [
    "## How to rerun",
    "",
    "From a checkout of the commit named above. `bun install --frozen-lockfile` at the repository root and in `benchmarks/release/alchemy`. The token stays on the machine that starts the run; it is not copied to the box. `--plan` prints what would be created and creates nothing.",
    "",
    "```sh",
    ...cmds,
    "```",
    "",
    "On a Linux x86-64 box you already own, with the pinned toolchain and a lingering `systemd --user`:",
    "",
    "```sh",
    "B=/srv/sproutd-bench SRC=$PWD bash benchmarks/release/remote.sh all",
    "```",
    "",
    "The page, after the results are on disk (pass the Rivet directory as a second argument to put it in the same tables):",
    "",
    "```sh",
    "bun benchmarks/release/page.ts <results-dir>",
    "```",
    "",
  ];
}

// ---------- sections ----------

function versionsLabel(v: unknown): string {
  if (v === undefined || v === null) return "not recorded";
  return v === 0 ? "0 (no stored module copies)" : String(v);
}

function appsSection(rows: Row[]): { md: string; metrics: Metric[] } | undefined {
  const ladders = rows.filter((r) => r.kind === "density" && r.engine !== "rivet" && /^ladder-/.test(String(r._file)));
  const rivet = rows.filter((r) => r.kind === "density" && r.engine === "rivet");
  if (!ladders.length && !rivet.length) return undefined;
  const metrics: Metric[] = [];
  const groups = uniq(ladders.map((r) => `${r.memoryMax}|${r.versionsKeep ?? ""}`));
  for (const g of groups) {
    const [cap, vk] = g.split("|");
    const rs = ladders.filter((r) => `${r.memoryMax}|${r.versionsKeep ?? ""}` === g);
    const engines = enginesOf(rs);
    const cells: Cell[] = [];
    for (const e of engines) {
      const er = byEngine(rs, e);
      const kept = keptCount(er);
      const perTrial = stat(perTrialMax(er));
      const next = kept.next ? `; next ${kept.next.count} is ${kept.next.passed}/${kept.next.trials}` : "";
      const text = `${kept.kept} kept (${kept.passed}/${kept.trials})${next}; per-trial max ${formatStat(perTrial, 0)}`;
      cells.push({ engine: e, stat: perTrial, compared: kept.kept, text });
    }
    addMetric(metrics, {
      id: `apps:${cap}:vk${vk || "na"}`,
      name: `apps awake in ${cap || "cap not recorded"}, versions-keep ${versionsLabel(vk === "" ? undefined : Number(vk))}`,
      unit: "apps",
      lowerBetter: false,
      digits: 0,
      cells,
      comparable: ["workerd"],
      caveat: "Kept means every trial at that count passed. The step above, if tried, is in the cell.",
    });
  }
  const engines = enginesOf(ladders);
  const lines = ["## Apps awake per box", "", LABELS.rule, "", LABELS.versionsKeep, ""];
  if (metrics.length) lines.push(metricTable(metrics, engines), "");
  if (rivet.length) {
    const s = stat(trialValues(rivet.filter((r) => r.status === "passed" || r.status === undefined), "count"));
    const pss = measured(rivet.filter((r) => r.status === "passed"), "idle.pssMiB", 1);
    lines.push(`${LABELS.rivetUnit} ${rivet[0].label ?? `${list(rivet.map((r) => r.count))} actor instances`}. Node PSS ${pss.text} MiB. Count across passing trials: ${formatStat(s, 0)}. ${LABELS.rivetBox} This is not a count of compiled apps. It is not in the loss list.`, "");
  }
  return { md: lines.join("\n"), metrics };
}

function keptCount(rows: Row[]): { kept: number; passed: number; trials: number; next?: { count: number; passed: number; trials: number } } {
  const counts = uniq(rows.map((r) => r.count as number)).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  let kept = 0;
  let at = { passed: 0, trials: 0 };
  for (const n of counts) {
    const r = rows.filter((x) => x.count === n);
    const passed = r.filter((x) => x.status === "passed").length;
    if (r.length && passed === r.length) {
      kept = n;
      at = { passed, trials: r.length };
    }
  }
  const nextN = counts.find((n) => n > kept);
  const nextRows = nextN === undefined ? [] : rows.filter((x) => x.count === nextN);
  return {
    kept,
    ...at,
    next: nextRows.length ? { count: nextN!, passed: nextRows.filter((x) => x.status === "passed").length, trials: nextRows.length } : undefined,
  };
}

function perTrialMax(rows: Row[]): number[] {
  const trials = uniq(rows.map((r) => r.trial));
  return trials.map((t) => {
    const passed = rows.filter((r) => r.trial === t && r.status === "passed").map((r) => r.count as number);
    return passed.length ? Math.max(...passed) : 0;
  });
}

function memorySection(rows: Row[]): { md: string; metrics: Metric[] } | undefined {
  const mem = rows.filter((r) => r.kind === "density" && r.engine !== "rivet" && /^mem/.test(String(r._file)));
  if (!mem.length) return undefined;
  const metrics: Metric[] = [];
  const groups = uniq(mem.map((r) => `${r.count}|${r.versionsKeep ?? ""}`)).sort((a, b) => Number(a.split("|")[0]) - Number(b.split("|")[0]));
  for (const g of groups) {
    const [count, vk] = g.split("|");
    const rs = mem.filter((r) => `${r.count}|${r.versionsKeep ?? ""}` === g);
    const engines = enginesOf(rs);
    const label = `${count} apps, versions-keep ${versionsLabel(vk === "" ? undefined : Number(vk))}`;
    const passing = rs.filter((r) => r.status === "passed");
    addMetric(metrics, {
      id: `mem:${count}:vk${vk || "na"}:pss`,
      name: `${label}, idle PSS MiB`,
      unit: "MiB",
      lowerBetter: true,
      digits: 1,
      cells: cellsFor(passing, "idle.pssMiB", 1, engines, (e) => passedNote(byEngine(rs, e))),
      comparable: ["workerd"],
    });
    addMetric(metrics, {
      id: `mem:${count}:vk${vk || "na"}:charge`,
      name: `${label}, scope charged MiB`,
      unit: "MiB",
      lowerBetter: true,
      digits: 1,
      cells: cellsFor(passing, "idle.cgroupCurrentMiB", 1, engines, (e) => passedNote(byEngine(rs, e))),
      // The loss list uses idle PSS. The scope charge is the same pressure, shown so a reader can see what the cap counted.
      comparable: [],
    });
  }
  const md = ["## Memory, apps awake, no pressure", "", "PSS includes mapped program files. The scope charge is what the memory cap counts. Failed trials are counted beside the cell and left out of the median.", "", LABELS.versionsKeep, "", metricTable(metrics, enginesOf(mem)), ""].join("\n");
  return { md, metrics };
}

function coldSection(rows: Row[]): { md: string; metrics: Metric[] } | undefined {
  const cold = rows.filter((r) => r.kind === "cold");
  if (!cold.length) return undefined;
  const engines = enginesOf(cold);
  const metrics: Metric[] = [];
  for (const [path, name, id] of [["p50", "cold start p50 ms", "cold:p50"], ["p95", "cold start p95 ms", "cold:p95"], ["p99", "cold start p99 ms", "cold:p99"]] as const) {
    addMetric(metrics, {
      id,
      name,
      unit: "ms",
      lowerBetter: true,
      digits: 2,
      cells: cellsFor(cold, path, 2, engines),
      comparable: ["workerd"],
      caveat: "Spawn to the first correct answer, one app. sproutd is a process spawn; workerd is an isolate start.",
    });
  }
  const intro = ["## Cold start", "", "Spawn to the first correct answer, one app. sproutd is a process spawn; workerd is an isolate start."];
  if (engines.includes("rivet")) intro.push("", LABELS.rivetCold, "", "The rivet column is that actor start. It is not in the loss list.");
  return { md: [...intro, "", metricTable(metrics, engines), ""].join("\n"), metrics };
}

function wakeSection(rows: Row[]): { md: string; metrics: Metric[] } | undefined {
  const wake = rows.filter((r) => r.kind === "wake" && r.status === "passed");
  if (!wake.length && !rows.some((r) => r.kind === "wake")) return undefined;
  const engines = enginesOf(rows.filter((r) => r.kind === "wake"));
  const metrics: Metric[] = [];
  const specs: [string, string, string][] = [
    ["firstMs.p50", "wake, first request p50 ms", "wake:first-p50"],
    ["firstMs.p95", "wake, first request p95 ms", "wake:first-p95"],
    ["firstMs.p99", "wake, first request p99 ms", "wake:first-p99"],
    ["wakeMs.p50", "wake p50 ms", "wake:p50"],
    ["wakeMs.p95", "wake p95 ms", "wake:p95"],
    ["wakeMs.p99", "wake p99 ms", "wake:p99"],
  ];
  for (const [path, name, id] of specs) {
    addMetric(metrics, { id, name, unit: "ms", lowerBetter: true, digits: 2, cells: cellsFor(wake, path, 2, engines), comparable: ["workerd"], caveat: LABELS.wake });
  }
  return { md: ["## Waking a sleeping app", "", LABELS.wake, "", metricTable(metrics, engines), ""].join("\n"), metrics };
}

function loadSection(rows: Row[], file: string, title: string, caveat?: string): { md: string; metrics: Metric[] } | undefined {
  const all = rows.filter((r) => r.kind === "load" && r._file === file && r.route !== "bare");
  const load = all.filter((r) => r.bad === 0 && r.errors === 0 && r.bodyAfter !== false);
  if (!load.length) return undefined;
  const engines = enginesOf(all);
  const metrics: Metric[] = [];
  for (const route of uniq(load.map((r) => String(r.route)))) {
    const rs = load.filter((r) => r.route === route);
    const conns = list(rs.map((r) => r.conns));
    const secs = list(rs.map((r) => r.secs));
    const cpus = list(rs.map((r) => r.serverCpus));
    const saturated = rs.some((r) => Number(r.clientBusyPct) >= 85);
    const base = `${route}, ${conns} connections, ${secs} s, server CPUs ${cpus}`;
    // hello is the same body on every engine. heavy is the same corpus program on sproutd and workerd; Rivet's heavy
    // route is the workload named on its row (json5000 in the Rivet stack), not that corpus program.
    const comparable = route === "hello" && !saturated ? ["workerd", "rivet"] : ["workerd"];
    const note = saturated ? "client cores at or above 85% busy: this step measured the load generator" : caveat;
    const rivetWork = uniq(byEngine(rs, "rivet").map((r) => r.workload).filter(Boolean));
    const heavyNote = route !== "hello" && rivetWork.length ? `Rivet's ${route} route is workload ${rivetWork.join(", ")}; sproutd runs its corpus program. Not compared.` : undefined;
    for (const [path, metric, unit, digits, lower, id] of [
      ["rps", "req/s", "req/s", 0, false, "rps"],
      ["p50", "p50 ms", "ms", 3, true, "p50"],
      ["p95", "p95 ms", "ms", 3, true, "p95"],
      ["p99", "p99 ms", "ms", 3, true, "p99"],
    ] as const) {
      addMetric(metrics, {
        id: `${file}:${route}:${id}`,
        name: `${base}, ${metric}`,
        unit,
        lowerBetter: lower,
        digits,
        cells: cellsFor(rs, path, digits, engines),
        comparable: saturated ? [] : comparable,
        caveat: [note, heavyNote].filter(Boolean).join(" ") || undefined,
      });
    }
  }
  const intro = [`## ${title}`, ""];
  if (caveat) intro.push(caveat, "");
  const failed = all.filter((r) => !(r.bad === 0 && r.errors === 0 && r.bodyAfter !== false));
  if (failed.length) {
    const by = engines.map((e) => {
      const rs = byEngine(failed, e);
      if (!rs.length) return "";
      const errors = rs.reduce((a, r) => a + Number(r.errors ?? 0), 0);
      const bad = rs.reduce((a, r) => a + Number(r.bad ?? 0), 0);
      const wrong = rs.filter((r) => r.bodyAfter === false).length;
      return `${e} ${rs.length}/${byEngine(all, e).length} rounds failed (${errors} errors, ${bad} bad status, ${wrong} wrong body)`;
    }).filter(Boolean);
    intro.push(`Failed rounds are left out of the table: ${by.join("; ")}.`, "");
  }
  if (engines.includes("rivet")) intro.push(LABELS.rivetClient, "");
  return { md: [...intro, metricTable(metrics, engines), ""].join("\n"), metrics };
}

function bareSection(rows: Row[]): string | undefined {
  const bare = rows.filter((r) => r._file === "load-bare" || (r.kind === "load" && r.route === "bare"));
  if (!bare.length) return undefined;
  const engines = enginesOf(bare);
  const metrics: Metric[] = [];
  addMetric(metrics, { id: "bare:rps", name: "bare req/s", unit: "req/s", lowerBetter: false, digits: 0, cells: cellsFor(bare, "rps", 0, engines), comparable: [] });
  addMetric(metrics, { id: "bare:p99", name: "bare p99 ms", unit: "ms", lowerBetter: true, digits: 3, cells: cellsFor(bare, "p99", 3, engines), comparable: [] });
  return ["## workerd, one-line Worker", "", LABELS.bare, "", metricTable(metrics, engines), ""].join("\n");
}

function noisySection(rows: Row[]): { md: string; metrics: Metric[] } | undefined {
  const narrow = rows.filter((r) => r.kind === "noisy");
  const wide = rows.filter((r) => r.kind === "noisy-wide");
  if (!narrow.length && !wide.length) return undefined;
  const metrics: Metric[] = [];
  const engines = enginesOf([...narrow, ...wide]);
  if (narrow.length) {
    for (const [path, name, id] of [["busy.p50", "hello p50 ms beside 4 fib(30) clients", "noisy:p50"], ["busy.p99", "hello p99 ms beside 4 fib(30) clients", "noisy:p99"]] as const) {
      addMetric(metrics, { id, name, unit: "ms", lowerBetter: true, digits: 3, cells: cellsFor(narrow, path, 3, enginesOf(narrow)), comparable: ["workerd"] });
    }
  }
  for (const neighbour of uniq(wide.map((r) => String(r.neighbour)))) {
    const rs = wide.filter((r) => r.neighbour === neighbour && r.status === "passed");
    const all = wide.filter((r) => r.neighbour === neighbour);
    for (const [path, name, id, digits] of [["busy.p50", "p50 ms", "p50", 3], ["busy.p99", "p99 ms", "p99", 2]] as const) {
      addMetric(metrics, {
        id: `noisy-wide:${neighbour}:${id}`,
        name: `hello ${name} beside ${neighbour}`,
        unit: "ms",
        lowerBetter: true,
        digits,
        cells: cellsFor(rs, path, digits, enginesOf(all), (e) => passedNote(byEngine(all, e))),
        comparable: ["workerd"],
      });
    }
  }
  const intro = ["## Noisy neighbour", "", "hello timed on the same core as CPU-heavy work, or beside one app at its memory limit."];
  if (engines.includes("rivet")) intro.push("", LABELS.rivetNoisy, "", "A Rivet noisy row is that shared event loop. It is not in the loss list.");
  return { md: [...intro, "", metricTable(metrics, engines), ""].join("\n"), metrics };
}

function cpuSection(rows: Row[]): { md: string; metrics: Metric[] } | undefined {
  const cpu = rows.filter((r) => r.kind === "cpu");
  const mem = rows.filter((r) => r.kind === "cpu-memory");
  if (!cpu.length && !mem.length) return undefined;
  const metrics: Metric[] = [];
  const engines = enginesOf(cpu);
  for (const c of uniq(cpu.map((r) => String(r.case)))) {
    const rs = cpu.filter((r) => r.case === c);
    addMetric(metrics, {
      id: `cpu:${c}:p50`,
      name: `CPU ${c} p50 ms`,
      unit: "ms",
      lowerBetter: true,
      digits: 2,
      cells: cellsFor(rs, "p50", 2, enginesOf(rs)),
      comparable: ["workerd"],
      caveat: "One request at a time after the warm-up. Every answer is checked.",
    });
  }
  if (mem.length) {
    addMetric(metrics, {
      id: "cpu:memory:pss",
      name: "PSS MiB after the CPU workloads",
      unit: "MiB",
      lowerBetter: true,
      digits: 1,
      cells: cellsFor(mem, "pssMiB", 1, enginesOf(mem)),
      comparable: ["workerd"],
    });
  }
  const lines = ["## CPU-heavy code", "", "One request at a time. p50 is the median request after the warm-up. Every answer was checked before the row was written."];
  if (engines.includes("rivet")) lines.push("", LABELS.rivetClient, "", "The rivet column uses the RivetKit client. It is not in the loss list.");
  const both = cpu.filter((r) => r.engine === "sproutd" || r.engine === "workerd");
  const cases = uniq(both.filter((r) => r.engine === "sproutd").map((r) => r.case)).filter((c) => both.some((r) => r.engine === "workerd" && r.case === c));
  if (cases.length) {
    const ratios = cases
      .map((c) => median(byEngine(both, "sproutd").filter((r) => r.case === c).map((r) => r.p50)) / median(byEngine(both, "workerd").filter((r) => r.case === c).map((r) => r.p50)))
      .filter((r) => Number.isFinite(r) && r > 0);
    const geomean = ratios.length ? round(Math.exp(ratios.reduce((a, r) => a + Math.log(r), 0) / ratios.length), 2) : NaN;
    if (Number.isFinite(geomean)) lines.push("", `Geometric mean of the per-case median ratios (sproutd / workerd) over ${nlabel(ratios.length, "workload")}: ${geomean}. The ratio is computed from medians and is not a measurement.`);
  }
  lines.push("", metricTable(metrics, enginesOf([...cpu, ...mem])), "");
  return { md: lines.join("\n"), metrics };
}

function idleSection(rows: Row[]): { md: string; metrics: Metric[] } | undefined {
  const idle = rows.filter((r) => r.kind === "idle");
  if (!idle.length) return undefined;
  const metrics: Metric[] = [];
  // Rows from `idle --hot N` (a `hot` object) carry the hot apps' load, so they are their own metric, never mixed into the idle one.
  const keyOf = (r: Row) => `${r.count}|${r.reapMs ?? ""}|${r.hot?.n ?? 0}`;
  const groups = uniq(idle.map(keyOf));
  for (const g of groups) {
    const rs = idle.filter((r) => keyOf(r) === g);
    const [count, reap, hot] = g.split("|");
    const engines = enginesOf(rs);
    addMetric(metrics, {
      id: `idle:${count}:${reap || "off"}${hot !== "0" ? `:hot${hot}` : ""}`,
      name: `${hot !== "0" ? "CPU under load" : "idle CPU"} ms/min, ${count} apps${hot !== "0" ? ` (${hot} hot)` : ""}, reaping ${reap ? `after ${reap} ms` : "off"}`,
      unit: "ms/min",
      lowerBetter: true,
      digits: 1,
      cells: cellsFor(rs, "cpuMsPerMin", 1, engines),
      comparable: engines.includes("workerd") && engines.includes("sproutd") ? ["workerd"] : [],
    });
  }
  return { md: ["## Idle cost", "", "Apps used once, then a window with no requests. CPU is the scope's cpu.stat over that window, scaled to a minute.", "", metricTable(metrics, enginesOf(idle)), ""].join("\n"), metrics };
}

function rampSection(rows: Row[]): { md: string; metrics: Metric[] } | undefined {
  const steps = rows.filter((r) => r.kind === "ramp");
  if (!steps.length) return undefined;
  const metrics: Metric[] = [];
  const chunks: string[] = [];
  for (const route of uniq(steps.map((r) => String(r.route)))) {
    for (const mode of ["closed", "open"]) {
      const g = steps.filter((r) => r.route === route && r.mode === mode);
      if (!g.length) continue;
      const engines = enginesOf(g);
      const groupMetrics: Metric[] = [];
      const keyOf = (r: Row) => (mode === "closed" ? `c${r.conns}` : r.probe ? "probe" : `f${r.frac ?? `rate${r.rate}`}`);
      for (const key of uniq(g.map(keyOf))) {
        const rs = g.filter((r) => keyOf(r) === key);
        const saturated = rs.some((r) => r.clientSaturated);
        const label = mode === "closed" ? `${rs[0].conns} connections` : rs[0].probe ? `probe (${rs[0].conns} connections, closed)` : rs[0].frac !== undefined ? `${round(Number(rs[0].frac) * 100, 0)}% of that engine's probe` : `rate ${rs[0].rate}`;
        // Each engine's cell carries only its own rows' saturation and stop reasons; the caveat names the engine.
        const noteOf = (ers: Row[]) => {
          const stop = uniq(ers.map((r) => r.stop).filter(Boolean));
          return [ers.some((r) => r.clientSaturated) ? "client near saturation" : "", stop.length ? `stopped: ${stop.join("; ")}` : ""].filter(Boolean).join("; ");
        };
        const cellNote = (_e: string, ers: Row[]) => noteOf(ers);
        const note = engines.map((e) => [e, noteOf(byEngine(rs, e))]).filter(([, n]) => n).map(([e, n]) => `${e}: ${n}`).join("; ");
        // Open-loop rates are fractions of each engine's own probe, so req/s is not the same work. p99 at the same fraction is.
        const compareRps = mode === "closed" && !saturated && !rs[0].probe;
        const compareP99 = !saturated && !(mode === "open" && rs[0].probe);
        const comparable = compareRps || compareP99 ? ["workerd", "rivet"] : [];
        if (compareRps) {
          addMetric(groupMetrics, { id: `ramp:${route}:${mode}:${key}:rps`, name: `ramp ${mode} ${route}, ${label}, req/s`, unit: "req/s", lowerBetter: false, digits: 0, cells: cellsFor(rs, "rps", 0, engines, cellNote), comparable, caveat: note || undefined });
        } else {
          addMetric(groupMetrics, { id: `ramp:${route}:${mode}:${key}:rps`, name: `ramp ${mode} ${route}, ${label}, req/s`, unit: "req/s", lowerBetter: false, digits: 0, cells: cellsFor(rs, "rps", 0, engines, cellNote), comparable: [], caveat: mode === "open" ? "Open-loop req/s is a fraction of that engine's own probe, so the offered load differs between engines." : note || undefined });
        }
        addMetric(groupMetrics, {
          id: `ramp:${route}:${mode}:${key}:p99`,
          name: `ramp ${mode} ${route}, ${label}, p99 ms`,
          unit: "ms",
          lowerBetter: true,
          digits: 3,
          cells: cellsFor(rs, "p99", 3, engines, cellNote),
          comparable: compareP99 ? comparable : [],
          caveat: note || undefined,
        });
      }
      metrics.push(...groupMetrics);
      const secs = list(g.map((r) => r.stepSecs));
      chunks.push(`### Ramp, ${mode} loop, route ${route}, ${secs} s per step`, "", mode === "open" ? "Arrivals follow a fixed schedule. Latency counts from the scheduled time. Each engine's rates are fractions of its own closed-loop probe, so req/s is not compared across engines." : "Each connection waits for its answer. Latency is the client's time per request.", "", metricTable(groupMetrics, engines), "");
    }
  }
  if (enginesOf(steps).includes("rivet")) chunks.unshift(LABELS.rivetClient, "");
  return { md: ["## Ramp", "", ...chunks].join("\n"), metrics };
}

function soakSection(rows: Row[]): { md: string; metrics: Metric[] } | undefined {
  const fin = rows.filter((r) => r.kind === "soak");
  if (!fin.length) return undefined;
  const short = fin.some((r) => r.shortRun);
  const engines = enginesOf(fin);
  const metrics: Metric[] = [];
  const f0 = fin[0]!;
  const specs: [string, string, string, number, boolean][] = [
    ["metrics.pssMiB.perHour", "soak PSS MiB/h", "soak:pss-h", 2, true],
    ["latency.lastP99", "soak last window p99 ms", "soak:last-p99", 3, true],
    ["latency.worstP99", "soak worst window p99 ms", "soak:worst-p99", 3, true],
  ];
  for (const [path, name, id, digits, lower] of specs) {
    addMetric(metrics, { id, name, unit: name.endsWith("ms") ? "ms" : "MiB/h", lowerBetter: lower, digits, cells: cellsFor(fin, path, digits, engines), comparable: short ? [] : ["workerd"] });
  }
  const dur = f0.secs >= 3600 ? `${round(f0.secs / 3600, 2)} h` : `${f0.secs} s`;
  const lines = [`## Soak, ${dur}, route ${f0.route ?? "not recorded"}`, "", short ? "This run is shorter than 30 minutes. It is a harness check and gives no result. Its slopes are not in the loss list." : "Slope is a least-squares line after the warm-up, per hour.", "", metricTable(metrics, engines), ""];
  return { md: lines.join("\n"), metrics };
}

function sizesSection(rows: Row[]): string | undefined {
  const sz = rows.find((r) => r.kind === "sizes");
  if (!sz) return undefined;
  const mb = (b: number) => (Number.isFinite(b) ? `${round(b / 1e6, 2)} MB` : dash);
  const kib = (b: number) => (Number.isFinite(b) ? `${round(b / 1024, 1)} KiB` : dash);
  const body: string[][] = [];
  if (sz.sproutd) {
    if (Number.isFinite(sz.sproutd.nativeHost)) body.push(["sproutd native-host", mb(sz.sproutd.nativeHost)]);
    if (Number.isFinite(sz.sproutd.moduleA) || Number.isFinite(sz.sproutd.libsproutNative)) body.push(["sproutd runtime (module-a.so + libsprout-native.so)", mb((sz.sproutd.moduleA ?? 0) + (sz.sproutd.libsproutNative ?? 0))]);
    if (Number.isFinite(sz.sproutd.helloModule)) body.push(["sproutd app module, hello", kib(sz.sproutd.helloModule)]);
  }
  if (sz.workerd) body.push(["workerd binary", mb(sz.workerd.binary)]);
  if (!body.length) return undefined;
  return ["## Artifact sizes", "", "These are different artifacts, so the table is not a comparison and is not in the loss list. Each size is one measurement with no repeats.", "", table(["what", "size"], body), ""].join("\n");
}

function unusedDensity(rows: Row[]): string[] {
  const unused = rows.filter((r) => r.kind === "density" && r.engine !== "rivet" && !/^ladder-/.test(String(r._file)) && !/^mem/.test(String(r._file)));
  if (!unused.length) return [];
  return [`Density rows in ${uniq(unused.map((r) => r._file)).join(", ")} are not in the apps or memory tables. Those tables read ladder-*.jsonl and mem*.jsonl.`, ""];
}

function unknownKinds(rows: Row[]): string[] {
  const known = new Set(["density", "cold", "wake", "load", "noisy", "noisy-wide", "cpu", "cpu-memory", "idle", "sizes", "ramp", "ramp-end", "soak", "soak-sample", "soak-window"]);
  const kinds = uniq(rows.map((r) => r.kind).filter((k) => k && !known.has(k)));
  return kinds.length ? [`Rows with kind ${kinds.join(", ")} are in the directory and are not in a table.`, ""] : [];
}

const LOSS_RANK = (id: string) => (id.startsWith("cpu:") ? 0 : id.startsWith("idle:") ? 1 : id.startsWith("wake:") ? 2 : id.startsWith("apps:") ? 3 : 4);

function lossSection(losses: Loss[]): string[] {
  const lines = ["## Where sproutd loses", ""];
  lines.push("A row is here when sproutd's median is worse than another engine on a measurement this harness defines the same way: higher latency, higher PSS, lower throughput, or fewer apps kept. Compared at the precision the cell prints. A noisy mark is the spread rule below; the median is still the number.", "");
  if (!losses.length) {
    lines.push("None. No compared metric in this directory has a worse sproutd median.", "");
    return lines;
  }
  const ordered = [...losses].sort((a, b) => LOSS_RANK(a.id) - LOSS_RANK(b.id) || a.metric.localeCompare(b.metric));
  lines.push(table(
    ["metric", "sproutd", "against", "note"],
    ordered.map((l) => [l.metric, l.sproutd, `${l.against} ${l.other}`, l.caveat ?? ""]),
  ), "");
  return lines;
}

function fixtureBanner(runs: { run?: Row }[]): string[] {
  if (!runs.some((r) => r.run?.fixture === true)) return [];
  return ["**Fixture.** These numbers are synthetic and were not measured on a box. They exist to test the page generator.", ""];
}

export function buildPage(dirs: string[]): Page {
  const resolved = dirs.map(resolveResultsDir);
  const loaded = resolved.map((dir) => ({ dir, ...readOne(dir) }));
  const rows = loaded.flatMap((d) => d.rows);
  const engines = enginesOf(rows);
  const parts: { md: string; metrics: Metric[] }[] = [];
  const push = (s: { md: string; metrics: Metric[] } | undefined) => {
    if (s) parts.push(s);
  };
  push(appsSection(rows));
  push(memorySection(rows));
  push(coldSection(rows));
  push(wakeSection(rows));
  const loadRows = rows.filter((r) => r.kind === "load" && r._file === "load");
  push(loadSection(rows, "load", `One hot app, ${list(loadRows.map((r) => r.conns))} keep-alive connections, server CPUs ${list(loadRows.map((r) => r.serverCpus))}`));
  const load2 = rows.filter((r) => r.kind === "load" && r._file === "load2");
  push(loadSection(rows, "load2", `One hot app, ${list(load2.map((r) => r.conns))} keep-alive connections, server CPUs ${list(load2.map((r) => r.serverCpus))}`));
  const bare = bareSection(rows);
  push(noisySection(rows));
  push(cpuSection(rows));
  push(idleSection(rows));
  push(rampSection(rows));
  push(soakSection(rows));
  const metrics = parts.flatMap((p) => p.metrics);
  const losses = lossesOf(metrics);
  const sizes = sizesSection(rows);
  const md = [
    "# Benchmarks",
    "",
    ...fixtureBanner(loaded),
    "One run on one host on one day. workerd moves most weekdays, so a rerun on a newer workerd is a new snapshot and does not correct this one. Each cell is the median of the repeats, with the lowest and highest, the repeat count, and a noisy mark when the spread is wide.",
    "",
    ...method(loaded, rows),
    ...lossSection(losses),
    ...parts.map((p) => p.md),
    bare ?? "",
    sizes ?? "",
    ...unknownKinds(rows),
    ...unusedDensity(rows),
    "## How the numbers are summarised",
    "",
    noisyRuleText(),
    "",
    "n is the number of trials. Where a trial wrote several rounds, the trial's number is the median of those rounds, and n counts trials. A failed trial is not in the median; its count is beside the cell when the row has a status.",
    "",
    ...rerun(loaded, rows),
  ].filter((s) => s !== undefined).join("\n").replace(/\n{3,}/g, "\n\n");
  return { markdown: md.endsWith("\n") ? md : md + "\n", losses, engines, metrics, outPath: join(resolved[0] ?? ".", "BENCHMARKS.md") };
}

export function writePage(dirs: string[]): string {
  const page = buildPage(dirs);
  writeFileSync(page.outPath, page.markdown);
  return page.outPath;
}

if (import.meta.main) {
  const args = process.argv.slice(2).filter((a) => a !== "--");
  if (!args.length) {
    console.error("usage: bun benchmarks/release/page.ts <results-dir> [more-results-dirs...]");
    process.exit(2);
  }
  try {
    const path = writePage(args);
    console.log(path);
  } catch (e) {
    console.error(String(e));
    process.exit(2);
  }
}
