// Idle cost and wake tail of the host (study 113): NATIVE_HOST_DIR [APP.so] [--part idle|tail|all|do] (all: idle and tail). Linux, no root.
//   bun test/idle-wake-smoke.ts out/ci/generation/native-host                  stand-in runtime (proof/serve-module.so), as CI runs it
//   bun test/idle-wake-smoke.ts out/ci/generation/native-host APP.so           the generation's real runtime with a compiled app (by hand)
//   bun test/idle-wake-smoke.ts out/ci/generation/native-host EVICT.so --part do   test/fixtures/soak-org-app at 2026-11-21 (requalify's
//                                                                              soak-org-evict-app.so), by hand
//
// idle  IDLE_APPS apps (default 50) each asked once, then left alone. After a settle (the worker's fast window is 3 s), each worker's
//       scheduling count (/proc/PID/schedstat) is read over IDLE_S seconds. An idle worker used to wake twice a second (the 500 ms quiet tick,
//       uWS's 1 s Date timer lined up with it, and uSockets' 4 s sweep); it now wakes about 0.2 times a second (only the quiet tick, at 5 s:
//       the Date timer and the sweep are disarmed in a worker, which has no uWS socket). Fails when the median worker wakes more than once
//       a second. It also reads every timerfd the workers hold (/proc/PID/fdinfo) and fails when one repeats every 4 s (the sweep); the
//       frontend, which does serve sockets, must still hold one (that proves the probe reads the right thing). Then each app is asked
//       again: an idle worker still answers at once (its slow tick is not in the request path).
// tail  WAKE_APPS apps (default 600), reap-ms REAP_MS (default 300), the daemon pinned to one CPU and the client off it. Every app is asked
//       once, paced PACE_MS apart (default 2.5, the release benchmark's rate), so apps go idle while the pass still runs and every 100 ms tick
//       finds a batch to reap; once all are asleep, the same paced pass again, timed. Before the fix a tick stopped its whole batch at once and
//       the wake right after it waited behind all of those exits: one slow wake per tick. Fails when the wake p99 is over TAIL_P99_MS (default 3 ms with the stand-in, 5 with a real app;
//       on an 8-vCPU EPYC sandbox main gave 4.8-6.2 ms with the stand-in and 7.5-9.8 with a compiled hello app, this change 0.9-1.4 and 1.6-3.2)
//       or when any worker is still awake 2 s after the pass (reaping must keep up: spreading the reaps must not leave a backlog).
// do    One app that hosts Durable Objects (the soak-org fixture at the eviction date), do-idle-ms DO_IDLE_MS (default 30000), no reaps. Object
//       x1 is used, x2 DO_GAP_S (default 4) seconds later; then nothing. While both are loaded and idle the worker must wake at most once a second
//       (the quiet tick slows as in any other worker: the eviction sweep has an alarm of its own for its deadline; before, a worker that hosted
//       objects kept the 500 ms tick, two wakeups a second). Each eviction, seen through `objects ID` (the frontend's copy of the worker's
//       last note, so polling it never wakes the worker), must come no sooner than DO_IDLE_MS after the object's request began, and at most
//       DO_LATE_MS (default 400) after DO_IDLE_MS from its answer (an object's idle time starts when its event ends, and the first object's
//       construction takes most of a second). The alarm fires within a ms of the deadline; the eviction itself (closing the object's SQLite
//       handle, the release, the quiet collection) takes 110-300 ms on an 8-vCPU EPYC sandbox before the note leaves the worker, so this
//       measures 110-310 ms where the 500 ms tick gave 280-490 ms, and a build without the alarm (the 5 s tick) 2.6-3.4 s. Then,
//       with no object left, the worker still wakes at most once a second (the alarm is disarmed). Last, the stuck case: a second daemon at
//       do-idle-ms 300 holds one object busy for HOLD_MS (default 14000, the fixture's /hold); its deadline passes while it is busy, so every
//       sweep re-parks 50 ms on. The worker must wake at most STUCK_WAKES_PER_S (default 3) times a second, as the 500 ms tick did (about 2),
//       not twenty.
// Exit status 1 when any check fails; the last line is a JSON summary with the measurements.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { cpus } from "node:os";
import { join, resolve } from "node:path";
import { adminSocket } from "./admin-socket.ts";

const args = process.argv.slice(2);
const partAt = args.indexOf("--part");
const part = partAt >= 0 ? args.splice(partAt, 2)[1] : "all";
if (!args[0] || process.platform !== "linux" || !["idle", "tail", "do", "all"].includes(part ?? "") || (part === "do" && !args[1])) {
  console.error("usage: bun test/idle-wake-smoke.ts NATIVE_HOST_DIR [APP.so] [--part idle|tail|do|all]  (Linux; --part do needs the evict app)");
  process.exit(2);
}
const dir = resolve(args[0]), app = args[1] ? resolve(args[1]) : "";
const runtimeFiles = app ? ["module-a.so", "libsprout-native.so"] : [];
for (const f of [join(dir, "native-host"), ...(app ? [app, ...runtimeFiles.map((n) => join(dir, n))] : [join(dir, "proof/serve-module.so")])])
  if (!existsSync(f)) { console.error(`missing ${f}`); process.exit(2); }
const num = (name: string, fallback: number) => (process.env[name] ? Number(process.env[name]) : fallback);
const IDLE_APPS = num("IDLE_APPS", 50), IDLE_S = num("IDLE_S", 20), SETTLE_S = num("SETTLE_S", 6);
const WAKE_APPS = num("WAKE_APPS", 600), REAP_MS = num("REAP_MS", 300), PACE_MS = num("PACE_MS", 2.5), TAIL_P99_MS = num("TAIL_P99_MS", app ? 5 : 3);
const DO_IDLE_MS = num("DO_IDLE_MS", 30_000), DO_GAP_S = num("DO_GAP_S", 4), DO_LATE_MS = num("DO_LATE_MS", 400);
const HOLD_MS = num("HOLD_MS", 14_000), STUCK_WAKES_PER_S = num("STUCK_WAKES_PER_S", 3);
const MAX_WAKES_PER_S = 1;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  const text = typeof detail === "string" ? detail : JSON.stringify(detail);
  checks.push({ check: name, ok: !!ok, detail: text.slice(0, 400) });
  console.log(ok ? "PASS" : "FAIL", name, text.slice(0, 300));
};
const results: Record<string, unknown> = { app: app || "stand-in" };
const pct = (v: number[], q: number) => { const s = [...v].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? NaN; };
const r3 = (x: number) => Math.round(x * 1000) / 1000;

// One daemon in a scratch directory of its own, started with the PIDs recorded: stop() kills the frontend; the fork server and the workers
// follow it (their parent-death signals), and no other process is touched.
type Daemon = { port: number; proc: ChildProcess; scratch: string; admin: (...l: string[]) => Promise<string>; stop: () => Promise<void> };
async function start(name: string, count: number, reapMs: number, pin: number | null, extra: string[] = []): Promise<Daemon> {
  const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-idle-wake-${name}-${process.pid}`);
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(join(scratch, "apps"), { recursive: true });
  const runtime = join(scratch, "runtime");
  mkdirSync(runtime);
  if (app) for (const n of runtimeFiles) symlinkSync(join(dir, n), join(runtime, n));
  else symlinkSync(join(dir, "proof/serve-module.so"), join(runtime, "module-a.so"));
  // Open mode and no cgroup (no root), workers started on first request (as study 113 measured it).
  const lines = [`runtime ${runtime}`, "state state", "port 0", "admin admin.sock", "sandbox open", "cgroup off", "boot lazy", `reap-ms ${reapMs}`];
  for (let i = 0; i < count; i++) {
    // The stand-in's "module" is a text file it answers with; a real app is the same .so for every slot (each slot is its own app and worker).
    const module = app || join(scratch, "apps", `a${i}.txt`);
    if (!app) writeFileSync(module, `a${i}\n`);
    lines.push(`app a${i} ${module}`, `host a${i} a${i}.localhost`);
  }
  lines.push(...extra);
  writeFileSync(join(scratch, "sproutd.conf"), lines.join("\n") + "\n");
  const command = [join(dir, "native-host"), "serve", join(scratch, "sproutd.conf")];
  const proc = spawn(pin === null ? command[0]! : "taskset", pin === null ? command.slice(1) : ["-c", String(pin), ...command],
    { cwd: scratch, stdio: ["ignore", "pipe", openSync(join(scratch, "stderr.log"), "w")] });
  const port = await new Promise<number>((done) => {
    let out = "";
    const timer = setTimeout(() => done(0), 120_000);
    proc.stdout!.on("data", (d: Buffer) => { out += d; const line = out.split("\n")[0]; if (out.includes("\n")) { clearTimeout(timer); try { done(JSON.parse(line!).port ?? 0); } catch { done(0); } } });
    proc.on("exit", () => { clearTimeout(timer); done(0); });
  });
  const admin = (...l: string[]) => adminSocket(join(scratch, "admin.sock"), ...l);
  const stop = async () => {
    if (proc.exitCode === null) { proc.kill("SIGTERM"); await Promise.race([new Promise((r) => proc.once("exit", r)), sleep(5000)]); }
    if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    if (!process.env.KEEP) rmSync(scratch, { recursive: true, force: true });
  };
  if (!port) { console.error(readFileSync(join(scratch, "stderr.log"), "utf8").slice(-2000)); await stop(); throw new Error(`${name}: the daemon did not start`); }
  return { port, proc, scratch, admin, stop };
}
const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
const ask = (port: number, i: number, path = "/") => new Promise<{ status: number; ms: number; body: string }>((done) => {
  const t0 = performance.now();
  const req = http.request({ host: "127.0.0.1", port, path, headers: { host: `a${i}.localhost` }, agent, timeout: 30_000 }, (res) => {
    let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => done({ status: res.statusCode ?? 0, ms: performance.now() - t0, body: b }));
  });
  req.on("error", (e) => done({ status: 0, ms: performance.now() - t0, body: e.message }));
  req.on("timeout", () => { req.destroy(); done({ status: 0, ms: performance.now() - t0, body: "timeout" }); });
  req.end();
});
// Worker PIDs from the admin socket (`app ID pid:N ...`); an app whose worker is stopped says asleep.
const workerPids = async (d: Daemon) => (await d.admin("list")).split("\n").map((l) => /^app \S+ pid:(\d+)/.exec(l)?.[1]).filter(Boolean).map(Number);
const sched = (pid: number) => { try { const [run, , slices] = readFileSync(`/proc/${pid}/schedstat`, "utf8").trim().split(" ").map(Number); return { run: run!, slices: slices! }; } catch { return null; } };
// The repeat interval, in ms, of every timerfd a process holds (/proc/PID/fdinfo says "it_interval: (SECONDS, NANOSECONDS)" for a timerfd;
// a disarmed one says (0, 0)). null when the process's fd directory cannot be read.
const timerIntervalsMs = (pid: number): number[] | null => {
  let fds: string[];
  try { fds = readdirSync(`/proc/${pid}/fd`); } catch { return null; }
  const out: number[] = [];
  for (const fd of fds) {
    try {
      const m = /^it_interval:\s*\((\d+),\s*(\d+)\)/m.exec(readFileSync(`/proc/${pid}/fdinfo/${fd}`, "utf8"));
      if (m) out.push(Number(m[1]) * 1000 + Number(m[2]) / 1e6);
    } catch { /* the fd closed while reading, or it is not readable: not counted */ }
  }
  return out;
};
const SWEEP_MS = 4000;  // uSockets' LIBUS_TIMEOUT_GRANULARITY (4 s) is the sweep timer's repeat interval
const children = (pid: number) => { try { return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean).map(Number); } catch { return []; } };

async function idlePart() {
  const d = await start("idle", IDLE_APPS, 3_600_000, null);  // an hour: no reaps while it measures
  try {
    const first = await Promise.all(Array.from({ length: IDLE_APPS }, (_, i) => ask(d.port, i)));
    check(`all ${IDLE_APPS} apps answer`, first.every((r) => r.status === 200), first.filter((r) => r.status !== 200).slice(0, 3));
    await sleep(SETTLE_S * 1000);
    const pids = await workerPids(d);
    const front = d.proc.pid!, fork = children(front)[0] ?? 0;
    // The sweep: the frontend serves uWS sockets and keeps uSockets' 4 s timer (the probe's control); a worker has none and must not.
    const frontTimers = timerIntervalsMs(front), workerTimers = pids.map((p) => ({ pid: p, ms: timerIntervalsMs(p) }));
    const unreadable = workerTimers.filter((w) => w.ms === null).length;
    const withSweep = workerTimers.filter((w) => w.ms?.includes(SWEEP_MS)).map((w) => w.pid);
    results.timers = { frontendIntervalsMs: frontTimers, workersWithSweep: withSweep.length, workersUnreadable: unreadable, firstWorkerIntervalsMs: workerTimers[0]?.ms ?? null };
    check("the frontend holds the 4 s sweep timer (the probe reads timerfds)", !!frontTimers?.includes(SWEEP_MS), frontTimers ?? "fd directory unreadable");
    check("no worker holds the 4 s sweep timer", unreadable === 0 && withSweep.length === 0, { withSweep: withSweep.slice(0, 5), unreadable });
    const before = new Map([front, fork, ...pids].map((p) => [p, sched(p)]));
    const t0 = performance.now();
    await sleep(IDLE_S * 1000);
    const seconds = (performance.now() - t0) / 1000, perMin = 60 / seconds;
    const delta = (p: number) => { const a = before.get(p), b = sched(p); return a && b ? { run: b.run - a.run, slices: b.slices - a.slices } : null; };
    const workers = pids.map(delta).filter((x): x is { run: number; slices: number } => x !== null);
    const rates = workers.map((w) => w.slices / seconds);
    const measured = {
      workers: workers.length, seconds: r3(seconds),
      perWorkerWakesPerS: { median: r3(pct(rates, 0.5)), max: r3(Math.max(...rates)) },
      workersCpuMsPerMin: r3((workers.reduce((a, w) => a + w.run, 0) / 1e6) * perMin),
      frontendCpuMsPerMin: r3(((delta(front)?.run ?? 0) / 1e6) * perMin),
      forkServerCpuMsPerMin: r3(((delta(fork)?.run ?? 0) / 1e6) * perMin),
    };
    results.idle = measured;
    check(`every app still has its worker after ${SETTLE_S + IDLE_S} s (reap-ms off)`, workers.length === IDLE_APPS, measured.workers);
    check(`an idle worker wakes at most ${MAX_WAKES_PER_S} time a second (median)`, pct(rates, 0.5) <= MAX_WAKES_PER_S, measured.perWorkerWakesPerS);
    const again = [];
    for (let i = 0; i < IDLE_APPS; i++) again.push(await ask(d.port, i));
    const ms = again.map((r) => r.ms);
    results.idleAgain = { p50: r3(pct(ms, 0.5)), max: r3(Math.max(...ms)) };
    check("each idle worker answers its next request at once (max under 100 ms)", again.every((r) => r.status === 200) && Math.max(...ms) < 100, results.idleAgain);
    check("and the same worker answered (no restart)", (await workerPids(d)).sort().join() === pids.sort().join());
  } finally { await d.stop(); }
}

async function tailPart() {
  const n = cpus().length;
  const pin = n >= 2 ? n - 1 : null;
  // The client stays off the daemon's CPU, so what the tail measures is the daemon's own queueing.
  if (pin !== null) spawnSync("taskset", ["-a", "-pc", `0-${n - 2}`, String(process.pid)], { stdio: "ignore" });
  const d = await start("tail", WAKE_APPS, REAP_MS, pin);
  try {
    let nextAt = 0;
    const paced = async (i: number) => {
      while (performance.now() < nextAt) { if (nextAt - performance.now() > 2) await sleep(1); }
      nextAt = performance.now() + PACE_MS;
      return ask(d.port, i);
    };
    const pass = async () => { const out = []; for (let i = 0; i < WAKE_APPS; i++) out.push(await paced(i)); return out; };
    const first = await pass();
    check(`first pass: all ${WAKE_APPS} apps answer`, first.every((r) => r.status === 200), first.filter((r) => r.status !== 200).slice(0, 3));
    let awake = -1;
    for (let i = 0; i < 60; i++) { await sleep(500); if ((awake = (await workerPids(d)).length) === 0) break; }
    check("every worker is reaped after the first pass", awake === 0, awake);
    const wake = await pass();
    const passEnd = performance.now();
    const ms = wake.map((r) => r.ms);
    const awakeAfter = (await workerPids(d)).length;
    await sleep(Math.max(0, 2000 - (performance.now() - passEnd)));
    const awake2s = (await workerPids(d)).length;
    const slow = ms.filter((x) => x > 3).length;
    results.tail = { apps: WAKE_APPS, reapMs: REAP_MS, paceMs: PACE_MS, pinnedCpu: pin, p50: r3(pct(ms, 0.5)), p90: r3(pct(ms, 0.9)), p99: r3(pct(ms, 0.99)), max: r3(Math.max(...ms)), over3ms: slow, awakeRightAfter: awakeAfter, awake2sAfter: awake2s };
    check(`second pass: all ${WAKE_APPS} apps answer`, wake.every((r) => r.status === 200), wake.filter((r) => r.status !== 200).slice(0, 3));
    check(`wake p99 during the mass reap is at most ${TAIL_P99_MS} ms`, pct(ms, 0.99) <= TAIL_P99_MS, results.tail);
    check("reaping keeps up: no worker awake 2 s after the pass", awake2s === 0, { awakeAfter, awake2s });
  } finally { await d.stop(); }
}

// Wakeups a second of one process over the next SECONDS (its scheduling count, /proc/PID/schedstat).
const wakesOver = async (pid: number, seconds: number) => {
  const a = sched(pid), t0 = performance.now();
  await sleep(seconds * 1000);
  const b = sched(pid), took = (performance.now() - t0) / 1000;
  return a && b ? r3((b.slices - a.slices) / took) : NaN;
};
// One admin line answered by one line, read up to its newline (adminSocket waits 200 ms of quiet after any answer: too slow to time with).
const adminLine = (d: Daemon, line: string) => new Promise<string>((done) => {
  const sock = net.connect(join(d.scratch, "admin.sock"));
  let data = "";
  const finish = () => { sock.destroy(); done(data.trim()); };
  sock.on("data", (c) => { data += c; if (data.includes("\n")) finish(); });
  sock.on("close", finish).on("error", finish).on("connect", () => sock.write(line + "\n"));
});
async function doPart() {
  const d = await start("do", 1, 3_600_000, null, [`limits a0 do-idle-ms ${DO_IDLE_MS}`]);
  try {
    const evicted = async () => Number(/evicted_idle=(\d+)/.exec(await adminLine(d, "objects a0"))?.[1] ?? -1);
    const tag = `${process.pid}-${Date.now()}`;
    const s1 = performance.now(), r1 = await ask(d.port, 0, `/ingest/x1-${tag}`), t1 = performance.now();
    await sleep(DO_GAP_S * 1000);
    const s2 = performance.now(), r2 = await ask(d.port, 0, `/ingest/x2-${tag}`), t2 = performance.now();
    check("two objects answer", r1.status === 200 && r2.status === 200, [r1, r2].map((r) => `${r.status} ${r.body.slice(0, 80)}`));
    const [pid] = await workerPids(d);
    // From 4 s after the last request (the fast window is 3 s) to 1 s before the first deadline: both objects loaded, nothing to do.
    const windowS = (t1 + DO_IDLE_MS - 1000 - (t2 + 4000)) / 1000;
    if (!pid || windowS < 5) throw new Error(`no worker, or DO_IDLE_MS too short for a window (${r3(windowS)} s)`);
    await sleep(4000);
    const loaded = await wakesOver(pid, windowS);
    const before = await evicted();
    // Poll the frontend's copy of the counters every 5 ms until each eviction shows.
    const seen: number[] = [];
    const end = t2 + DO_IDLE_MS + 5000 + DO_LATE_MS;
    while (seen.length < 2 && performance.now() < end) {
      const n = await evicted();
      while (seen.length < n && seen.length < 2) seen.push(performance.now());
      await sleep(5);
    }
    // Late: after DO_IDLE_MS from the answer (the object's idle clock starts at most then). Early: before DO_IDLE_MS from the request's start.
    const late = [r3((seen[0] ?? NaN) - t1 - DO_IDLE_MS), r3((seen[1] ?? NaN) - t2 - DO_IDLE_MS)];
    const sinceStart = [r3((seen[0] ?? NaN) - s1 - DO_IDLE_MS), r3((seen[1] ?? NaN) - s2 - DO_IDLE_MS)];
    const empty = await wakesOver(pid, 10);
    results.do = { doIdleMs: DO_IDLE_MS, loadedWindowS: r3(windowS), wakesPerSLoaded: loaded, evictedBeforeDeadline: before, evictionLateMs: late, afterRequestStartMs: sinceStart, answerMs: [r3(t1 - s1), r3(t2 - s2)], wakesPerSEmpty: empty };
    check(`a worker with idle objects loaded wakes at most ${MAX_WAKES_PER_S} time a second`, loaded <= MAX_WAKES_PER_S, results.do);
    check("no object is evicted before its deadline", before <= 0 && sinceStart.every((x) => x >= 0), { before, sinceStart });
    check(`each object is evicted on time (at most ${DO_LATE_MS} ms after its deadline)`, late.every((x) => x <= DO_LATE_MS), late);
    check(`with no object left the worker wakes at most ${MAX_WAKES_PER_S} time a second`, empty <= MAX_WAKES_PER_S, empty);
    check("and the same worker is still there (reap-ms off)", (await workerPids(d)).join() === String(pid));
  } finally { await d.stop(); }
  const h = await start("do-held", 1, 3_600_000, null, ["limits a0 do-idle-ms 300"]);
  try {
    const held = ask(h.port, 0, `/hold/h1-${process.pid}-${Date.now()}?ms=${HOLD_MS}`);
    await sleep(3000);
    const [pid] = await workerPids(h);
    const stuck = pid ? await wakesOver(pid, Math.max(2, HOLD_MS / 1000 - 6)) : NaN;
    const answer = await held;
    results.doStuck = { holdMs: HOLD_MS, wakesPerS: stuck, answer: answer.status };
    check(`an object held past its deadline: the worker wakes at most ${STUCK_WAKES_PER_S} times a second`, stuck <= STUCK_WAKES_PER_S && answer.status === 200, results.doStuck);
  } finally { await h.stop(); }
}

try {
  if (part === "idle" || part === "all") await idlePart();
  if (part === "tail" || part === "all") await tailPart();
  if (part === "do") await doPart();
} catch (error) { check("the smoke ran", false, String(error)); }
agent.destroy();
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ results, checks, passed, total: checks.length }));
process.exit(passed === checks.length && checks.length > 0 ? 0 : 1);
