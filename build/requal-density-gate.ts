#!/usr/bin/env bun
// Same-VM density gate trial for the sharded requalification driver (PORFFOR-UPGRADE.md, "The density gate").
//
//   bun build/requal-density-gate.ts run PAYLOAD OUT.json [--count 1000] [--memory-max 1536M] [--trial 0]
//
// PAYLOAD is a prepared density payload: programs.json ({programs:[{index,id,family,expected}]}), native/{native-host,
// module-a.so,libsprout-native.so,app-N.so} and workers/worker-N.js. This runs one trial of the current gate harness
// semantics (benchmarks/release-2026-12/bench.ts density): the host is started in open mode (`sandbox open`,
// `cgroup off`, `boot lazy`, `reap-ms 3600000`) inside one systemd --user scope with MemoryMax=<memory-max> and
// MemorySwapMax=0, every payload file is read once first so page cache is charged outside the scope, then the
// trial waits for the scope's memory.max to equal the requested cap, wakes every app and checks its /proof and
// /runtime-app answers, samples idle memory, does two serial requests per app, sends 5,000 requests to random apps
// 32 at a time, and requires: server alive, all 5,000 answers correct, and scope memory.events oom_kill = 0.
// The row is written to OUT.json (JSON object with status passed|incorrect|oom-killed|server-killed|error) and
// printed as its last stdout line. Exit 0 only when status is passed.
//
// Unlike `test/bench-distinct.ts --runtimes sproutd-cgroup` (per-app cgroups, page cache not actually read), this is
// the open-mode, cgroup-off, warmed-page-cache trial the current release gate measures (see branch
// bench/release-2026-12 crosscheck: sproutd-cgroup at 1,000 apps is incorrect with OOM kills on the production
// generation, while bench.ts density at 1,000 apps passes with oom_kill 0).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const cmd = argv[0] ?? "";
const opt = (name: string, fallback = ""): string => {
  const i = argv.indexOf(`--${name}`);
  return i < 0 ? fallback : (argv[i + 1] ?? fallback);
};
if (cmd !== "run") {
  console.error("usage: bun build/requal-density-gate.ts run PAYLOAD OUT.json [--count 1000] [--memory-max 1536M] [--trial 0]");
  process.exit(2);
}
const payloadArg = argv[1] && !argv[1]!.startsWith("--") ? argv[1]! : "";
const outArg = argv[2] && !argv[2]!.startsWith("--") ? argv[2]! : "";
if (!payloadArg || !outArg) {
  console.error("usage: bun build/requal-density-gate.ts run PAYLOAD OUT.json [--count 1000] [--memory-max 1536M] [--trial 0]");
  process.exit(2);
}
const payload = resolve(payloadArg);
const out = resolve(outArg);
const count = Number(opt("count", "1000"));
const memoryMax = opt("memory-max", "1536M");
const trial = Number(opt("trial", "0"));
const serverCpu = opt("server-cpu", "1");
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const read = (p: string): string => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
type Program = { index: number; id: number | string; family: string; expected: string };
const programs = (JSON.parse(readFileSync(join(payload, "programs.json"), "utf8")) as { programs: Program[] }).programs.filter((p) => !String(p.family).startsWith("bench-"));
if (count > programs.length) {
  console.error(`only ${programs.length} programs, need ${count}`);
  process.exit(2);
}

function warmPageCache(paths: string[]): { files: number; bytes: number } {
  let bytes = 0;
  let files = 0;
  const walk = (p: string): void => {
    try {
      for (const e of readdirSync(p)) walk(join(p, e));
    } catch {
      if (existsSync(p)) { bytes += readFileSync(p).length; files += 1; }
    }
  };
  for (const p of paths) walk(p);
  return { files, bytes };
}
function cgroupOf(pid: number, unit: string): string {
  for (let i = 0; i < 500; i++) {
    const line = read(`/proc/${pid}/cgroup`).trim().split("::").pop() ?? "";
    if (line.includes(unit)) {
      let p = join("/sys/fs/cgroup", line);
      while (!p.endsWith(".scope")) p = join(p, "..");
      return p;
    }
    Bun.sleepSync(20);
  }
  throw new Error(`scope ${unit} never appeared`);
}
function checkCap(cg: string, cap: string): void {
  const m = /^(\d+)([KMG])$/.exec(cap);
  const want = m ? Number(m[1]) * { K: 1024, M: 1 << 20, G: 1 << 30 }[m[2] as "K" | "M" | "G"] : NaN;
  const got = Number(read(join(cg, "memory.max")).trim());
  if (got !== want) throw new Error(`memory.max is ${read(join(cg, "memory.max")).trim()}, wanted ${cap}`);
  if (read(join(cg, "memory.swap.max")).trim() !== "0") throw new Error("memory.swap.max is not 0");
}
function pidsOf(root: string): number[] {
  const found: number[] = [];
  const walk = (d: string): void => {
    for (const p of read(join(d, "cgroup.procs")).split("\n").filter(Boolean)) found.push(Number(p));
    try {
      for (const e of readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) walk(join(d, e.name));
    } catch { /* gone */ }
  };
  walk(root);
  return [...new Set(found)];
}
function sample(cg: string): Record<string, any> {
  let pssKiB = 0;
  let procs = 0;
  for (const pid of pidsOf(cg)) {
    const t = read(`/proc/${pid}/smaps_rollup`);
    if (!t) continue;
    const m = /^Pss:\s+(\d+)/m.exec(t);
    if (m) pssKiB += Number(m[1]);
    procs += 1;
  }
  const memoryEvents = Object.fromEntries(read(join(cg, "memory.events")).split("\n").filter(Boolean).map((l) => l.split(" ") as [string, string]));
  const peak = read(join(cg, "memory.peak")).trim();
  return {
    processes: procs,
    pssMiB: Math.round((pssKiB / 1024) * 10) / 10,
    cgroupCurrentMiB: Math.round((Number(read(join(cg, "memory.current")).trim() || 0) / 1048576) * 10) / 10,
    ...(peak ? { cgroupPeakMiB: Math.round((Number(peak) / 1048576) * 10) / 10 } : {}),
    memoryEvents,
  };
}
async function get(url: string, timeoutMs: number, host?: string): Promise<{ status: number; body: string; ms: number }> {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  const t0 = performance.now();
  try {
    const r = await fetch(url, { signal: c.signal, headers: host ? { host } : undefined });
    const body = await r.text();
    return { status: r.status, body, ms: performance.now() - t0 };
  } catch (e) {
    return { status: 0, body: String(e).slice(0, 200), ms: performance.now() - t0 };
  } finally {
    clearTimeout(t);
  }
}
const pct = (v: number[], q: number): number => {
  const s = [...v].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]! : NaN;
};
const round = (n: number, d = 2) => (Number.isFinite(n) ? +n.toFixed(d) : n);
const apps = programs.slice(0, count).map((q) => [String(q.index), q] as [string, Program]);

const row: Record<string, any> = {
  kind: "density",
  engine: "sproutd-open",
  count,
  memoryMax,
  trial,
  at: new Date().toISOString(),
};
let unit = "";
let child: ChildProcess | undefined;
let scopeCgroup = "";
let scratch = "";
let stderrText = "";
const stop = (): void => {
  if (unit) spawnSync("systemctl", ["--user", "stop", `${unit}.scope`], { stdio: "ignore" });
  if (scratch) rmSync(scratch, { recursive: true, force: true });
};
try {
  // Read every payload file once in this (outside-scope) process so file pages are charged outside the trial scope.
  row.pageCacheWarmed = warmPageCache([join(payload, "native"), join(payload, "workers"), ...(existsSync(join(payload, "bin")) ? [join(payload, "bin")] : [])]);
  scratch = join(process.env.TMPDIR ?? "/tmp", `sb-requal-density-${process.pid}-${trial}-${Date.now()}`);
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(join(scratch, "state"), { recursive: true });
  unit = `sb-requal-${process.pid}-${Date.now()}-density`;
  for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(payload, "native", name), join(scratch, name));
  const lines = [`runtime ${scratch}`, `state ${join(scratch, "state")}`, "port 0", "sandbox open", "cgroup off", "boot lazy", "reap-ms 3600000"];
  for (const [name, q] of apps) lines.push(`app ${name} ${join(payload, "native", `app-${q.index}.so`)}`, `host ${name} ${name}.localhost`);
  writeFileSync(join(scratch, "sproutd.conf"), lines.join("\n") + "\n");
  child = spawn(
    "systemd-run",
    ["--user", "--scope", "--quiet", `--unit=${unit}`, "-p", `MemoryMax=${memoryMax}`, "-p", "MemorySwapMax=0", "-p", "TasksMax=16384", "-p", "CPUQuota=100%", "taskset", "-c", serverCpu, join(payload, "native", "native-host"), "serve", join(scratch, "sproutd.conf")],
    { cwd: join(scratch, "state"), stdio: ["ignore", "pipe", "pipe"], detached: true },
  );
  child.stderr!.on("data", (d) => { stderrText = (stderrText + String(d)).slice(-200_000); });
  scopeCgroup = cgroupOf(child.pid!, unit);
  checkCap(scopeCgroup, memoryMax);
  let buf = "";
  const firstLine = new Promise<string>((done) => {
    const timer = setTimeout(() => done(""), 120_000);
    child!.stdout!.on("data", (d) => {
      buf += String(d);
      const i = buf.indexOf("\n");
      if (i >= 0) { clearTimeout(timer); done(buf.slice(0, i)); }
    });
    child!.once("close", () => { clearTimeout(timer); done(buf); });
  });
  const line = await firstLine;
  let port = 0;
  try { port = JSON.parse(line).port as number; } catch { throw new Error(`sproutd did not start: ${line.slice(0, 200)} ${stderrText.slice(-400)}`); }
  if (!port) throw new Error(`sproutd printed no port: ${line.slice(0, 200)}`);
  const ask = (app: string, path: string, timeoutMs = 10_000) => get(`http://127.0.0.1:${port}${path}`, timeoutMs, `${app}.localhost`);
  const t0 = performance.now();
  // Wait for the host to answer, then wake every app and prove each is the right, distinct program.
  for (;;) {
    const r = await ask(apps[0]![0], "/runtime-app", 5000);
    if (r.status === 200) break;
    if (performance.now() - t0 > 300_000 || child.exitCode !== null) throw new Error(`sproutd not ready: ${r.status} ${r.body.slice(0, 100)} ${stderrText.slice(-400)}`);
    await sleep(20);
  }
  for (const [name, q] of apps) {
    const a = await ask(name, "/proof?x=11");
    const b = await ask(name, "/runtime-app");
    if (a.status !== 200 || a.body !== q.expected || b.body !== `proof-${q.id}`) throw new Error(`app ${name} wrong: ${a.status} ${a.body.slice(0, 80)} ${b.body.slice(0, 40)}`);
  }
  row.readyMs = round(performance.now() - t0, 0);
  const idle: Record<string, any>[] = [];
  for (let i = 0; i < 3; i++) { await sleep(1000); idle.push(sample(scopeCgroup)); }
  row.idle = idle[2];
  const bad: unknown[] = [];
  const one = async (i: number, phase: string): Promise<{ ok: boolean; ms: number }> => {
    const [name, q] = apps[i]!;
    const r = await ask(name, "/proof?x=11");
    const ok = r.status === 200 && r.body === q.expected;
    if (!ok && bad.length < 200) bad.push({ app: i, id: q.id, phase, status: r.status, body: r.body.slice(0, 160), ms: round(r.ms, 1) });
    return { ok, ms: r.ms };
  };
  const serial: number[] = [];
  for (let i = 0; i < count; i++) for (let k = 0; k < 2; k++) serial.push((await one(i, "serial")).ms);
  row.serialMs = { p50: round(pct(serial, 0.5), 3), p99: round(pct(serial, 0.99), 3) };
  let seed = trial * 1000 + count;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed / 2147483648);
  const plan = Array.from({ length: 5000 }, () => Math.floor(rand() * count));
  const lat: number[] = [];
  let next = 0;
  let correct = 0;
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
  const elapsed = (performance.now() - tl) / 1000;
  row.load = { requests: plan.length, correct, reqPerSec: round(plan.length / elapsed, 0), p50ms: round(pct(lat, 0.5), 2), p99ms: round(pct(lat, 0.99), 2) };
  row.afterTraffic = sample(scopeCgroup);
  await sleep(3000);
  row.afterIdle = sample(scopeCgroup);
  row.wrongCount = bad.length;
  row.wrong = bad.slice(0, 20);
  const oom = Number(row.afterIdle.memoryEvents.oom_kill ?? 0);
  const died = child.exitCode !== null || child.signalCode !== null;
  row.status = died ? "server-killed" : correct !== plan.length ? "incorrect" : oom ? "oom-killed" : "passed";
} catch (e) {
  row.status = "error";
  row.error = String(e).slice(0, 800);
  if (scopeCgroup) { try { row.atError = sample(scopeCgroup); } catch { /* gone */ } }
} finally {
  row.stderrTail = stderrText.slice(-400);
  stop();
}
mkdirSync(resolve(out, ".."), { recursive: true });
writeFileSync(out, JSON.stringify(row, null, 2));
console.log(JSON.stringify(row));
process.exit(row.status === "passed" ? 0 : 1);
