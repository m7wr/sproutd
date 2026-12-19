// Plan 002: a generation swap serves every request. Two generations, one state directory: the old daemon serves the app,
// the next generation's module is staged beside the live one, the new daemon starts by handover and activates the staged
// version before its first request. Steady load (fresh and keep-alive connections) runs across the swap, and across the
// swap back (the rollback). Linux, no root (path routing, no per-app uids), Bun TypeScript.
//
// The swap tags and compares the first 8 hex of each generation's app ABI (`manifest.json` "abi"); `buildId` is reported as
// provenance only. A same-app-ABI/different-build-id handover runs old modules unchanged and belongs to the old-module gate (#554).
//
//   bun test/genswap-smoke.ts A_GENERATION B_GENERATION HELLO_A.so HELLO_B.so [--apps N] [--seconds S] [--rps R] [--stage admin|offline] [--no-reverse] [--cgroup]
//
//   --cgroup          `cgroup on`, each daemon in its own delegated scope (systemd-run --user --scope -p Delegate=yes), as two units of the Cloud's
//                     template pair would be; the handover must work with per-app cgroups and memory.max in force.
//
//   A_GENERATION, B_GENERATION: a generation directory (manifest.json and native-host/), e.g. out/a/generation.
//   HELLO_A.so, HELLO_B.so: the same app compiled for each (bun build/compile-app.ts GENERATION PROJECT OUT.so).
//   --stage offline   stage with `B/native-host stage` (a daemon A from before tags has no `deploy ... abi=`); implies --no-reverse
//                     when A cannot take tags back (A's host does not know `abi`).
//   --app ID=A.so,B.so   one more real app (its own module pair), repeatable; the answer it gives before the swap is the one every
//                     request must get during it (a redirect-only or 404-at-/ app is "up" with that status).
// Prints one JSON line (checks, counts, latencies) and exits 0 when every check passed.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const flag = (name: string, fallback: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);
const positional = argv.filter((a, i) => !a.startsWith("--") && !(i > 0 && ["--apps", "--seconds", "--rps", "--stage", "--app"].includes(argv[i - 1])));
if (positional.length !== 4) {
  console.error("usage: bun test/genswap-smoke.ts A_GENERATION B_GENERATION HELLO_A.so HELLO_B.so [--apps N] [--seconds S] [--rps R] [--stage admin|offline] [--no-reverse] [--cgroup]");
  process.exit(2);
}
const [genA, genB] = [resolve(positional[0]), resolve(positional[1])];
const [moduleA, moduleB] = [resolve(positional[2]), resolve(positional[3])];
const appCount = Number(flag("--apps", "1")), seconds = Number(flag("--seconds", "20")), rps = Number(flag("--rps", "50"));
const stageMode = flag("--stage", "admin"), reverse = !argv.includes("--no-reverse"), cgroup = argv.includes("--cgroup");
for (const p of [join(genA, "native-host/native-host"), join(genB, "native-host/native-host"), moduleA, moduleB]) if (!existsSync(p)) { console.error(`missing ${p}`); process.exit(2); }
const abiOf = (gen: string) => (JSON.parse(readFileSync(join(gen, "manifest.json"), "utf8")).abi as string).slice(0, 8);
const buildIdOf = (gen: string) => (JSON.parse(readFileSync(join(gen, "manifest.json"), "utf8")).buildId as string | undefined) ?? null;
const [abiA, abiB] = [abiOf(genA), abiOf(genB)];
type AppDef = { id: string; a: string; b: string; expect: number };
const appDefs: AppDef[] = Array.from({ length: appCount }, (_, i) => ({ id: appCount === 1 ? "hello" : `hello${i}`, a: moduleA, b: moduleB, expect: 200 }));
argv.forEach((v, i) => { if (argv[i - 1] === "--app") { const [id, mods] = v.split("="); const [a, b] = mods.split(",").map((p) => resolve(p)); appDefs.push({ id, a, b, expect: 200 }); } });
const apps = appDefs.map((d) => d.id);
const expectOf = (id: string) => appDefs.find((d) => d.id === id)!.expect;

const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-genswap-${process.pid}`);
const checks: { check: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => { checks.push({ check: name, ok, detail: detail.slice(0, 400) }); console.error(`${ok ? "PASS" : "FAIL"} ${name} ${detail.slice(0, 400)}`); };
const pids: number[] = [];

function admin(socket: string, line: string): Promise<string> {
  return new Promise((done, fail) => {
    const c = createConnection(socket); let text = "";
    c.on("connect", () => c.write(line + "\n")).on("data", (d) => { text += d; if (text.includes("\n")) c.end(); }).on("end", () => done(text.trim())).on("error", fail);
    setTimeout(() => { c.destroy(); fail(new Error(`admin ${line}: timeout`)); }, 30000);
  });
}
/** `native-host serve CONFIG` with the generation's runtime; resolves with its start line once it listens (after any handover). */
async function start(gen: string, conf: string, tag: string) {
  const config = `${conf}.${tag}`;
  writeFileSync(config, [`runtime ${join(gen, "native-host")}`, `state ${join(scratch, "state")}`, `port ${port}`, `path-routing on`, `admin ${join(scratch, "admin.sock")}`, `drain-ms 20000`, `boot lazy`, ...(cgroup ? ["cgroup on"] : []), ...appDefs.map((d) => `app ${d.id} ${d.a}`), ""].join("\n"));
  const command = [join(gen, "native-host/native-host"), "serve", config];
  const host = Bun.spawn(cgroup ? ["systemd-run", "--user", "--scope", "--quiet", `--unit=sb-genswap-${process.pid}-${tag}`, "-p", "Delegate=yes", "-p", "MemoryMax=1G", "-p", "MemorySwapMax=0", ...command] : command, { cwd: scratch, stdout: "pipe", stderr: Bun.file(join(scratch, `${tag}.err`)) });
  pids.push(host.pid);
  const reader = host.stdout.getReader();
  const first = await Promise.race([reader.read().then((r) => new TextDecoder().decode(r.value ?? new Uint8Array())), Bun.sleep(30000).then(() => "")]);
  return { host, line: first.split("\n")[0], err: () => (existsSync(join(scratch, `${tag}.err`)) ? readFileSync(join(scratch, `${tag}.err`), "utf8") : "") };
}

// Steady load: `rps` requests a second over the apps round-robin, half on fresh connections, half keep-alive.
const stats = { sent: 0, ok: 0, statuses: {} as Record<string, number>, errors: 0, firstError: "", unexpectedBy: {} as Record<string, string>, latencies: [] as number[], bodies: new Set<string>() };
let loading = false;
async function oneRequest(app: string, fresh: boolean) {
  const t0 = performance.now(); stats.sent++;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/${app}/`, { headers: fresh ? { connection: "close" } : {}, signal: AbortSignal.timeout(15000) });
    const body = await r.text();
    stats.statuses[r.status] = (stats.statuses[r.status] ?? 0) + 1;
    if (r.status === expectOf(app)) stats.ok++; else { stats.unexpectedBy[app] = `${r.status} (expected ${expectOf(app)}) ${body.slice(0, 40)}`; if (!stats.firstError) stats.firstError = `${app}: ${r.status} ${body.slice(0, 80)}`; }
    stats.bodies.add(body.slice(0, 60));
  } catch (e) { stats.errors++; if (!stats.firstError) stats.firstError = String(e).slice(0, 120); }
  stats.latencies.push(performance.now() - t0);
}
async function load(ms: number) {
  loading = true; let i = 0; const end = performance.now() + ms; const inflight = new Set<Promise<void>>();
  while (performance.now() < end) {
    const p = oneRequest(apps[i % apps.length], i % 2 === 0); i++; inflight.add(p); p.finally(() => inflight.delete(p));
    await Bun.sleep(1000 / rps);
  }
  await Promise.all(inflight); loading = false;
}
const reset = () => { stats.sent = stats.ok = stats.errors = 0; stats.statuses = {}; stats.firstError = ""; stats.unexpectedBy = {}; stats.latencies = []; };
const pct = (p: number) => { const l = [...stats.latencies].sort((a, b) => a - b); return l.length ? Math.round(l[Math.min(l.length - 1, Math.floor(l.length * p))]) : 0; };
const summary = () => ({ sent: stats.sent, ok: stats.ok, unexpected: stats.sent - stats.ok - stats.errors, errors: stats.errors, statuses: stats.statuses, p50ms: pct(0.5), p99ms: pct(0.99), maxms: pct(1), firstError: stats.firstError, unexpectedBy: stats.unexpectedBy });
const active = async (socket: string, id: string) => {
  const reply = await admin(socket, `versions ${id}`); const list = JSON.parse(reply.replace(/^ok /, "")) as { id: string; abi: string | null; active: boolean }[];
  return list.find((v) => v.active);
};
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

mkdirSync(scratch, { recursive: true });
const port = 20000 + Math.floor(Math.random() * 12000);
const socket = join(scratch, "admin.sock"), conf = join(scratch, "sproutd.conf");
const results: Record<string, unknown> = { abiA, abiB, buildIdA: buildIdOf(genA), buildIdB: buildIdOf(genB), apps: appDefs.length, rps, seconds, stage: stageMode };
try {
  // 1. daemon A serves the app.
  const a = await start(genA, conf, "a");
  check("daemon A serves the app", a.line.startsWith("{") && (stageMode === "offline" || a.line.includes(`"abi":"${abiA}"`)), a.line || a.err());
  await Bun.sleep(1500);
  for (const d of appDefs) { let s = 0; for (let k = 0; k < 20 && !s; k++) { const r = await fetch(`http://127.0.0.1:${port}/${d.id}/`).catch(() => null); s = r?.status && r.status < 500 ? r.status : 0; if (!s) await Bun.sleep(250); } d.expect = s; }
  check("every app answers (below 500) from the A module before staging", appDefs.every((d) => d.expect > 0), appDefs.map((d) => `${d.id}=${d.expect}`).slice(0, 8).join(" "));
  results.expected = Object.fromEntries(appDefs.slice(0, 8).map((d) => [d.id, d.expect]));

  // 2. the B module is staged beside it.
  const stage = async (d: AppDef) => stageMode === "offline"
    ? Bun.spawnSync([join(genB, "native-host/native-host"), "stage", join(scratch, "state"), d.id, d.b, abiB]).stdout.toString().trim()
    : admin(socket, `deploy ${d.id} ${d.b} abi=${abiB}`);
  // The admin socket's listen backlog is 16: stage in small batches, as the host agent does one app at a time.
  const replies: string[] = [];
  for (let i = 0; i < appDefs.length; i += 8) replies.push(...(await Promise.all(appDefs.slice(i, i + 8).map(stage))));
  check("deploy ... abi=B stages, no worker starts", replies.every((r) => r.startsWith("ok staged")), replies[0]);
  check("the apps still answer from A after staging", (await Promise.all(appDefs.map((d) => fetch(`http://127.0.0.1:${port}/${d.id}/`).then((r) => r.status === d.expect)))).every(Boolean));
  await Bun.sleep(300);  // the state file is written on the next tick

  // 3-5. load, daemon B by handover, load goes on.
  reset();
  const run = load(seconds * 1000);
  await Bun.sleep(seconds * 300);
  const t0 = performance.now();
  const b = await start(genB, conf, "b");
  const handoverMs = Math.round(performance.now() - t0);
  await run;
  const during = summary();
  const activation = /abi \w+: (\d+) apps activated into it, (\d+) with no version for it, ([\d.]+) ms in activation/.exec(b.err());
  const now = await active(socket, apps[0]).catch(() => undefined);
  check("daemon B starts by handover on the same port", b.line.includes(`"port":${port}`) && b.err().includes("took") && b.err().includes("listeners"), b.line + " " + b.err().slice(0, 200));
  check("zero unexpected responses, zero connection errors across the swap", during.unexpected === 0 && during.errors === 0 && during.sent > 0, JSON.stringify(during));
  check("B activated every app into the B-tagged version", activation !== null && Number(activation[1]) === appDefs.length && now?.abi === abiB, `${activation?.[0]} active=${JSON.stringify(now)}`);
  results.swap = { ...during, startMs: handoverMs, activation: activation ? { apps: Number(activation[1]), unserved: Number(activation[2]), ms: Number(activation[3]) } : null };
  await Bun.sleep(2000);
  const oldGone = !alive(a.host.pid);
  results.oldDaemonExitedAfterDrain = oldGone;
  check("the old daemon drained and exited", oldGone);

  // 6. back: daemon A starts over B by handover; the A-tagged version is activated, same load.
  if (reverse) {
    reset();
    const run2 = load(seconds * 1000);
    await Bun.sleep(seconds * 300);
    const t1 = performance.now();
    const a2 = await start(genA, conf, "a2");
    const ms2 = Math.round(performance.now() - t1);
    await run2;
    const back = summary();
    const now2 = await active(socket, apps[0]).catch(() => undefined);
    check("the swap back (rollback): zero unexpected responses, zero connection errors, A-tagged version active", back.unexpected === 0 && back.errors === 0 && back.sent > 0 && now2?.abi === abiA, JSON.stringify(back) + JSON.stringify(now2) + a2.err().slice(0, 200));
    results.back = { ...back, startMs: ms2 };
  } else check("the swap back (rollback): skipped, A's host has no tags", true, "skipped");

  // 7. negative: the same sequence with nothing staged reproduces today's 503 (the test sees the problem). A fresh state and app.
  for (const p of pids) if (alive(p)) process.kill(p, "SIGTERM");
  await Bun.sleep(3000);
  for (const p of pids) if (alive(p)) process.kill(p, "SIGKILL");
  rmSync(join(scratch, "state"), { recursive: true, force: true }); rmSync(socket, { force: true });
  pids.length = 0;
  const n1 = await start(genA, conf, "n1");
  await Bun.sleep(1500);
  reset();
  const run3 = load(Math.min(seconds, 10) * 1000);
  await Bun.sleep(Math.min(seconds, 10) * 300);
  const n2 = await start(genB, conf, "n2");
  await run3;
  const negative = summary();
  // (a daemon from before tags writes no tag, so the log has nothing to name in that mode)
  const lacking = n2.err().includes("has no version for abi");
  check("negative: without staging the swap answers 503 app restarting", (negative.statuses[503] ?? 0) > 0 && (lacking || stageMode === "offline"), JSON.stringify(negative) + " log:" + (lacking ? "no version for abi" : n2.err().slice(0, 200)));
  results.negative = negative;
  void n1;
} catch (e) {
  check("the smoke ran to the end", false, String(e));
} finally {
  for (const p of pids) if (alive(p)) process.kill(p, "SIGKILL");
  await Bun.sleep(500);
  if (!process.env.GENSWAP_KEEP) rmSync(scratch, { recursive: true, force: true }); else console.error(`kept ${scratch}`);
}
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ ...results, checks, passed, total: checks.length }));
console.error(`${passed}/${checks.length}`);
process.exit(passed === checks.length ? 0 : 1);
