// Design 048, stage 1b: copies of a busy app, against the daemon itself with a stand-in runtime (test/fixtures/copies-module.c, no Porffor, no root).
//   bun test/app-copies-smoke.ts NATIVE_HOST_DIR [--json FILE]   (Linux; the generation's native-host/, with proof/copies-module.so from
//   build/host-smoke-build.ts or build-native-host.ts). About a minute. Plain mode: no uids and no cgroup, so the nested cgroup layout is not
//   exercised here (that half needs root and is run outside this repository's CI).
//
// What it pins (src/app-copies.h):
//   flag         the copies flag is PER DEPLOYED VERSION: `deploy ID /MODULE copies=1` says yes, a redeploy never inherits it, `limits ID copies 0` is the off switch,
//                `limits ID copies 1` and a config `limits ... copies` are refused; the flag survives a restart (and only for the version it was deployed with)
//   rollback     the copies words live in CONFIG.d/*.copies, which a generation from before design 048 never reads: the main file and *.conf drop-ins refuse them
//   late DO      a version flagged by mistake whose runtime reports a Durable Object late ends its copies and starts no more
//   primary down the primary crashes while every copy is retiring and the queue is not empty: the queue is answered, not stranded
//   off          with `app-copies-max` 1 (the default) a CPU-bound load never starts a copy, and `stats` has no `copies` key
//   scale up     CPU-bound requests (/spin) on an app that may have copies start extra copies (more than one pid answers), with no failed request;
//                waiting on I/O (/sleep) does not, and neither do apps with no flag, with capture or that report a Durable Object
//   scale down   idle copies retire; a redeploy retires them and only the new version answers afterwards
//   host budget  two busy apps never hold more than `host-copies-max` extra copies, and a copy the host's budget refused is counted (its own cap has room)
//   crash        a request that kills its worker (a stack overflow: a C recursion here, a JS one in test/copies-stack-overflow-smoke.ts) fails
//                only itself: a GET is run once more on another copy and, as it kills that one too, answers 500 (never a reset connection); the
//                queue is not refused; a POST is not run again; the app is served afterwards
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const fixture = join(dir, "proof/copies-module.so");
if (process.platform !== "linux" || !existsSync(join(dir, "native-host")) || !existsSync(fixture)) {
  console.error("usage: bun test/app-copies-smoke.ts NATIVE_HOST_DIR [--json FILE]  (Linux; native-host and proof/copies-module.so)");
  process.exit(2);
}
const flag = (name: string) => { const i = process.argv.indexOf("--" + name); return i < 0 ? "" : process.argv[i + 1] ?? ""; };
const t0 = performance.now();
const now = () => performance.now();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const secs = (ms: number) => Math.round(ms / 100) / 10;
const cores = os.availableParallelism();
const guard = setTimeout(() => { console.error("FAIL wall-time guard: the run took more than 240 s"); cleanup(); process.exit(1); }, 240_000);

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-copies-${process.pid}`);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(join(scratch, "rt"), { recursive: true });
symlinkSync(fixture, join(scratch, "rt/module-a.so"));
const checks: { check: string; ok: boolean; detail?: string }[] = [];
const results: Record<string, unknown> = {};
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok, detail: detail.slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"} [${secs(now() - t0)}s] ${name}${!ok && detail ? ` (${detail})` : ""}`);
};

// A module per app and version: different bytes, so each deploy is a version of its own. The secrets file sets the stand-in's variables.
function variant(id: string, name: string, vars: Record<string, string> = {}) {
  const module = join(scratch, `${id}-${name}.so`), secrets = join(scratch, `${id}-${name}.env`);
  writeFileSync(module, `${id} ${name}`);
  writeFileSync(secrets, Object.entries({ COPIES_VER: name, ...vars }).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
  return { module, secrets };
}
const APPS = ["hot", "hot2", "calm", "noflag", "capt", "dox", "dolate", "dolate0"];
const v1 = Object.fromEntries(APPS.map((id) => [id, variant(id, "v1", id === "dox" ? { COPIES_DO: "1" } : id.startsWith("dolate") ? { COPIES_DO_AFTER: "40" } : {})]));
// The deploy's flag: these may have copies (noflag has none: an absent flag means no, capt has capture, dox reports a Durable Object at start, dolate after 40 requests).
const FLAGGED = ["hot", "hot2", "calm", "capt", "dox", "dolate"];

// SB_CAP_MEM (and SB_CAP_CPU): run the daemon in a capped systemd scope, as the other smokes of the requalification do on a production host (memory-burst, scrypt-memory): copies
// spin several workers at 100 %. `SB_CAP_MEM=768M SB_CAP_CPU=100% bun ...` (CPU optional); unset, the daemon runs as before. Held to one core, the two checks that need
// parallel CPU (more requests a second than one worker; two busy apps filling the host's budget) cannot hold: with SB_CAP_CPU they are skipped, loudly.
const capped = !!process.env.SB_CAP_CPU;
const parallel = (name: string, ok: boolean, detail = "") => { if (capped) console.log(`SKIP ${name} (SB_CAP_CPU holds the daemon to one core)`); else check(name, ok, detail); };
let scopes = 0;  // a scope's name is free again only once its unit is gone, so each start takes a new one
const capArgs = (tag: string) => process.env.SB_CAP_MEM ? ["systemd-run", "--user", "--scope", "--quiet", `--unit=sb-copies-${process.pid}-${tag}-${++scopes}`, "-p", "Delegate=yes", "-p", `MemoryMax=${process.env.SB_CAP_MEM}`, "-p", "MemorySwapMax=0", ...(process.env.SB_CAP_CPU ? ["-p", `CPUQuota=${process.env.SB_CAP_CPU}`] : [])] : [];
type Daemon = { port: number; proc: ReturnType<typeof Bun.spawn>; admin: (cmd: string) => Promise<string>; stop: () => Promise<void>; log: () => string };
// The copies words go in CONFIG.d/NAME.copies (a file a generation from before design 048 never opens); KNOBS are those lines. FLAGGED apps are deployed over their
// config version with copies=1 once the daemon is up (the deploy carries the flag; a config app cannot say yes).
const knobsFile = (tag: string) => join(scratch, `${tag}.conf.d`, "copies.copies");
// (mode 0644: a drop-in writable by its group is not read, and a bench box's umask may be 002)
function setKnobs(tag: string, knobs: string[]) { mkdirSync(join(scratch, `${tag}.conf.d`), { recursive: true }); writeFileSync(knobsFile(tag), knobs.map((l) => l + "\n").join(""), { mode: 0o644 }); }
const baseLines = (tag: string, adminSock: string) => [
  `runtime ${scratch}/rt`, `state ${scratch}/state-${tag}`, "port 0", `admin ${adminSock}`, "reap-ms 600000", "boot lazy",
  ...APPS.flatMap((id) => [`app ${id} ${v1[id].module}`, `secrets ${id} ${v1[id].secrets}`, `host ${id} ${id}.localhost`]),
  "capture capt scope:d1", "",
];
async function startDaemon(tag: string, knobs: string[], flagged: string[] = FLAGGED, extra: string[] = []): Promise<Daemon> {
  const conf = join(scratch, `${tag}.conf`), logFile = join(scratch, `${tag}.log`), adminSock = join(scratch, `${tag}.sock`);
  writeFileSync(conf, [...baseLines(tag, adminSock), ...extra].join("\n"));
  setKnobs(tag, knobs);
  const proc = Bun.spawn([...capArgs(tag), join(dir, "native-host"), "serve", conf], { cwd: scratch, stdout: "pipe", stderr: Bun.file(logFile) });
  let port = 0;
  const reader = proc.stdout.getReader();
  let text = "", pending: ReturnType<typeof reader.read> | null = null;
  for (const end = now() + 15000; now() < end && !port;) {
    pending ??= reader.read();  // one read stays pending across the poll ticks: a second one on the same reader would take the chunk meant for the first
    const got = await Promise.race([pending, sleep(200).then(() => ({ value: undefined as Uint8Array | undefined, done: false, tick: true }))]);
    if (!("tick" in got)) pending = null;
    const { value, done } = got;
    if (value) text += new TextDecoder().decode(value);
    const m = /"port":(\d+)/.exec(text);
    if (m) port = Number(m[1]);
    if (done) break;
  }
  if (!port) throw new Error(`${tag}: the daemon did not start: ${existsSync(logFile) ? readFileSync(logFile, "utf8").slice(-600) : ""}`);
  const admin = (cmd: string) => new Promise<string>((resolve) => {
    let buf = "", done = false;
    const finish = () => { if (done) return; done = true; s.destroy(); resolve(buf.trim()); };
    const s = net.createConnection(adminSock, () => { s.write(cmd + "\n"); s.end(); });
    s.on("data", (d) => (buf += d)); s.on("end", finish); s.on("error", (e) => { buf += "socket error: " + e.message; finish(); });
  });
  const stop = async () => { proc.kill("SIGTERM"); await Promise.race([proc.exited, sleep(5000)]); try { proc.kill("SIGKILL"); } catch {} };
  for (const id of flagged) {
    const reply = await admin(`deploy ${id} ${v1[id].module} ${v1[id].secrets} copies=1`);
    if (!reply.startsWith("ok ")) throw new Error(`${tag}: deploy ${id} copies=1: ${reply}`);
  }
  return { port, proc, admin, stop, log: () => (existsSync(logFile) ? readFileSync(logFile, "utf8") : "") };
}

// ---------------------------------------------------------------- requests and loads
type Rec = { status: number; pid: string; version: string; ms: number; err: string; body: string; at: number };
const agent = new http.Agent({ keepAlive: true, maxSockets: 512 });
function request(d: Daemon, id: string, path: string, method = "GET", body = "", timeout = 20000): Promise<Rec> {
  return new Promise((resolve) => {
    const start = now();
    const rec: Rec = { status: 0, pid: "", version: "", ms: 0, err: "", body: "", at: start };
    let settled = false;
    const done = () => { if (settled) return; settled = true; rec.ms = now() - start; resolve(rec); };
    const req = http.request({ host: "127.0.0.1", port: d.port, path, method, headers: { Host: `${id}.localhost:${d.port}`, ...(body ? { "content-length": String(body.length) } : {}) }, agent, timeout }, (res) => {
      rec.status = res.statusCode ?? 0; rec.pid = (res.headers["x-pid"] as string) || ""; rec.version = (res.headers["x-version"] as string) || "";
      res.on("data", (c) => { if (rec.body.length < 200) rec.body += c; });
      res.on("end", done); res.on("error", (e: any) => { rec.err = e.code || e.message; done(); });
      res.on("close", () => { if (!res.complete && !rec.err) rec.err = "closed mid-body"; done(); });
    });
    req.on("timeout", () => { rec.err = "timeout"; req.destroy(); done(); });
    req.on("error", (e: any) => { rec.err = e.code || e.message; done(); });
    req.end(body || undefined);
  });
}
// A closed loop: CONCURRENCY clients, each sending one request after another until stopped.
class Load {
  recs: Rec[] = [];
  private stopped = false;
  private loops: Promise<void>[] = [];
  constructor(private d: Daemon, private id: string, private path: string, private concurrency: number) {}
  start() {
    for (let i = 0; i < this.concurrency; i++) this.loops.push((async () => { while (!this.stopped) this.recs.push(await request(this.d, this.id, this.path)); })());
    return this;
  }
  async stop() { this.stopped = true; await Promise.all(this.loops); return this; }
  get ok() { return this.recs.filter((r) => r.status === 200 && !r.err); }  // a reset or a cut body is a failure whatever the status line said
  get failed() { return this.recs.filter((r) => !(r.status === 200 && !r.err)); }
  get pids() { return new Set(this.ok.map((r) => r.pid)); }
}
const kv = (reply: string) => Object.fromEntries(reply.split(" ").filter((w) => w.includes("=")).map((w) => [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)]));
const copies = async (d: Daemon, id: string) => kv(await d.admin(`copies ${id}`));
async function until(cond: () => boolean | Promise<boolean>, ms: number, step = 50) {
  for (const end = now() + ms; now() < end;) { if (await cond()) return true; await sleep(step); }
  return cond();
}
async function untilCopies(d: Daemon, id: string, min: number, ms: number) { return until(async () => Number((await copies(d, id)).running) >= min, ms, 100); }
let current: Daemon | null = null;
function cleanup() { try { current?.proc.kill("SIGKILL"); } catch {} }

try {
  // ============================================================ off: the knob at 1
  {
    const d = (current = await startDaemon("off", []));
    const c = await d.admin("copies hot");
    check("off: the default knob is 1", kv(c).max === "1", c);
    const load = await new Load(d, "hot", "/spin?ms=60", 8).start();
    await sleep(3000);
    await load.stop();
    const after = await copies(d, "hot");
    check("off: a CPU-bound load starts no copy", after.spawned === "0" && after.running === "0", JSON.stringify(after));
    check("off: every request is answered by the one worker", load.ok.length > 20 && load.pids.size === 1 && load.failed.length === 0, `${load.ok.length} ok, ${load.pids.size} pids, ${load.failed.length} failed`);
    const stats = await d.admin("stats hot");
    check("off: stats carries no copies key (what an older host printed)", stats.startsWith("ok ") && !stats.includes('"copies"'), stats.slice(0, 200));
    const lim = await d.admin("limits hot");
    check("off: limits reports the deploy's flag", lim.includes("copies=1"), lim);
    const off = load.ok.length;
    results.offRequests = off;
    await d.stop();
  }

  // ============================================================ on
  const d = (current = await startDaemon("on", ["app-copies-max 4", "host-copies-max 3", "app-copies-life-ms 800", "app-copies-idle-ms 800"]));
  const first = await copies(d, "hot");
  check("on: knob 4 and a host budget of 3", first.max === "4" && first["host-max"] === "3" && first.eligible === "1", JSON.stringify(first));
  check("on: an app without the deploy's flag is not eligible", (await copies(d, "noflag")).eligible === "0");
  console.log(`INFO thread-clock mode ${first["thread-clock"]} (1: the per-thread clock; one uid here)`);
  check("on: stats carries the copies counters", (await d.admin("stats hot")).includes('"copies":{"on":true,"max":4'));

  // ---- scale up on CPU
  {
    const load = new Load(d, "hot", "/spin?ms=60", 8).start();
    const grew = await untilCopies(d, "hot", 2, 8000);
    await sleep(2500);
    await load.stop();
    const c = await copies(d, "hot");
    check("scale up: a CPU-bound load starts extra copies", grew && Number(c.spawned) >= 2 && Number(c.peak) >= 2, JSON.stringify(c));
    check("scale up: more than one worker answers, and no request fails", load.pids.size >= 3 && load.failed.length === 0, `${load.pids.size} pids, ${load.failed.length} failed: ${load.failed.slice(0, 3).map((r) => r.status + r.err + r.body).join("|")}`);
    check("scale up: never past the knob (the primary and three more)", Number(c.peak) <= 3 && load.pids.size <= 4, `peak ${c.peak}, ${load.pids.size} pids`);
    results.onRequests = load.ok.length;
    if (cores >= 4) parallel("scale up: more requests a second than one worker (4 cores)", load.ok.length > 1.5 * Number(results.offRequests) * 4 / 5.5, `${load.ok.length} vs ${results.offRequests} in 3 s`);
    // ---- scale down
    const gone = await until(async () => (await copies(d, "hot")).running === "0", 8000, 100);
    const c2 = await copies(d, "hot");
    check("scale down: idle copies retire", gone && c2.retired === c2.spawned && c2["host-live"] === "0", JSON.stringify(c2));
  }

  // ---- waiting on I/O is not CPU
  {
    const load = new Load(d, "calm", "/sleep?ms=300", 8).start();
    await sleep(3000);
    await load.stop();
    const c = await copies(d, "calm");
    check("I/O-bound load starts no copy", c.spawned === "0" && load.failed.length === 0 && load.ok.length > 20, `${JSON.stringify(c)} ${load.ok.length} ok ${load.failed.length} failed`);
  }

  // ---- who never gets copies
  {
    const loads = ["noflag", "capt", "dox"].map((id) => new Load(d, id, "/spin?ms=60", 8).start());
    await sleep(3500);
    await Promise.all(loads.map((l) => l.stop()));
    for (const id of ["noflag", "capt", "dox"]) {
      const c = await copies(d, id);
      check(`ineligible: ${id} never gets a copy`, c.spawned === "0" && c.running === "0", JSON.stringify(c));
    }
    check("ineligible: and its requests are all served", loads.every((l) => l.failed.length === 0 && l.ok.length > 10), loads.map((l) => `${l.ok.length}/${l.failed.length}`).join(" "));
    const dox = await copies(d, "dox");
    check("ineligible: dox is flagged eligible, but its runtime reported Durable Objects", dox.eligible === "1" && dox.spawned === "0", JSON.stringify(dox));
  }

  // ---- the host's budget
  {
    // The host at 2 extra copies, each app still allowed 3 (app-copies-max 4): the app that fills the budget keeps wanting one more, and that wish is
    // refused for the *host* (the app's own cap is checked first, so it must have room left) and counted. Two busy apps still run, and the peak says
    // the budget is shared. Waiting for the app to fill the budget itself, rather than for two apps to heat up together, is what makes this
    // deterministic: an app starved below the 80 % of a core the trigger needs (five CPU-bound workers on four cores, a busy CI box) never fires the
    // trigger at all, and a load that has to heat both apps at once reads 0 on some runs (#233, #234). Here the one hot app's own primary and two
    // copies sit on three cores on a four-core runner.
    const knobs = ["app-copies-max 4", "host-copies-max 2", "app-copies-life-ms 800", "app-copies-idle-ms 800"];
    setKnobs("on", knobs);
    d.proc.kill("SIGHUP");
    const reloaded = await until(async () => (await copies(d, "hot"))["host-max"] === "2", 5000, 50);  // (a load started before the reload could spend 3)
    const began = now();
    const a = new Load(d, "hot", "/spin?ms=60", 8).start(), b = new Load(d, "hot2", "/spin?ms=60", 8).start();
    let peakHost = 0, refusals = 0;
    // Wait for the counter, with a deadline, instead of reading it after a fixed 5 s: a copy takes a while to start on a loaded box, and the refusal is
    // only counted on a tick when no copy of that app is still starting. The 5 s floor keeps the peak a reading over time, not one snapshot.
    const counted = await until(async () => {
      const [x, y] = await Promise.all([copies(d, "hot"), copies(d, "hot2")]);
      peakHost = Math.max(peakHost, Number(x["host-live"]));
      refusals = Number(x["refused-host"]) + Number(y["refused-host"]);
      return refusals > 0 && now() - began >= 5000;
    }, capped ? 5000 : 20000, 100);
    await Promise.all([a.stop(), b.stop()]);
    const ca = await copies(d, "hot"), cb = await copies(d, "hot2");
    parallel("host budget: two busy apps never hold more than 2 extra copies", peakHost <= 2 && peakHost >= 2, `peak ${peakHost}`);
    parallel("host budget: the refusals are counted", counted && reloaded && refusals > 0 && peakHost <= 2, JSON.stringify([ca["refused-host"], cb["refused-host"]]));
    check("host budget: nothing failed", a.failed.length === 0 && b.failed.length === 0, `${a.failed.length} ${b.failed.length}`);
    await until(async () => (await copies(d, "hot")).running === "0" && (await copies(d, "hot2")).running === "0", 8000, 100);
    setKnobs("on", ["app-copies-max 4", "host-copies-max 3", "app-copies-life-ms 800", "app-copies-idle-ms 800"]);
    d.proc.kill("SIGHUP");
    await until(async () => (await copies(d, "hot"))["host-max"] === "3", 5000, 50);
  }

  // ---- crash isolation: a request that kills its worker
  {
    const load = new Load(d, "hot", "/spin?ms=50", 6).start();
    const grew = await untilCopies(d, "hot", 2, 8000);
    check("crash: copies are running under steady load", grew);
    const before = await copies(d, "hot");
    const poison = await request(d, "hot", "/crash");
    await sleep(1500);
    await load.stop();
    const after = await copies(d, "hot");
    const bad = load.failed;
    check("crash: the request that killed its worker answers a clean 500, not a reset", poison.status === 500 && poison.err === "", `${poison.status} ${poison.err} ${poison.body}`);
    check("crash: it killed at most two copies (once, and once more on its retry)", Number(after.crashed) - Number(before.crashed) <= 2 && Number(after.crashed) - Number(before.crashed) >= 1, `${before.crashed} -> ${after.crashed}`);
    check("crash: the queue is not refused (no 503 under load)", bad.every((r) => r.status === 500 && r.err === ""), bad.slice(0, 5).map((r) => `${r.status} ${r.err} ${r.body}`).join(" | "));
    check("crash: the requests in flight beside it mostly succeed (at most those on the two crashed copies fail)", bad.length <= 12 && load.ok.length > 30, `${bad.length} failed, ${load.ok.length} ok`);
    const again = await request(d, "hot", "/pid");
    check("crash: the app answers afterwards", again.status === 200, `${again.status}`);
    // a POST is never run again
    const b0 = await copies(d, "hot");
    const post = await request(d, "hot", "/crash", "POST", "x");
    const b1 = await copies(d, "hot");
    check("crash: a POST answers 500 and is not run a second time", post.status === 500 && post.err === "" && Number(b1.crashed) - Number(b0.crashed) <= 1, `${post.status} ${post.err} crashed ${b0.crashed} -> ${b1.crashed}`);
    await until(async () => (await copies(d, "hot")).running === "0", 8000, 100);
  }

  // ---- a redeploy retires the copies, and only the new version answers
  {
    const load = new Load(d, "hot", "/spin?ms=50", 8).start();
    await untilCopies(d, "hot", 1, 8000);
    const v2 = variant("hot", "v2");
    const deployAt = now();
    const reply = await d.admin(`deploy hot ${v2.module} ${v2.secrets}`);
    await sleep(2500);
    await load.stop();
    const late = load.recs.filter((r) => r.at > deployAt + 1500 && r.status === 200);
    check("redeploy: ok under load, nothing fails", reply.startsWith("ok ") && load.failed.length === 0, `${reply} ${load.failed.length} failed`);
    check("redeploy: after the drain only the new version answers", late.length > 10 && late.every((r) => r.version === "v2"), `${late.length} late, versions ${[...new Set(late.map((r) => r.version))]}`);
    await until(async () => (await copies(d, "hot")).running === "0", 8000, 100);
    // The flag is the VERSION's: v2 was deployed without it, so it is not eligible and gets no copy under the same load.
    const c = await copies(d, "hot"), lim = await d.admin("limits hot");
    const spawned = Number(c.spawned);
    const load2 = new Load(d, "hot", "/spin?ms=60", 8).start();
    await sleep(3500);
    await load2.stop();
    const c2 = await copies(d, "hot");
    check("flag per version: a redeploy without copies=1 does not inherit the flag of the version before", c.eligible === "0" && !lim.includes("copies=1"), `${JSON.stringify(c)} ${lim}`);
    check("flag per version: and under load the new version gets no copy", Number(c2.spawned) === spawned && c2.running === "0" && load2.failed.length === 0, JSON.stringify(c2));
    // a deploy that says yes brings it back (the next sections need copies)
    const v3 = variant("hot", "v3");
    const r3 = await d.admin(`deploy hot ${v3.module} ${v3.secrets} copies=1`);
    check("flag per version: a deploy with copies=1 makes that version eligible", r3.startsWith("ok ") && (await copies(d, "hot")).eligible === "1" && (await d.admin("limits hot")).includes("copies=1"), r3);
  }

  // ---- the flag is the deploy's alone: limits can only turn it off; a config word is refused; a bad deploy flag is a usage error
  {
    const r1 = await d.admin("limits calm copies 1"), r2 = await d.admin("deploy calm /x copies=2"), r3 = await d.admin("deploy calm /x copies=1 copies=1");
    check("flag: `limits ID copies 1` is refused (yes comes only with a deploy)", r1.startsWith("error usage: limits") && (await copies(d, "calm")).eligible === "1", r1);
    check("flag: a bad deploy flag is a usage error", r2.startsWith("error usage") && r3.startsWith("error usage"), `${r2} | ${r3}`);
  }

  // ---- the rollback rule: the copies words are read only from CONFIG.d/*.copies; a generation before design 048 reads *.conf and the main file and refuses a word it does not know
  {
    let refusals = 0;
    const refuses = async (name: string, where: (conf: string, tag: string) => void, expect: RegExp) => {
      const tag = `refuse-${++refusals}`, conf = join(scratch, `${tag}.conf`);
      writeFileSync(conf, baseLines(tag, join(scratch, `${tag}.sock`)).join("\n"));
      where(conf, tag);
      const proc = Bun.spawn([...capArgs(tag), join(dir, "native-host"), "serve", conf], { cwd: scratch, stdout: "pipe", stderr: "pipe" });
      const exited = await Promise.race([proc.exited, sleep(8000).then(() => -1)]);
      let err = "";
      try { err = await new Response(proc.stderr).text(); } catch {}
      if (exited === -1) try { proc.kill("SIGKILL"); } catch {}
      check(`rollback rule: ${name} is refused at start`, exited !== -1 && exited !== 0 && expect.test(err), `exit ${exited} ${err.slice(0, 200)}`);
    };
    await refuses("app-copies-max in the main file", (conf) => writeFileSync(conf, readFileSync(conf, "utf8") + "app-copies-max 4\n"), /write it in CONFIG\.d\/NAME\.copies/);
    await refuses("host-copies-max in a .conf drop-in", (conf) => { mkdirSync(conf + ".d", { recursive: true }); writeFileSync(join(conf + ".d", "x.conf"), "host-copies-max 2\n", { mode: 0o644 }); }, /write it in CONFIG\.d\/NAME\.copies/);
    await refuses("a limits copies word in the config", (conf) => writeFileSync(conf, readFileSync(conf, "utf8") + "limits hot copies 1\n"), /copies. is not a config word/);
    await refuses("another word in a .copies file", (conf) => { mkdirSync(conf + ".d", { recursive: true }); writeFileSync(join(conf + ".d", "x.copies"), "port 5\n", { mode: 0o644 }); }, /invalid line/);
    check("rollback rule: the .copies knobs are the only place, and the daemon above runs on them", (await copies(d, "hot")).max === "4" && existsSync(knobsFile("on")), "");
  }

  // ---- a version flagged by mistake whose runtime reports a Durable Object LATE: its copies end and none start again
  {
    const load = new Load(d, "dolate", "/spin?ms=40", 8).start();
    const grew = await untilCopies(d, "dolate", 1, 6000);
    check("late DO: the flagged app does get copies first", grew, JSON.stringify(await copies(d, "dolate")));
    const gone = await until(async () => (await copies(d, "dolate")).running === "0", 8000, 100);
    const c = await copies(d, "dolate"), lateSpawned = Number(c.spawned);
    await sleep(2500);
    await load.stop();
    const c2 = await copies(d, "dolate");
    check("late DO: after the runtime's note the copies end and the app is not given new ones", gone && Number(c2.spawned) === lateSpawned && c2.running === "0", `${JSON.stringify(c)} -> ${JSON.stringify(c2)}`);
    check("late DO: the load was served throughout", load.failed.length === 0 && load.ok.length > 20, `${load.ok.length} ok, ${load.failed.length} failed`);
  }

  // ---- the case the per-version flag closes: a version that declares Durable Objects is deployed WITHOUT the flag, so it never has a copy, before or after its runtime's note
  {
    const load = new Load(d, "dolate0", "/spin?ms=40", 8).start();
    await sleep(2500);
    const early = await copies(d, "dolate0");
    await sleep(4000);  // far past the 40th request of every worker: the note has come
    await load.stop();
    const late = await copies(d, "dolate0");
    check("late DO, no flag: the version never has a copy, before or after the runtime's note", early.eligible === "0" && early.spawned === "0" && late.spawned === "0" && load.failed.length === 0 && load.ok.length > 80, `${JSON.stringify(late)} ${load.ok.length} ok`);
  }

  // ---- the primary crashes while every copy is retiring and requests wait: someone must take the queue (nothing else is sent afterwards)
  {
    const load = new Load(d, "hot2", "/spin?ms=60", 48).start();
    const grew = await untilCopies(d, "hot2", 2, 8000);
    const live = kv(await d.admin("copies hot2")), extra = (live.pids ?? "").split(",").filter((x) => x && x !== "-");
    await sleep(500);
    const primary = load.ok.map((r) => r.pid).filter((x) => x && !extra.includes(x)).pop();
    await d.admin("limits hot2 copies 0");  // every copy is now forced out: it takes nothing new and goes when idle
    await sleep(400);
    if (primary) process.kill(Number(primary), "SIGKILL");
    const at = now();
    await load.stop();  // no new request is sent: whatever waited in the queue must be answered by the app itself
    const timedOut = load.recs.filter((r) => r.err === "timeout");
    check("primary down: copies were running, the primary was found and killed", grew && !!primary, `${live.running} copies, primary ${primary}`);
    const odd = load.recs.filter((r) => r.err || (r.status !== 200 && r.status !== 503));
    check("primary down: every request gets an HTTP answer (200, or 503 for what the killed worker held), none hangs or resets, and it is all over within seconds", timedOut.length === 0 && odd.length === 0 && now() - at < 10000, `${timedOut.length} timed out, ${odd.length} odd (${odd.slice(0, 3).map((r) => r.status + r.err)}), ${secs(now() - at)} s`);
    // After the crash the host answers 503 "app restarting" during its normal ~0.1 s restart backoff until the primary is woken again: retry only that
    // answer, briefly; any other status or error fails at once.
    let after = await request(d, "hot2", "/pid");
    for (const end = now() + 3000; after.status === 503 && !after.err && after.body === "app restarting" && now() < end;) {
      await sleep(50);
      after = await request(d, "hot2", "/pid");
    }
    check("primary down: the app answers afterwards (a deploy brings the flag back for the next sections)", after.status === 200,
      `${after.status}${after.err ? ` ${after.err}` : ""} body ${JSON.stringify(after.body)}; log: ${d.log().split("\n").slice(-4).join(" | ")}`);
    const v2 = variant("hot2", "v2");
    await d.admin(`deploy hot2 ${v2.module} ${v2.secrets} copies=1`);
    await until(async () => (await copies(d, "hot2")).running === "0", 8000, 100);
  }

  // ---- the flag turned off at run time retires the copies
  {
    const load = new Load(d, "hot", "/spin?ms=50", 8).start();
    await untilCopies(d, "hot", 1, 8000);
    const r = await d.admin("limits hot copies 0");
    const gone = await until(async () => (await copies(d, "hot")).running === "0", 6000, 100);
    const c = await copies(d, "hot");
    await load.stop();
    check("flag off: limits copies 0 ends the copies and starts no more", r.startsWith("ok ") && !r.includes("copies=1") && gone && c.eligible === "0", `${r} ${JSON.stringify(c)}`);
    const v4 = variant("hot", "v4");
    await d.admin(`deploy hot ${v4.module} ${v4.secrets} copies=1`);
  }

  // ---- memory pressure: no copy starts above the watermark, and a SIGHUP that lowers the shed mark retires the running ones
  {
    const base = ["app-copies-max 4", "host-copies-max 3", "app-copies-life-ms 800", "app-copies-idle-ms 800"];
    const load = new Load(d, "hot", "/spin?ms=60", 8).start();
    await untilCopies(d, "hot", 2, 8000);
    setKnobs("on", [...base, "app-copies-memory-spawn 0", "app-copies-memory-shed 0"]);  // (a shed mark under the spawn mark would start and retire copies in turn)
    d.proc.kill("SIGHUP");
    const shed = await until(async () => (await copies(d, "hot")).running === "0", 8000, 100);
    await load.stop();
    check("memory: above the shed mark the extra copies go (they drain first), and the load is served", shed && load.failed.length === 0, `${shed} ${load.failed.length} failed`);
    setKnobs("on", [...base, "app-copies-memory-spawn 0", "app-copies-memory-shed 1"]);
    d.proc.kill("SIGHUP");
    await sleep(500);
    const before = await copies(d, "hot");
    const load2 = new Load(d, "hot", "/spin?ms=60", 8).start();
    await sleep(2500);
    await load2.stop();
    const after = await copies(d, "hot");
    check("memory: above the spawn mark no copy starts, and the refusal is counted", Number(after.spawned) === Number(before.spawned) && Number(after["refused-memory"]) > Number(before["refused-memory"]), JSON.stringify([before.spawned, after.spawned, after["refused-memory"]]));
    setKnobs("on", base);
    d.proc.kill("SIGHUP");
    await sleep(500);
  }

  // ---- shedding is gradual: one copy a memory reading, not every copy of every app at once, and no mark sticks once the pressure is gone
  {
    const base = ["app-copies-max 4", "host-copies-max 3", "app-copies-life-ms 800", "app-copies-idle-ms 800"];
    const load = new Load(d, "hot", "/spin?ms=60", 8).start();
    await untilCopies(d, "hot", 3, 10000);
    const before = Number((await copies(d, "hot")).running);
    setKnobs("on", [...base, "app-copies-memory-spawn 0", "app-copies-memory-shed 0"]);  // (no spawn either, or a shed copy would be replaced at once)
    d.proc.kill("SIGHUP");
    let min = before, steps = 0, last = before;
    for (const end = now() + 4000; now() < end;) { const n = Number((await copies(d, "hot")).running); if (n < last) steps++; last = n; min = Math.min(min, n); await sleep(40); }
    setKnobs("on", base);
    d.proc.kill("SIGHUP");
    const grows = await untilCopies(d, "hot", 2, 10000);
    await load.stop();
    check("memory: copies are shed one at a time (the count falls in steps), not all at once", before >= 3 && steps >= 2 && min <= 1, `from ${before}, ${steps} steps, min ${min}`);
    check("memory: once the pressure is gone the app can grow again (no mark sticks)", grows && load.failed.length === 0, `${grows} ${load.failed.length} failed`);
    await until(async () => (await copies(d, "hot")).running === "0", 8000, 100);
  }

  // ---- state file: only apps that said it carry the word
  {
    await sleep(500);
    const apps = readFileSync(join(scratch, "state-on/.sproutd/apps"), "utf8"), flags = existsSync(join(scratch, "state-on/.sproutd/copies")) ? readFileSync(join(scratch, "state-on/.sproutd/copies"), "utf8") : "";
    check("state: the flag is saved apart (.sproutd/copies) as `ID VERSION 1`, for the versions that deployed it and only them, so an older generation still reads .sproutd/apps", /^hot \S+ 1$/m.test(flags) && !/^noflag /m.test(flags) && !/^limits .* copies /m.test(apps) && !flags.includes("#"), flags);
  }
  check("the daemon itself never failed", d.proc.exitCode === null && !/terminate called|Assertion|stack smashing/i.test(d.log()), d.log().slice(-300));

  // ---- a restart reads the flags back: only for the version each was deployed with (a redeploy, an unknown version, a comment line or junk in the file change nothing else)
  {
    const v2 = variant("calm", "v2");
    await d.admin(`deploy calm ${v2.module} ${v2.secrets}`);  // calm's new version did not say yes
    await sleep(600);
    const flagFile = join(scratch, "state-on/.sproutd/copies");
    const before = existsSync(flagFile) ? readFileSync(flagFile, "utf8") : "";
    await d.stop();
    // what a hand edit or an older line leaves: a comment first, a line for a version that is not the app's, a malformed line
    writeFileSync(flagFile, "# a comment line first\ncapt deadbeef 1\nnonsense\nhot2 1\n" + before.split("\n").filter((l) => !l.startsWith("capt ")).join("\n"));  // capt: a flag for a version it does not run
    const r = (current = await startDaemon("on", ["app-copies-max 4", "host-copies-max 3", "app-copies-life-ms 800", "app-copies-idle-ms 800"], []));
    const hot = await copies(r, "hot"), calm = await copies(r, "calm"), hot2 = await copies(r, "hot2"), noflag = await copies(r, "noflag"), capt = await copies(r, "capt");
    check("restart: the flag of the deployed version comes back (the comment line stops nothing)", hot.eligible === "1" && (await r.admin("limits hot")).includes("copies=1"), JSON.stringify(hot) + " " + before);
    check("restart: a redeployed version that did not say yes is not eligible, nor is a version the file does not name; junk lines change nothing else", calm.eligible === "0" && capt.eligible === "0" && noflag.eligible === "0" && hot2.eligible === "1", `calm ${calm.eligible} capt ${capt.eligible} noflag ${noflag.eligible} hot2 ${hot2.eligible}`);
    const load = new Load(r, "hot", "/spin?ms=60", 8).start();
    const grew = await untilCopies(r, "hot", 1, 8000);
    await load.stop();
    check("restart: and the restored flag works: the app gets copies", grew && load.failed.length === 0, JSON.stringify(await copies(r, "hot")));
    await sleep(500);
    const after = existsSync(flagFile) ? readFileSync(flagFile, "utf8") : "";
    check("restart: the file is rewritten clean (no comment, no junk) with the flags that hold", /^hot \S+ 1$/m.test(after) && !after.includes("#") && !after.includes("deadbeef") && !after.includes("nonsense") && !/^calm /m.test(after), after);
    await r.stop();
  }

  // ---- a handover: the new daemon takes the sockets of the running one and reads the same state, so the flags come with it, and the old one goes
  {
    const knobs = ["app-copies-max 4", "host-copies-max 3", "app-copies-life-ms 800", "app-copies-idle-ms 800"];
    const a = (current = await startDaemon("on", knobs, []));
    const b = await startDaemon("on", knobs, [], [`port ${a.port}`]);
    const hot = await copies(b, "hot"), calm = await copies(b, "calm");
    check("handover: the new daemon took the port of the old one", b.port === a.port, `${a.port} ${b.port}`);
    check("handover: the new daemon has the flags of the saved versions (hot yes, calm no)", hot.eligible === "1" && calm.eligible === "0", `hot ${hot.eligible} calm ${calm.eligible}`);
    const load = new Load(b, "hot", "/spin?ms=60", 8).start();
    const grew = await untilCopies(b, "hot", 1, 8000);
    await load.stop();
    check("handover: and it gives the app copies, with no request failing", grew && load.failed.length === 0, `${grew} ${load.failed.length} failed`);
    const oldGone = await Promise.race([a.proc.exited.then(() => true), sleep(35000).then(() => false)]);
    check("handover: the old daemon drains and exits", oldGone, "");
    await b.stop();
  }
} catch (e: any) {
  check("the run completed", false, String(e?.stack ?? e));
  cleanup();
}
clearTimeout(guard);
const failed = checks.filter((c) => !c.ok);
console.log(`${checks.length - failed.length}/${checks.length} checks passed in ${secs(now() - t0)} s`);
if (flag("json")) writeFileSync(flag("json"), JSON.stringify({ checks, results }, null, 2));
rmSync(scratch, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
