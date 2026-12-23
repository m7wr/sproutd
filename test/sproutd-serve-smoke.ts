// `sproutd serve` and the open default sandbox provider, against a stand-in runtime whose app module is a text file (test/fixtures/serve-module.c): a deploy shows
// in what the app answers, so every check is about the front door, not the runtime. Linux, no root, no cgroup, no Landlock needed.
//   bun test/sproutd-serve-smoke.ts NATIVE_HOST_DIR   (the generation's native-host/, with native-host and proof/serve-module.so from build-native-host.ts)
// Checks: hostname and path routing from wrangler.jsonc (what `curl --resolve` would do: the Host header is set by hand), workers_dev names, localhost-only by
// default and --listen to widen, the isolation report and the pin that refuses the open provider, the rlimits a worker really has, a runaway allocation that
// fails alone, the per-request CPU budget, sleeping apps, hot deploys under load with no failed request (a rename over the module, a folder swap, a symlink swap),
// an app added and removed while serving, the admin socket's permissions, and (section 11) the workerd-shaped front door: -h and its field list, unknown
// wrangler fields, --experimental, -s http=ADDR and --data-dir, the default state directory, /ready and the polite stop; section 12: static assets (wrangler `assets`
// served by the frontend: routing, HTML handling, not-found handling, run_worker_first, conditional and range requests, large files, live edits, hostile paths);
// section 13: the quiet output (the serving line and one line per app by default; --verbose and SPROUTD_VERBOSE=1 bring the rest back; no colour).
// Section 15: an app's own listen port (wrangler dev.port) beside hostname routing: two apps on two ports and one by hostname, a clash, a privileged port and the main
// port refused (a warning on the reload row: the app is deployed all the same), the main port (an info line, no listener), a reload that adds, moves and removes ports,
// keep-alive connections, a restart, a port another program holds and the public-bind warning.
// Section 14b: an app built for another runtime ABI (sproutd#200): the stand-in runtime carries an ABI string, and a module that holds another one is held by name,
// with no worker, the reason on reload by its id, and an earlier release still answering after a switch of current.
// Section 14: releases (apps/NAME/current -> releases/TS, secrets.env in the app folder), POST /reload/ID and its rows, a switch of current under load and a request in flight
// across it, and the daemon's probation (a build rolled back by the daemon is shown on GET /apps and is not deployed again while the folder holds it).
// Section 17: an apps folder that cannot be read (mode 000) for longer than the removal grace period removes nothing; a removal after it reads again still works.
// The runs of the other sections pass --verbose, so what they read from stderr (the notes, the isolation report, the admin API line) is there.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { missingClosed } from "./closed-files";
import { abiStrings } from "./module-abi-strings";

const dir = resolve(process.argv[2] ?? "");
const fixture = join(dir, "proof/serve-module.so");
if (!existsSync(join(dir, "native-host")) || !existsSync(fixture)) {
  console.error("usage: bun test/sproutd-serve-smoke.ts NATIVE_HOST_DIR (with native-host and proof/serve-module.so)");
  process.exit(2);
}
// What this binary was built with: the generation's manifest records the provider (190 F1), so a binary tested from another checkout is
// judged by its own build rather than the source tree under the test; an older generation without the field falls back to the header's presence.
// The checks that need the closed provider are skipped (or fail, with SPROUTD_REQUIRE_CLOSED=1) when it is absent.
const recorded = (() => {
  const file = join(dir, "manifest.json");
  if (!existsSync(file)) return null;
  const provider = (JSON.parse(readFileSync(file, "utf8")) as { provider?: string }).provider;
  return provider === "hardened" || provider === "open" ? provider : null;
})();
const closedProvider = recorded ? recorded === "hardened" : existsSync(join(import.meta.dir, "..", "src/sandbox-hardened.h"));
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-sproutd-serve-${process.pid}`);
rmSync(scratch, { recursive: true, force: true });
mkdirSync(scratch, { recursive: true });
const runtime = join(scratch, "rt");
mkdirSync(runtime);
// The stand-in runtime is a copy of the fixture with an ABI string after its last byte (the loader ignores bytes past what the ELF headers name), as a real
// module-a.so carries its ABI for its own check (src/module-abi.h). The text modules of the other sections hold no such string and are served as before.
const RUNTIME_ABI = createHash("sha256").update("sproutd serve smoke runtime").digest("hex");
const OTHER_ABI = createHash("sha256").update("sproutd serve smoke other runtime").digest("hex");
writeFileSync(join(runtime, "module-a.so"), Buffer.concat([readFileSync(fixture), Buffer.from(`\0${RUNTIME_ABI}\0`)]));
if (abiStrings(readFileSync(join(runtime, "module-a.so"))).join() !== RUNTIME_ABI) throw new Error("the stand-in runtime must hold exactly one ABI string");
writeFileSync(join(runtime, "libsprout-native.so"), "");
mkdirSync(join(scratch, "bin"));
const sproutd = join(scratch, "bin/sproutd");
symlinkSync(join(dir, "native-host"), sproutd);

const checks: { check: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok, detail: detail.slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${ok ? "" : detail.slice(0, 400)}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// One request with a chosen Host header: curl --resolve HOST:PORT:127.0.0.1 http://HOST:PORT/PATH does the same.
function get(port: number, host: string, path: string, ip = "127.0.0.1", timeout = 15000): Promise<{ status: number; body: string }> {
  return new Promise((done) => {
    const r = http.request({ host: ip, port, path, headers: { Host: `${host}:${port}` }, agent: false, timeout }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => done({ status: res.statusCode ?? 0, body }));
    });
    r.on("timeout", () => { r.destroy(); done({ status: 0, body: "timeout" }); });
    r.on("error", (e) => done({ status: 0, body: String(e.message) }));
    r.end();
  });
}
async function until(what: string, fn: () => Promise<boolean> | boolean, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await sleep(100); }
  return false;
}

// An app directory: module.so is the text the app answers.
function app(root: string, folder: string, text: string, wrangler?: string) {
  mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, folder, "module.so"), text + "\n");
  if (wrangler !== undefined) writeFileSync(join(root, folder, "wrangler.jsonc"), wrangler);
}
// Replace a module the atomic way a build does.
function drop(root: string, folder: string, text: string) {
  const tmp = join(root, folder, `.module.so.${Math.random().toString(36).slice(2)}`);
  writeFileSync(tmp, text + "\n");
  renameSync(tmp, join(root, folder, "module.so"));
}

// serve() adds --verbose unless the arguments hold --default-output (a run with the default output, which waits for the serving line only).
type Running = { port: number; stderr: () => string; stop: () => Promise<number>; pid: number; state: string };
let counter = 0;
async function serve(args: string[], root: string, env: Record<string, string> = {}, stateDir?: string): Promise<Running> {
  const port = 20000 + Math.floor(Math.random() * 12000);
  const state = stateDir ?? join(scratch, `state-${counter++}`);
  const child = Bun.spawn([sproutd, "serve", root, "--runtime", runtime, "--state", state, "--listen", args.includes("--wide") ? `0.0.0.0:${port}` : `127.0.0.1:${port}`, ...(args.includes("--shutdown-delay-ms") ? [] : ["--shutdown-delay-ms", "0"]), ...(args.includes("--default-output") ? [] : ["--verbose"]), ...args.filter((a) => a !== "--wide" && a !== "--default-output")], {
    stdout: "ignore", stderr: "pipe", env: { PATH: process.env.PATH ?? "", ...env },
  });
  let text = "";
  (async () => { const reader = child.stderr.getReader(); for (;;) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value); } })();
  const defaultOutput = args.includes("--default-output");
  const ready = await until("serving", () => (defaultOutput ? /serving \d+ app\(s\) on http/.test(text) : text.includes("admin API")) || child.exitCode !== null, 30000);
  if (!ready || child.exitCode !== null) throw new Error(`sproutd did not start: ${text.slice(0, 800)}`);
  if (defaultOutput) await sleep(700);  // the lines after the serving line, and anything else the start would print
  return {
    port, state, pid: child.pid, stderr: () => text,
    stop: async () => { child.kill("SIGTERM"); const t = setTimeout(() => child.kill("SIGKILL"), 20000); const code = await child.exited; clearTimeout(t); return code; },
  };
}
const cli = (state: string, ...argv: string[]) => spawnSync(sproutd, [...argv, "--state", state], { encoding: "utf8", timeout: 20000 });
// The operator API: HTTP over the unix socket named in STATE/admin.path, a bearer token from STATE/admin.token (curl --unix-socket does the same).
const apiSock = (state: string) => readFileSync(join(state, "admin.path"), "utf8").trim();
const tokenOf = (state: string) => readFileSync(join(state, "admin.token"), "utf8").trim();
async function api(state: string, method: string, path: string, token: string | null = tokenOf(state)) {
  const r = await fetch(`http://sproutd${path}`, { unix: apiSock(state), method, headers: token === null ? {} : { Authorization: `Bearer ${token}` } } as RequestInit);
  const text = await r.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, text, json };
}

// ---- 1. routing from wrangler.jsonc ----
const apps = join(scratch, "apps");
app(apps, "hello", "hello v1", `{ // routes: a hostname, a path prefix on a shared hostname
  "name": "hello", "routes": ["hello.test/*", "shared.test/hello/*"], }`);
app(apps, "blog", "blog v1", `{"name": "blog", "routes": [{"pattern": "blog.test/*", "custom_domain": true}], "workers_dev": true}`);
app(apps, "root", "root v1", `{"name": "root", "routes": ["shared.test/*"], "workers_dev": false}`);
app(apps, "plain", "plain v1");  // no wrangler file: its folder's name, NAME.localhost
app(apps, "hidden", "hidden v1", `{"name": "hidden", "workers_dev": false}`);  // routed nowhere
app(apps, "zclash", "clash v1", `{"name": "zclash", "routes": ["hello.test/*"], "workers_dev": false}`);  // a route an earlier app (by id) has
mkdirSync(join(apps, "building"));  // a folder with no module yet: skipped, not an error
let s = await serve(["--reap-ms", "1500", "--rescan-ms", "200", "--remove-grace-ms", "1500", "--cpu-ms", "300", "--memory-mb", "32"], apps);
try {
  const g = (host: string, path = "/") => get(s.port, host, path);
  check("hello.test routes to the hello app", (await g("hello.test")).body === "hello v1");
  check("the same app answers a second route (shared.test/hello)", (await g("shared.test", "/hello/x/y?z=1")).body === "hello v1");
  check("a bare hostname route takes what no prefix claims (shared.test/)", (await g("shared.test", "/other")).body === "root v1");
  check("a custom_domain route and workers_dev together (blog.test, blog.localhost)", (await g("blog.test")).body === "blog v1" && (await g("blog.localhost")).body === "blog v1");
  check("no wrangler file: NAME.localhost from the folder", (await g("plain.localhost")).body === "plain v1");
  check("workers_dev false hides NAME.localhost", (await g("root.localhost")).status === 404 && (await g("hidden.localhost")).status === 404);
  check("an unknown hostname is a 404, not another app", (await g("nope.test")).status === 404);
  check("a route another app has is refused, said so, and the first app keeps it", s.stderr().includes("route hello.test of zclash is already routed to hello") && (await g("hello.test")).body === "hello v1");
  check("the app sees its own hostname and full URL", (await g("hello.test", "/host")).body === `hello.test:${s.port}` && (await g("shared.test", "/hello/a")).status === 200);
  check("a folder with no module is waited for, quietly", !s.stderr().includes("building"));
  check("isolation reads shared-uid and lists what is missing", /isolation shared-uid missing=uid-per-app,landlock-abi-4,seccomp,cgroup,disk-quota/.test(s.stderr()), s.stderr().split("\n").filter((l) => l.includes("isolation")).join("|"));

  // ---- 2. admin socket and the small commands ----
  const sock = readFileSync(join(s.state, "admin.path"), "utf8").trim();
  const mode = (p: string) => lstatSync(p).mode & 0o777;
  check("the admin socket is 0600 in a 0700 directory", mode(sock) === 0o600 && mode(resolve(sock, "..")) === 0o700, `${mode(sock).toString(8)} ${mode(resolve(sock, "..")).toString(8)}`);
  const health = cli(s.state, "health");
  check("health: a check mark line with the apps and awake count, then the isolation phrase", health.status === 0 && /^✓ healthy\s+6 apps, \d+ awake$/m.test(health.stdout) && /^  isolation  shared user, open mode \(not running: .*\)$/m.test(health.stdout) && !health.stdout.includes("{"), health.stdout + health.stderr);
  const healthJson = cli(s.state, "health", "--json");
  check("health --json: the old JSON object with ok, apps, awake and the raw isolation", healthJson.status === 0 && JSON.parse(healthJson.stdout).ok === true && JSON.parse(healthJson.stdout).apps === 6 && /shared-uid/.test(JSON.parse(healthJson.stdout).isolation), healthJson.stdout + healthJson.stderr);
  const statusText = cli(s.state, "status");
  check("status: a check mark header with the version, app count, listen address and uptime, then state and isolation blocks", statusText.status === 0 && /^✓ sproutd (unknown|\S+)   serving 6 apps on 127\.0\.0\.1:\d+ · up \d+ s$/m.test(statusText.stdout) && new RegExp(`^  state      ${s.state.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m").test(statusText.stdout) && /^  isolation  shared user, open mode \(not running: .*\)$/m.test(statusText.stdout), statusText.stdout + statusText.stderr);
  const statusJson = cli(s.state, "status", "--json");
  const statusDoc = (() => { try { return JSON.parse(statusJson.stdout); } catch { return null; } })();
  check("status --json: the old /status JSON document", statusJson.status === 0 && statusDoc?.ok === true && statusDoc.listen === `127.0.0.1:${s.port}` && statusDoc.apps === 6 && typeof statusDoc.isolation === "string", statusJson.stdout.slice(0, 300));
  // `list` is a short table: APP, STATE, PID and MEMORY (PSS in MiB, empty while asleep) and one total line; the version and the hostnames and `ok N` are behind --verbose,
  // and --json has every field. An app may be awake or asleep here (the reap delay is short), so every row is checked against its own state.
  const parseList = (out: string) => { const lines = out.split("\n").filter(Boolean); return { header: lines[0] ?? "", total: lines[lines.length - 1] ?? "", rows: lines.slice(1, -1).map((l) => l.trim().split(/\s+/)) }; };
  const rowOk = (w: string[]) => (w[1] === "asleep" && w.length === 2) || (w[1] === "awake" && w.length === 5 && /^\d+$/.test(w[2]!) && /^\d+\.\d$/.test(w[3]!) && w[4] === "MiB");
  const list = cli(s.state, "list");
  const L = parseList(list.stdout);
  const awakeRows = L.rows.filter((w) => w[1] === "awake").length;
  check("list: a header, a row for each app (awake: pid and MiB; asleep: neither) and the total line", list.status === 0 && /^APP +STATE +PID +MEMORY$/.test(L.header) && L.rows.length === 6 && L.rows.every(rowOk) && L.rows.some((w) => w[0] === "hello") && new RegExp(`^total \\(sproutd \\+ ${awakeRows} app${awakeRows === 1 ? "" : "s"} awake\\): \\d+\\.\\d MiB$`).test(L.total), list.stdout + list.stderr);
  check("list: no version, no hostname and no `ok N` line by default", !/hello\.test|[0-9a-f]{16}/.test(list.stdout) && !/^ok /m.test(list.stdout), list.stdout);
  const vlist = cli(s.state, "list", "--verbose");
  const VL = vlist.stdout.split("\n").filter(Boolean);
  check("list --verbose: adds the version and the hostnames, and ends with `ok 6`", vlist.status === 0 && /^APP +STATE +PID +MEMORY +VERSION +PORT +HOSTS$/.test(VL[0] ?? "") && VL.some((l) => /^hello\s.*\b[0-9a-f]{16}\b.*hello\.test/.test(l)) && /^total \(sproutd \+ \d+ apps? awake\): /.test(VL[VL.length - 2] ?? "") && VL[VL.length - 1] === "ok 6", vlist.stdout);
  const evlist = spawnSync(sproutd, ["list", "--state", s.state], { encoding: "utf8", timeout: 20000, env: { ...process.env, SPROUTD_VERBOSE: "1" } });
  check("list: SPROUTD_VERBOSE=1 is --verbose", evlist.status === 0 && evlist.stdout.trimEnd().endsWith("ok 6") && evlist.stdout.includes("hello.test"), evlist.stdout);
  const jlist = cli(s.state, "list", "--json");
  let jdoc: any = null;
  try { jdoc = JSON.parse(jlist.stdout); } catch {}
  const helloJson = jdoc?.apps?.find((a: any) => a.id === "hello");
  check("list --json: one document with every app's id, state, pid, version, hosts and memory, and the totals", jlist.status === 0 && jdoc?.apps?.length === 6 && /^[0-9a-f]{16}$/.test(helloJson?.version) && helloJson.hosts.includes("hello.test") && jdoc.apps.every((a: any) => (a.state === "awake" ? a.pid > 0 && a.pss_kib > 0 : a.pid === null && a.pss_kib === null)) && jdoc.awake === jdoc.apps.filter((a: any) => a.state === "awake").length && jdoc.memory.launcher_pid > 0 && jdoc.memory.daemon_pid > 0 && jdoc.memory.launcher_pss_kib > 0 && jdoc.memory.daemon_pss_kib > 0 && jdoc.memory.pss_kib >= jdoc.memory.launcher_pss_kib + jdoc.memory.daemon_pss_kib, jlist.stdout.slice(0, 300));
  check("list with an unknown option prints the usage and exits 2", cli(s.state, "list", "--nope").status === 2);
  // An awake app shows its worker's pid and its memory, and the total counts the awake apps (a worker may be reaped between the request and the listing: try again).
  let woke: string[] | undefined, wokePid = "", wokeTotal = "";
  for (let i = 0; i < 6 && !woke; i++) {
    wokePid = (await g("hello.test", "/pid")).body;
    const l = parseList(cli(s.state, "list").stdout);
    woke = l.rows.find((w) => w[0] === "hello" && w[1] === "awake");
    wokeTotal = l.total;
  }
  check("list: an app that answered is awake with its worker's pid and a MiB figure, and the total counts at least it", !!woke && woke[2] === wokePid && Number(woke[3]) > 0 && /^total \(sproutd \+ [1-9]\d* apps? awake\): [1-9]\d*(\.\d)? MiB$/.test(wokeTotal), `${woke?.join(" ")} / ${wokePid} / ${wokeTotal}`);
  const logs = cli(s.state, "logs", "hello", "5");
  const logsJson = cli(s.state, "logs", "hello", "5", "--json");
  check("logs answers for an app as text lines, and --json as the JSON array", logs.status === 0 && !logs.stdout.startsWith("ok ") && logs.stdout !== "ok []\n" && logsJson.status === 0 && Array.isArray(JSON.parse(logsJson.stdout)), logs.stdout + logs.stderr + logsJson.stdout);

  // ---- 2b. the operator API: a token, and the minimal routes ----
  const token = tokenOf(s.state);
  check("the admin token is 64 hex characters in a 0600 file, and is not in the output", /^[0-9a-f]{64}$/.test(token) && mode(join(s.state, "admin.token")) === 0o600 && !s.stderr().includes(token), `${token.length} ${mode(join(s.state, "admin.token")).toString(8)}`);
  check("no token: 401 with a Bearer challenge", (await api(s.state, "GET", "/status", null)).status === 401);
  check("a wrong token: 401", (await api(s.state, "GET", "/status", "0".repeat(64))).status === 401 && (await api(s.state, "GET", "/apps", token.slice(0, 63))).status === 401);
  const status = await api(s.state, "GET", "/status");
  check("GET /status: pid, listen, isolation, the apps", status.status === 200 && status.json?.ok === true && status.json.apps === 6 && status.json.listen === `127.0.0.1:${s.port}` && /shared-uid/.test(status.json.isolation) && status.json.pid > 0 && status.json.daemon > 0, status.text);
  const appsList = await api(s.state, "GET", "/apps");
  const helloRow = appsList.json?.find((a: any) => a.id === "hello");
  check("GET /apps: each app's state, version and hosts", appsList.status === 200 && Array.isArray(appsList.json) && appsList.json.length === 6 && helloRow?.hosts.includes("hello.test") && /^[0-9a-f]{16}$/.test(helloRow?.version), appsList.text.slice(0, 300));
  const apiLogs = await api(s.state, "GET", "/logs/hello?lines=5");
  check("GET /logs/ID: a JSON array", apiLogs.status === 200 && Array.isArray(apiLogs.json), apiLogs.text.slice(0, 200));
  check("an unknown app is 404, a malformed id 400, lines out of range 400", (await api(s.state, "GET", "/logs/nope")).status === 404 && (await api(s.state, "GET", "/logs/a%20b")).status === 400 && (await api(s.state, "GET", "/logs/hello?lines=5000")).status === 400);
  check("an unknown route is 404, a wrong method 405", (await api(s.state, "GET", "/nope")).status === 404 && (await api(s.state, "POST", "/status")).status === 405 && (await api(s.state, "GET", "/reload")).status === 405);
  const rawDaemon = join(s.state, "daemon.sock");
  check("the daemon's own admin socket is a separate 0600 socket in the same 0700 directory", rawDaemon !== apiSock(s.state) && existsSync(rawDaemon) && mode(rawDaemon) === 0o600 && mode(resolve(rawDaemon, "..")) === 0o700, rawDaemon);
  // /tail streams the app's events until the client closes.
  {
    const ac = new AbortController();
    const r = await fetch("http://sproutd/tail/hello", { unix: apiSock(s.state), headers: { Authorization: `Bearer ${token}` }, signal: ac.signal } as RequestInit);
    const reader = r.body!.getReader();
    await sleep(300);
    await g("hello.test", "/pid");
    let got = "";
    const end = Date.now() + 8000;
    while (Date.now() < end && !got.includes("\n")) { const c = await Promise.race([reader.read(), sleep(1000).then(() => null)]); if (c && c.value) got += new TextDecoder().decode(c.value); if (c && c.done) break; }
    ac.abort();
    check("GET /tail/ID streams JSON lines as requests happen", r.status === 200 && got.includes("{") , got.slice(0, 200));
  }
  check("tail of an unknown app is 404", (await api(s.state, "GET", "/tail/nope")).status === 404);
  const cliNoToken = spawnSync(sproutd, ["list", "--state", s.state], { encoding: "utf8", timeout: 20000, env: { PATH: process.env.PATH ?? "" } });
  check("the CLI uses the token file: list works, and `token` prints the path, not the token", cliNoToken.status === 0 && spawnSync(sproutd, ["token", "--state", s.state], { encoding: "utf8" }).stdout.trim() === join(s.state, "admin.token"));

  // ---- 3. what a worker really has: rlimits, a runaway allocation, the CPU budget ----
  const limits = (await g("hello.test", "/limits")).body;
  const m = /data=(\d+)\/(\d+) nofile=(\d+) cpu=(\d+)/.exec(limits);
  check("a worker has a data limit (soft = hard), 1024 descriptors and a CPU backstop", !!m && m[1] === m[2] && Number(m[1]) < 4e9 && m[3] === "1024" && Number(m[4]) === 21600, limits);
  check("a normal allocation is fine", (await g("hello.test", "/mem?mb=8")).body === "allocated 8");
  const pidBefore = (await g("hello.test", "/pid")).body;
  const hog = await g("hello.test", "/mem?mb=3000");
  check("a runaway allocation is refused by the data limit, and the worker lives", hog.body === "enomem 3000" && (await g("hello.test", "/pid")).body === pidBefore, hog.body);
  const spin = await get(s.port, "hello.test", "/spin", "127.0.0.1", 20000);
  check("a request over the CPU budget (300 ms) ends alone", spin.status >= 500 || spin.status === 0, `${spin.status} ${spin.body}`);
  check("the app answers again after its worker was stopped", await until("recovered", async () => (await g("hello.test")).body === "hello v1", 10000));
  check("another app was not touched", (await g("blog.test")).body === "blog v1");

  // ---- 4. sleeping apps ----
  const awake = () => JSON.parse(cli(s.state, "health", "--json").stdout).awake as number;
  check("idle apps go to sleep (reap-ms 1500)", await until("asleep", () => awake() === 0, 15000), `awake=${awake()}`);
  check("a sleeping app wakes on its first request", (await g("hello.test")).body === "hello v1" && awake() >= 1);

  // ---- 5. hot deploys under load ----
  const seen: { status: number; body: string; at: number; client: number }[] = [];
  let stop = false;
  const client = async (n: number) => { while (!stop) { const r = await g("hello.test"); seen.push({ ...r, at: Date.now(), client: n }); } };
  const clients = Array.from({ length: 8 }, (_, n) => client(n));
  await sleep(300);
  const versions = 20;
  for (let v = 2; v <= versions + 1; v++) { drop(apps, "hello", `hello v${v}`); await sleep(250); }
  const last = `hello v${versions + 1}`;
  const landed = await until("last version served", async () => (await g("hello.test")).body === last, 15000);
  stop = true;
  await Promise.all(clients);
  const bad = seen.filter((r) => r.status !== 200 || !/^hello v\d+$/.test(r.body));
  check(`hot deploy: ${versions} deploys under 8 clients, ${seen.length} requests, none failed`, bad.length === 0 && seen.length > 200 && landed, `${bad.length} failed of ${seen.length}: ${JSON.stringify(bad.slice(0, 3))}`);
  let backwards = 0;
  for (let n = 0; n < 8; n++) { let top = 0; for (const r of seen.filter((x) => x.client === n)) { const v = Number(/v(\d+)/.exec(r.body)?.[1] ?? 0); if (v < top) backwards++; top = Math.max(top, v); } }
  check("a client never sees an older version after a newer one", backwards === 0, `${backwards} went back`);
  const deployed = (s.stderr().match(/redeployed hello /g) ?? []).length;
  check(`deploys faster than the scan are coalesced (${deployed} deploys for ${versions} drops), and none was refused`, deployed >= 3 && deployed <= versions && !/deploy of .* refused/.test(s.stderr()), s.stderr().split("\n").filter((l) => /refused|failed/.test(l)).slice(0, 4).join("|"));
  // A folder swap: the old folder renamed away and the new one in, under load (the grace period keeps the app for the gap).
  stop = false;
  seen.length = 0;
  const clients2 = Array.from({ length: 6 }, (_, n) => client(n));
  await sleep(200);
  for (let v = 1; v <= 5; v++) {
    const fresh = join(scratch, `fresh-${v}`);
    app(fresh, "x", `blog swap ${v}`, `{"name": "blog", "routes": ["blog.test/*"], "workers_dev": true}`);
    renameSync(join(apps, "blog"), join(scratch, `old-blog-${v}`));
    renameSync(join(fresh, "x"), join(apps, "blog"));
    await sleep(400);
  }
  stop = true;
  await Promise.all(clients2);
  // The scan that picks up the last swap runs after the clients stop on a slow machine: wait for it, a request that failed is what counts.
  const swapLanded = await until("last swap served", async () => (await g("blog.test")).body === "blog swap 5", 10000);
  check("a folder swap (old renamed away, new renamed in) loses no app", swapLanded && seen.every((r) => r.status === 200), `${(await g("blog.test")).body}; ${seen.filter((r) => r.status !== 200).length} bad`);
  // A symlink swap, the atomic way to point an app at a release.
  mkdirSync(join(scratch, "releases/r1"), { recursive: true });
  mkdirSync(join(scratch, "releases/r2"), { recursive: true });
  writeFileSync(join(scratch, "releases/r1/module.so"), "plain r1\n");
  writeFileSync(join(scratch, "releases/r2/module.so"), "plain r2\n");
  rmSync(join(apps, "plain"), { recursive: true });
  symlinkSync(join(scratch, "releases/r1"), join(apps, "plain"));
  check("an app that is a symlink to a release folder is served", await until("r1", async () => (await g("plain.localhost")).body === "plain r1", 10000));
  symlinkSync(join(scratch, "releases/r2"), join(apps, ".plain.next"));
  renameSync(join(apps, ".plain.next"), join(apps, "plain"));
  check("swapping the symlink deploys the new release", await until("r2", async () => (await g("plain.localhost")).body === "plain r2", 10000));

  // ---- 6. an app added, and removed, while serving ----
  app(apps, "late", "late v1", `{"name": "late", "routes": ["late.test/*"], "workers_dev": false}`);
  check("an app added to the folder is served", await until("late", async () => (await g("late.test")).body === "late v1", 10000));
  writeFileSync(join(apps, "late", "wrangler.jsonc"), `{"name": "late", "routes": ["later.test/*"], "workers_dev": false}`);
  check("a changed route moves the app to its new hostname", await until("moved", async () => (await g("later.test")).body === "late v1" && (await g("late.test")).status === 404, 10000));
  rmSync(join(apps, "late"), { recursive: true });
  check("a removed folder is removed after the grace period, not at once", (await g("later.test")).body === "late v1" && (await until("gone", async () => (await g("later.test")).status === 404, 15000)));
  check("removing an app keeps its data directory", existsSync(join(s.state, "data")) && readdirSync(join(s.state, "data")).some((n) => n === "late"), readdirSync(join(s.state, "data")).join(","));
  // An app whose wrangler `name` differs from its folder is kept while rebuilding (module.so removed past the grace period).
  app(apps, "web", "shop v1", `{"name": "shop"}`);
  check("an app whose wrangler name differs from its folder is served", await until("shop v1", async () => (await g("shop.localhost")).body === "shop v1", 10000));
  rmSync(join(apps, "web", "module.so"));
  await sleep(3000);  // past --remove-grace-ms (1500 ms)
  const shopApps = (await api(s.state, "GET", "/apps")).json as { id: string }[] | null;
  check("rebuilding an app whose wrangler name differs from its folder does not remove it past the grace period", Array.isArray(shopApps) && shopApps.some((a) => a.id === "shop") && (await g("shop.localhost")).body === "shop v1" && !s.stderr().includes("removed shop"), s.stderr().split("\n").filter((l) => l.includes("shop")).slice(-3).join("|"));
  drop(apps, "web", "shop v2");
  check("the rebuilt app serves the new module when module.so returns", await until("shop v2", async () => (await g("shop.localhost")).body === "shop v2", 10000));

  // ---- 7. bound to localhost by default ----
  const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
  if (lan) check("by default the port is not reachable on a non-loopback address", (await get(s.port, "hello.test", "/", lan, 3000)).status === 0);
  else console.log("SKIP localhost-only: no non-loopback address on this machine");
  const code = await s.stop();
  check("SIGTERM stops serve cleanly and takes the daemon with it", code === 0 && !existsSync(sock), `exit ${code}`);
  check("the state directory is private", (mode(s.state) & 0o077) === 0, mode(s.state).toString(8));
} finally {
  await s.stop().catch(() => 0);
}

// ---- 7b. a wrangler.toml project: the daemon reads the JSON copy `sproutd build` writes beside the module ----
{
  const tomlRoot = join(scratch, "apps-toml");
  // The build's layout for a project: the module and the JSON copy in .sproutboat/build/sproutd, the user's own file in the project.
  const tomlApp = (folder: string, text: string, sourceFiles: Record<string, string>, copy?: string) => {
    const dir = join(tomlRoot, folder);
    mkdirSync(join(dir, ".sproutboat/build/sproutd"), { recursive: true });
    writeFileSync(join(dir, ".sproutboat/build/sproutd/module.so"), text + "\n");
    if (copy !== undefined) writeFileSync(join(dir, ".sproutboat/build/sproutd/wrangler.jsonc"), copy);
    for (const [file, body] of Object.entries(sourceFiles)) writeFileSync(join(dir, file), body);
  };
  tomlApp("only", "only toml", { "wrangler.toml": 'name = "only"\nroutes = ["only.test/*"]\nworkers_dev = false\n' }, `{"name":"only","routes":["only.test/*"],"workers_dev":false}`);
  // Wrangler's order: wrangler.jsonc wins over wrangler.toml, and the JSON copy is not what the daemon reads then.
  tomlApp("both", "both jsonc", { "wrangler.toml": 'name = "both"\nroutes = ["toml.test/*"]\nworkers_dev = false\n', "wrangler.jsonc": `{"name":"both","routes":["jsonc.test/*"],"workers_dev":false}` }, `{"name":"both","routes":["toml.test/*"],"workers_dev":false}`);
  tomlApp("nocopy", "nocopy", { "wrangler.toml": 'name = "nocopy"\nroutes = ["nocopy.test/*"]\n' });
  const t = await serve([], tomlRoot);
  try {
    check("a wrangler.toml app is served with the routes of its JSON copy", (await get(t.port, "only.test", "/")).body === "only toml" && (await get(t.port, "only.localhost", "/")).status === 404, t.stderr().slice(0, 400));
    check("with a wrangler.jsonc beside it, the wrangler.jsonc is the config, not the wrangler.toml", (await get(t.port, "jsonc.test", "/")).body === "both jsonc" && (await get(t.port, "toml.test", "/")).status === 404, t.stderr().slice(0, 400));
    check("a wrangler.toml with no JSON copy is held, and the message says to run sproutd build", t.stderr().includes("nocopy/wrangler.toml: a wrangler.toml is served from the JSON copy") && (await get(t.port, "nocopy.test", "/")).status === 404, t.stderr().slice(0, 600));
  } finally { await t.stop(); }
}

// ---- 8. --listen widens; the pin refuses the open provider ----
{
  const wide = join(scratch, "apps-wide");
  app(wide, "hello", "hello wide", `{"name": "hello"}`);
  const w = await serve(["--wide"], wide);
  try {
    const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
    check("--listen 0.0.0.0 answers on the loopback address", (await get(w.port, "hello.localhost", "/")).body === "hello wide");
    if (lan) check("--listen 0.0.0.0 answers on the machine's other address", (await get(w.port, "hello.localhost", "/", lan, 3000)).body === "hello wide");
    check("a widened listener says what it means", w.stderr().includes("listening beyond this machine"), w.stderr().slice(0, 300));
  } finally { await w.stop(); }
  const pinned = spawnSync(sproutd, ["serve", wide, "--runtime", runtime, "--state", join(scratch, "state-pin"), "--listen", "127.0.0.1:0"], { encoding: "utf8", timeout: 30000, env: { PATH: process.env.PATH ?? "", SPROUTD_ISOLATION: "full" } });
  check("isolation pinned to full refuses to start with the open provider", pinned.status !== 0 && /pinned to full/.test(pinned.stderr) && /shared-uid/.test(pinned.stderr), `${pinned.status} ${pinned.stderr.slice(0, 400)}`);
}

// ---- 9. the daemon, directly: what the open provider refuses to be asked for ----
{
  const start = (lines: string[], env: Record<string, string> = {}) => {
    const state = join(scratch, `direct-${counter++}`);
    mkdirSync(state, { recursive: true });
    const conf = join(state, "c.conf");
    writeFileSync(conf, [`runtime ${runtime}`, `state ${join(state, "data")}`, "port 0", ...lines, `admin ${join(state, "a.sock")}`, ""].join("\n"));
    const r = spawnSync(join(dir, "native-host"), ["serve", conf], { encoding: "utf8", timeout: 20000, env: { ...process.env, ...env } });
    return { status: r.status, stderr: r.stderr };
  };
  const refuses = (words: string[]) => start(["sandbox open", ...words]);
  for (const [word, line] of [["uids", "uids 100000"], ["cgroup on", "cgroup on"], ["disk-quota", "disk-quota on"]] as const) {
    const r = refuses([line]);
    check(`the open provider refuses \`${word}\` instead of ignoring it`, r.status === 2 && r.stderr.includes(`\`${word}\` needs the hardened provider`), `${r.status} ${r.stderr.slice(0, 200)}`);
  }
  if (closedProvider) {
    const hardened = start(["rlimit-cpu 100"]);
    check("the hardened provider (the default) refuses the open provider's words", hardened.status === 2 && /words of the open provider/.test(hardened.stderr), `${hardened.status} ${hardened.stderr.slice(0, 200)}`);
  } else {
    missingClosed("src/sandbox-hardened.h", "the hardened provider check");
    // 190 F2: the three shapes a production host runs are refused at startup with exit 2 instead of serving unconfined: an explicit
    // `sandbox hardened`, the production units' SPROUTD_ISOLATION=full, and the Cloud config's `uids` with no `sandbox` line.
    const explicit = start(["sandbox hardened"]);
    check("the open build refuses `sandbox hardened` at startup (exit 2)", explicit.status === 2 && /needs the closed provider/.test(explicit.stderr), `${explicit.status} ${explicit.stderr.slice(0, 300)}`);
    const pinned = start([], { SPROUTD_ISOLATION: "full" });
    check("the open build refuses SPROUTD_ISOLATION=full at startup (exit 2)", pinned.status === 2 && /pinned to full/.test(pinned.stderr) && /shared-uid/.test(pinned.stderr), `${pinned.status} ${pinned.stderr.slice(0, 300)}`);
    const uids = start(["uids 100000"]);
    check("the open build refuses `uids` with no `sandbox` line at startup (exit 2)", uids.status === 2 && uids.stderr.includes("`uids` needs the hardened provider"), `${uids.status} ${uids.stderr.slice(0, 300)}`);
  }
}

// ---- 10. the environment: vars, .dev.vars, secrets.env, and build.json ----
{
  const envs = join(scratch, "apps-env");
  app(envs, "envapp", "env v1", `{"name":"envapp","vars":{"GREETING":"hi","COUNT":3,"FROM_FILE":"file"},"kv_namespaces":[{"binding":"NEWKV","id":"x"}]}`);
  const dir = join(envs, "envapp");
  writeFileSync(join(dir, ".dev.vars"), "# local\nGREETING=\"from dev vars\"\nTOKEN=abc123\nexport OTHER = 'q uo\\n'\n");
  writeFileSync(join(dir, "secrets.env"), "PLAIN=s3cret=with=equals\n");
  const buildJson = { schema: 1, bindings: { kv: [], d1: [], r2: [], queues: [], durableObjects: [], services: [] }, vars: { env: ["GREETING", "FROM_FILE"], baked: { COUNT: 3 } } };
  writeFileSync(join(dir, "build.json"), JSON.stringify(buildJson));
  const stateDir = join(scratch, "state-env");
  let e = await serve(["--reap-ms", "1500", "--rescan-ms", "200", "--remove-grace-ms", "1000"], envs, {}, stateDir);
  try {
    const val = async (name: string) => (await get(e.port, "envapp.localhost", `/env?name=${name}`)).body;
    check("a wrangler var reaches the app's environment", (await val("FROM_FILE")) === "file", await val("FROM_FILE"));
    check(".dev.vars beats the file's var; a double-quoted value, export and a single-quoted literal read as dotenv does", (await val("GREETING")) === "from dev vars" && (await val("TOKEN")) === "abc123" && (await val("OTHER")) === "q uo\\n", `${await val("GREETING")}|${await val("TOKEN")}|${await val("OTHER")}`);
    check("secrets.env (the daemon's format) adds its own", (await val("PLAIN")) === "s3cret=with=equals");
    check("a var that is not a string is not put in the environment (it is compiled in)", (await val("COUNT")) === "(unset)");
    check("a binding in the file that the build lacks is said (a rebuild adds it)", e.stderr().includes("KV binding NEWKV is in the wrangler file but the module was built without it"), e.stderr().slice(0, 600));
    const staged = readdirSync(join(stateDir, "mods")).filter((n) => n.endsWith(".secrets"));
    check("the staged environment is a 0600 file in the private mods directory", staged.length === 1 && (lstatSync(join(stateDir, "mods", staged[0]!)).mode & 0o777) === 0o600 && (lstatSync(join(stateDir, "mods")).mode & 0o777) === 0o700, staged.join(","));
    check("the values are not in serve's output", !e.stderr().includes("abc123") && !e.stderr().includes("s3cret"));
    const versionBefore = (await api(stateDir, "GET", "/apps")).json[0].version;
    // A var changed in the file: a deploy of the same module with the new environment, no new module.
    writeFileSync(join(dir, "wrangler.jsonc"), `{"name":"envapp","vars":{"GREETING":"hi","COUNT":3,"FROM_FILE":"changed"},"kv_namespaces":[{"binding":"NEWKV","id":"x"}]}`);
    check("a var changed in wrangler.jsonc is live without a new module", await until("var", async () => (await val("FROM_FILE")) === "changed", 15000) && (await api(stateDir, "GET", "/apps")).json[0].version === versionBefore && e.stderr().includes("redeployed (environment changed) envapp"), e.stderr().split("\n").slice(-4).join("|"));
    // .dev.vars removed: the file's own var shows again, the secret is gone.
    rmSync(join(dir, ".dev.vars"));
    check("removing .dev.vars restores the file's var and drops its secrets", await until("devvars", async () => (await val("GREETING")) === "hi" && (await val("TOKEN")) === "(unset)", 15000));
    // The app sleeps and wakes: its staged environment is still there (it is not pruned with old versions).
    const awakeNow = async () => (await api(stateDir, "GET", "/status")).json.awake;
    check("the app goes to sleep and wakes with its environment", (await until("asleep", async () => (await awakeNow()) === 0, 15000)) && (await val("FROM_FILE")) === "changed" && (await val("PLAIN")) === "s3cret=with=equals");
    // POST /reload deploys now (it trusts the files: no wait for two equal scans).
    writeFileSync(join(dir, ".dev.vars"), "TOKEN=second\n");
    const reloaded = await api(stateDir, "POST", "/reload");
    check("POST /reload deploys what changed before it answers", reloaded.status === 200 && reloaded.json?.ok === true && (await val("TOKEN")) === "second", reloaded.text);
    // A malformed secrets.env is a problem for that app only, said, and the old environment keeps serving.
    writeFileSync(join(dir, "secrets.env"), "not a pair\n");
    await sleep(3500);  // past the removal grace (1 s): a broken edit must not remove the app
    check("a malformed secrets.env is refused and said, and the last good version keeps serving (the app is not removed)", e.stderr().includes("secrets.env: a line that is not NAME=VALUE") && (await val("TOKEN")) === "second" && !e.stderr().includes("removed envapp"), e.stderr().split("\n").slice(-3).join("|"));
    writeFileSync(join(dir, "secrets.env"), "PLAIN=again\n");
    const tokenBefore = tokenOf(stateDir);
    await e.stop();
    e = await serve(["--reap-ms", "1500", "--rescan-ms", "200", "--remove-grace-ms", "1000"], envs, {}, stateDir);
    check("a restart keeps the token and the environment", tokenOf(stateDir) === tokenBefore && (await get(e.port, "envapp.localhost", "/env?name=PLAIN")).body === "again" && (await get(e.port, "envapp.localhost", "/env?name=TOKEN")).body === "second");
    check("the old token still opens the API after the restart", (await api(stateDir, "GET", "/status", tokenBefore)).status === 200);
    // A second serve on the same state is refused.
    const second = spawnSync(sproutd, ["serve", envs, "--runtime", runtime, "--state", stateDir, "--listen", "127.0.0.1:0"], { encoding: "utf8", timeout: 30000, env: { PATH: process.env.PATH ?? "" } });
    check("a second serve on the same state is refused", second.status !== 0 && /already answers/.test(second.stderr), second.stderr.slice(0, 200));
  } finally { await e.stop().catch(() => 0); }
}

// ---- 11. the workerd-shaped front door: help, fields, --experimental, aliases, default state, /ready and the polite stop ----
{
  // Exactly these arguments (no --listen, no --state added) and --verbose; waits for "admin API" in stderr.
  const spawnServe = async (argv: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) => {
    const child = Bun.spawn([sproutd, "serve", "--verbose", ...argv], { stdout: "ignore", stderr: "pipe", cwd: opts.cwd, env: { PATH: process.env.PATH ?? "", ...(opts.env ?? {}) } });
    let text = "";
    (async () => { const reader = child.stderr.getReader(); for (;;) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value); } })();
    const up = await until("serving", () => text.includes("admin API") || child.exitCode !== null, 30000);
    return { child, up: up && child.exitCode === null, stderr: () => text };
  };
  const freePort = () => 20000 + Math.floor(Math.random() * 12000);
  const help = spawnSync(sproutd, ["serve", "-h"], { encoding: "utf8", timeout: 20000 });
  const helpAll = spawnSync(sproutd, ["serve", "--help"], { encoding: "utf8", timeout: 20000 }).stdout === help.stdout && spawnSync(sproutd, ["-h"], { encoding: "utf8", timeout: 20000 }).stdout === help.stdout;
  const fieldsInHelp = ["Static assets", "kv_namespaces", "d1_databases", "r2_buckets", "durable_objects", "queues", "triggers", "compatibility_date", "observability", "assets", "workflows", "services", "analytics_engine_datasets"];
  check("serve -h (and --help, and sproutd -h) prints the options, readiness and stopping, every wrangler field and the caveats, and exits 0", help.status === 0 && helpAll && fieldsInHelp.every((n) => help.stdout.includes(n)) && ["--experimental", "--socket-addr", "--data-dir", "--shutdown-delay-ms", "GET /ready", "SIGTERM", "Binding caveats", "any other field is an error"].every((n) => help.stdout.includes(n)), help.stdout.slice(0, 300) + help.stderr);
  check("serve -h does not need a TARGET or a runtime, and writes nothing to stderr", help.stderr === "");

  const root = join(scratch, "apps-f");
  app(root, "good", "good v1", `{"name": "good", "compatibility_date": "2026-11-18", "observability": {"enabled": true}}`);
  app(root, "typo", "typo v1", `{"name": "typo", "compatability_date": "2026-11-18"}`);
  app(root, "linked", "linked v1", `{"name": "linked", "services": [{"binding": "GOOD", "service": "good"}]}`);
  app(root, "unk", "unk v1", `{"name": "unk", "frobnicate": true}`);
  let f1 = await spawnServe([root, "--runtime", runtime, "--state", join(scratch, "state-f1"), "-s", "http=127.0.0.1:" + freePort(), "--shutdown-delay-ms", "0"]);
  try {
    check("-s http=ADDR serves (the workerd spelling)", f1.up && /serving \d+ app\(s\) on http:\/\/127\.0\.0\.1:\d+/.test(f1.stderr()), f1.stderr().slice(0, 300));
    const port = Number(/on http:\/\/127\.0\.0\.1:(\d+)/.exec(f1.stderr())?.[1]);
    check("an unknown wrangler field is an error that names the field and the likely one", f1.stderr().includes('unknown field "compatability_date" (did you mean "compatibility_date"?)') && f1.stderr().includes('unknown field "frobnicate"'), f1.stderr().slice(0, 600));
    check("an app with an unknown field is not served; one with only known fields is", (await get(port, "typo.localhost", "/")).status === 404 && (await get(port, "unk.localhost", "/")).status === 404 && (await get(port, "good.localhost", "/")).body === "good v1");
    check("a partly served field (services) is refused without --experimental, naming the flag", f1.stderr().includes("`services` is only partly served") && f1.stderr().includes("--experimental") && (await get(port, "linked.localhost", "/")).status === 404, f1.stderr().slice(0, 600));
  } finally { f1.child.kill("SIGTERM"); await f1.child.exited; }
  let f2 = await spawnServe([root, "--runtime", runtime, "--data-dir", join(scratch, "state-f2"), "--experimental", "-w", "--listen", "127.0.0.1:" + freePort(), "--shutdown-delay-ms", "0"]);
  try {
    const port = Number(/on http:\/\/127\.0\.0\.1:(\d+)/.exec(f2.stderr())?.[1]);
    check("--experimental serves the partly served field; --data-dir is --state; -w is accepted", f2.up && (await get(port, "linked.localhost", "/")).body === "linked v1" && existsSync(join(scratch, "state-f2", "admin.token")), f2.stderr().slice(0, 400));
  } finally { f2.child.kill("SIGTERM"); await f2.child.exited; }
  const badAlias = spawnSync(sproutd, ["serve", root, "-s", "tcp=127.0.0.1:1"], { encoding: "utf8", timeout: 20000 });
  const badAddr = spawnSync(sproutd, ["serve", root, "-s", "http=not-an-ip:80"], { encoding: "utf8", timeout: 20000 });
  check("-s with another socket name, or an address that is not an IP, is a usage error that says so", badAlias.status === 2 && badAlias.stderr.includes("http=ADDR") && badAddr.status === 2 && badAddr.stderr.includes("not an IP address"), badAlias.stderr + badAddr.stderr);

  // The default state directory: PROJECT/.wrangler/state/sproutd, found again by the small commands run in PROJECT.
  const proj = join(scratch, "proj");
  app(proj, "one", "proj v1", `{"name": "one", "workers_dev": true}`);
  rmSync(join(proj, "one", "wrangler.jsonc"));
  writeFileSync(join(proj, "wrangler.jsonc"), `{"name": "one"}`);
  writeFileSync(join(proj, "module.so"), "proj v1\n");
  rmSync(join(proj, "one"), { recursive: true });
  const f3 = await spawnServe([join(proj, "wrangler.jsonc"), "--runtime", runtime, "--listen", "127.0.0.1:" + freePort(), "--shutdown-delay-ms", "0"]);
  try {
    const dflt = join(proj, ".wrangler/state/sproutd");
    const inCwd = spawnSync(sproutd, ["health"], { encoding: "utf8", timeout: 20000, cwd: proj });
    check("the default state is PROJECT/.wrangler/state/sproutd (0700), and 'sproutd health' in PROJECT finds it", f3.up && existsSync(join(dflt, "admin.token")) && (lstatSync(dflt).mode & 0o077) === 0 && inCwd.status === 0 && /^✓ healthy\s+/m.test(inCwd.stdout), f3.stderr().slice(0, 300) + inCwd.stdout + inCwd.stderr);
    check("no .sproutd is made beside it", !existsSync(join(proj, ".sproutd")));
  } finally { f3.child.kill("SIGTERM"); await f3.child.exited; }
  const old = join(scratch, "oldproj");
  app(old, "x", "old v1");
  rmSync(join(old, "x"), { recursive: true });
  mkdirSync(join(old, ".sproutd"), { recursive: true });
  writeFileSync(join(old, "module.so"), "old v1\n");
  const f4 = await spawnServe([old, "--runtime", runtime, "--listen", "127.0.0.1:" + freePort(), "--shutdown-delay-ms", "0"]);
  try {
    check("an existing PROJECT/.sproutd is kept (its data is the apps' data) and the move is suggested", f4.up && existsSync(join(old, ".sproutd/admin.token")) && !existsSync(join(old, ".wrangler")) && f4.stderr().includes("from an earlier sproutd"), f4.stderr().slice(0, 400));
    const inCwd = spawnSync(sproutd, ["health"], { encoding: "utf8", timeout: 20000, cwd: old });
    check("and the small commands in PROJECT find that one", inCwd.status === 0 && /^✓ healthy\s+/m.test(inCwd.stdout), inCwd.stdout + inCwd.stderr);
  } finally { f4.child.kill("SIGTERM"); await f4.child.exited; }

  // /ready and the polite stop. The probe carries an IP as its Host, which no app route claims.
  const probe = (port: number, path = "/ready", method = "GET") => new Promise<{ status: number; body: string }>((done) => {
    const r = http.request({ host: "127.0.0.1", port, path, method, agent: false, timeout: 3000 }, (res) => { let body = ""; res.on("data", (d) => (body += d)); res.on("end", () => done({ status: res.statusCode ?? 0, body })); });
    r.on("timeout", () => { r.destroy(); done({ status: 0, body: "timeout" }); });
    r.on("error", (e) => done({ status: 0, body: String(e.message) }));
    r.end();
  });
  const rd = join(scratch, "apps-ready");
  app(rd, "web", "web v1", `{"name": "web"}`);
  // 11a. SIGTERM: /ready 503 at once, the app still answers for the delay, then the drain and exit. A second SIGTERM skips the rest of the delay.
  {
    const port = freePort();
    const r1 = await spawnServe([rd, "--runtime", runtime, "--state", join(scratch, "state-r1"), "--listen", "127.0.0.1:" + port, "--shutdown-delay-ms", "3000"]);
    try {
      const before = await probe(port);
      const head = await probe(port, "/ready", "HEAD");
      const post = await probe(port, "/ready", "POST");
      check("GET /ready is 200 'ok' while serving (HEAD too); a POST is not it", r1.up && before.status === 200 && before.body === "ok\n" && head.status === 200 && post.status !== 200, JSON.stringify([before, head, post]));
      check("an app's own /ready is the app's: the probe answers only for a Host no route claims", (await get(port, "web.localhost", "/ready")).body === "web v1");
      const t0 = Date.now();
      process.kill(r1.child.pid, "SIGTERM");
      const at503 = await until("503", async () => (await probe(port)).status === 503, 2000);
      const draining = await probe(port);
      check("from the first SIGTERM /ready is 503 'draining'", at503 && draining.status === 503 && draining.body === "draining\n", JSON.stringify(draining));
      const during = await get(port, "web.localhost", "/");
      check("and the app keeps answering during the delay", during.status === 200 && during.body === "web v1", JSON.stringify(during));
      check("serve says what it is doing", r1.stderr().includes("stopping: serving 3000 ms more"), r1.stderr().slice(-300));
      const code = await Promise.race([r1.child.exited, sleep(15000).then(() => -1)]);
      const took = Date.now() - t0;
      check("it exits after the delay (3 s), cleanly", code === 0 && took >= 2800 && took < 12000, `exit ${code} after ${took} ms`);
      check("and has stopped listening", (await probe(port)).status === 0);
    } finally { try { r1.child.kill("SIGKILL"); } catch {} }
  }
  {
    const port = freePort();
    const r2 = await spawnServe([rd, "--runtime", runtime, "--state", join(scratch, "state-r2"), "--listen", "127.0.0.1:" + port, "--shutdown-delay-ms", "60000"]);
    try {
      process.kill(r2.child.pid, "SIGTERM");
      await until("503", async () => (await probe(port)).status === 503, 2000);
      await sleep(1200);
      const stillUp = (await get(port, "web.localhost", "/")).status === 200 && r2.child.exitCode === null;
      const t0 = Date.now();
      process.kill(r2.child.pid, "SIGTERM");
      const code = await Promise.race([r2.child.exited, sleep(15000).then(() => -1)]);
      check("a second SIGTERM skips the rest of a 60 s delay and drains at once", stillUp && code === 0 && Date.now() - t0 < 8000, `still up ${stillUp}, exit ${code} after ${Date.now() - t0} ms`);
    } finally { try { r2.child.kill("SIGKILL"); } catch {} }
  }
  {
    const port = freePort();
    const r3 = await spawnServe([rd, "--runtime", runtime, "--state", join(scratch, "state-r3"), "--listen", "127.0.0.1:" + port, "--shutdown-delay-ms", "60000"]);
    try {
      const t0 = Date.now();
      process.kill(r3.child.pid, "SIGINT");
      const code = await Promise.race([r3.child.exited, sleep(15000).then(() => -1)]);
      check("SIGINT has no delay: it drains at once even with a 60 s delay set", code === 0 && Date.now() - t0 < 8000, `exit ${code} after ${Date.now() - t0} ms`);
    } finally { try { r3.child.kill("SIGKILL"); } catch {} }
  }
  {
    const port = freePort();
    const r4 = await spawnServe([rd, "--runtime", runtime, "--state", join(scratch, "state-r4"), "--listen", "127.0.0.1:" + port, "--shutdown-delay-ms", "0"]);
    try {
      const t0 = Date.now();
      process.kill(r4.child.pid, "SIGTERM");
      const code = await Promise.race([r4.child.exited, sleep(15000).then(() => -1)]);
      check("--shutdown-delay-ms 0 is the old behaviour: SIGTERM drains at once", code === 0 && Date.now() - t0 < 8000 && !r4.stderr().includes("serving 0 ms more"), `exit ${code} after ${Date.now() - t0} ms`);
    } finally { try { r4.child.kill("SIGKILL"); } catch {} }
    const envDelay = await spawnServe([rd, "--runtime", runtime, "--state", join(scratch, "state-r5"), "--listen", "127.0.0.1:" + freePort()], { env: { SPROUTD_SHUTDOWN_DELAY_MS: "1500" } });
    try {
      process.kill(envDelay.child.pid, "SIGTERM");
      await sleep(300);
      check("SPROUTD_SHUTDOWN_DELAY_MS sets the default delay", envDelay.stderr().includes("stopping: serving 1500 ms more"), envDelay.stderr().slice(-200));
      await envDelay.child.exited;
    } finally { try { envDelay.child.kill("SIGKILL"); } catch {} }
    const badDelay = spawnSync(sproutd, ["serve", rd, "--shutdown-delay-ms", "999999"], { encoding: "utf8", timeout: 20000 });
    check("a shutdown delay out of range is a usage error", badDelay.status === 2 && badDelay.stderr.includes("--shutdown-delay-ms needs a number"), badDelay.stderr);
    // The limit ranges are the daemon's (src/limit-ranges.h): one below and one above each range is a usage error that names the flag, the value and the range. The two
    // ends get past the options; --runtime points at a folder with no runtime, so a start that gets past them stops there with its own message, before it listens.
    for (const [flag, lo, hi] of [["--cpu-ms", 10, 600000], ["--wall-ms", 100, 600000], ["--memory-mb", 8, 4096]] as const) {
      for (const bad of [lo - 1, hi + 1]) {
        const r = spawnSync(sproutd, ["serve", rd, flag, String(bad)], { encoding: "utf8", timeout: 20000 });
        check(`${flag} ${bad} is refused, naming the flag, the value and the range`, r.status === 2 && r.stderr.includes(`${flag} needs a number from ${lo} to ${hi}, got "${bad}"`), r.stderr);
      }
      for (const ok of [lo, hi]) {
        const r = spawnSync(sproutd, ["serve", rd, flag, String(ok), "--runtime", join(scratch, "no-runtime")], { encoding: "utf8", timeout: 20000 });
        check(`${flag} ${ok} gets past the options`, r.status === 2 && r.stderr.includes("has no module-a.so") && !r.stderr.includes("needs a number"), r.stderr);
      }
    }
  }
}

// ---- 12. static assets: the frontend answers from the app's directory before the worker ----
{
  const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // One request with exactly this request line (no client normalisation of ".." or "//"), the answer's status, headers and body.
  const raw = (port: number, line: string, extra: Record<string, string> = {}, host = "site.localhost") => new Promise<{ status: number; headers: Record<string, string>; body: Buffer }>((done) => {
    const sock = net.connect(port, "127.0.0.1");
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => { sock.destroy(); finish(); }, 8000);
    let finished = false;
    function finish() {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      const all = Buffer.concat(chunks);
      const end = all.indexOf("\r\n\r\n");
      const head = (end < 0 ? all : all.subarray(0, end)).toString("latin1").split("\r\n");
      const headers: Record<string, string> = {};
      for (const h of head.slice(1)) { const i = h.indexOf(":"); if (i > 0) headers[h.slice(0, i).toLowerCase()] = h.slice(i + 1).trim(); }
      done({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(head[0] ?? "")?.[1] ?? 0), headers, body: end < 0 ? Buffer.alloc(0) : all.subarray(end + 4) });
    }
    sock.on("data", (d: Buffer) => chunks.push(d));
    sock.on("close", finish);
    sock.on("error", finish);
    sock.write(`${line} HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: close\r\n${Object.entries(extra).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`);
  });
  const text = (r: { body: Buffer }) => r.body.toString("utf8");
  const root = join(scratch, "apps-assets");
  const outside = join(scratch, "outside-assets");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "secret.txt"), "TOP-SECRET-OUTSIDE");
  const pub = join(root, "site", "public");
  const put = (rel: string, body: string | Buffer) => { mkdirSync(join(pub, rel, ".."), { recursive: true }); writeFileSync(join(pub, rel), body); };
  app(root, "site", "site v1", `{"name": "site", "main": "x.js", "assets": {"directory": "public", "binding": "ASSETS", "not_found_handling": "404-page"}}`);
  put("index.html", "<h1>home</h1>");
  put("about.html", "<h1>about</h1>");
  put("blog/index.html", "<h1>post</h1>");
  put("style.css", "body {}");
  put("404.html", "<h1>missing</h1>");
  put("docs/404.html", "<h1>docs missing</h1>");
  put(".well-known/security.txt", "contact");
  put(".env", "DOTENV-SECRET");
  put("_headers", "/*\n  X-Site: yes\n");
  put("_redirects", "/old /about 301\n");
  put("empty.txt", "");
  const big = randomBytes(20 * 1024 * 1024);
  put("big.bin", big);
  put("range.txt", "0123456789");
  symlinkSync(join(outside, "secret.txt"), join(pub, "link.txt"));
  symlinkSync(outside, join(pub, "linkdir"));
  // Without --experimental the working assets parts serve, but an assets directory holding `_headers` is refused naming it and the flag.
  const refused = await serve(["--rescan-ms", "200", "--reap-ms", "1500"], root);
  try {
    check("an assets directory with _headers is refused without --experimental, naming _headers and the flag", refused.stderr().includes("_headers is not applied yet") && refused.stderr().includes("--experimental") && (await get(refused.port, "site.localhost", "/")).status === 404, refused.stderr().slice(0, 500));
  } finally { await refused.stop(); }
  const a = await serve(["--rescan-ms", "200", "--reap-ms", "1500", "--experimental"], root);
  try {
    const p = a.port;
    const home = await raw(p, "GET /");
    check("/ is index.html, with its type, a validator and revalidating cache headers", home.status === 200 && text(home) === "<h1>home</h1>" && home.headers["content-type"] === "text/html; charset=utf-8" && /^"[0-9a-f]+-[0-9a-f]+-[0-9a-f]+"$/.test(home.headers["etag"] ?? "") && home.headers["cache-control"] === "public, max-age=0, must-revalidate" && home.headers["content-length"] === "13", JSON.stringify(home.headers));
    check("/about is about.html; /about.html redirects (307) to /about", text(await raw(p, "GET /about")) === "<h1>about</h1>" && (await raw(p, "GET /about.html")).status === 307 && (await raw(p, "GET /about.html")).headers["location"] === "/about");
    const slash = await raw(p, "GET /blog");
    check("/blog redirects to /blog/, and /blog/ is blog/index.html; the query string survives", slash.status === 307 && slash.headers["location"] === "/blog/" && text(await raw(p, "GET /blog/")) === "<h1>post</h1>" && (await raw(p, "GET /about.html?a=1&b=2")).headers["location"] === "/about?a=1&b=2");
    const css = await raw(p, "GET /style.css");
    check("a file is served by its name with its type", css.status === 200 && text(css) === "body {}" && css.headers["content-type"] === "text/css; charset=utf-8");
    const etag = css.headers["etag"]!;
    const cond = await raw(p, "GET /style.css", { "If-None-Match": etag });
    check("If-None-Match: 304 with no body and the validator", cond.status === 304 && cond.body.length === 0 && cond.headers["etag"] === etag && (await raw(p, "GET /style.css", { "If-None-Match": '"nope"' })).status === 200 && (await raw(p, "GET /style.css", { "If-None-Match": "*" })).status === 304);
    const head = await raw(p, "HEAD /style.css");
    check("HEAD: the headers and the length of GET, no body", head.status === 200 && head.headers["content-length"] === "7" && head.body.length === 0 && head.headers["etag"] === etag);
    check("an empty file is a 200 with Content-Length 0", (await raw(p, "GET /empty.txt")).status === 200 && (await raw(p, "GET /empty.txt")).headers["content-length"] === "0");
    const r1 = await raw(p, "GET /range.txt", { Range: "bytes=2-5" });
    const r2 = await raw(p, "GET /range.txt", { Range: "bytes=-3" });
    const r3 = await raw(p, "GET /range.txt", { Range: "bytes=50-" });
    const r4 = await raw(p, "GET /range.txt", { Range: "bytes=0-1,3-4" });
    const r5 = await raw(p, "GET /range.txt", { Range: "bytes=2-5", "If-Range": '"other"' });
    check("Range: a window (206 with Content-Range), a suffix, an unsatisfiable start (416), several ranges and a stale If-Range (the whole file)", r1.status === 206 && text(r1) === "2345" && r1.headers["content-range"] === "bytes 2-5/10" && text(r2) === "789" && r3.status === 416 && r3.headers["content-range"] === "bytes */10" && r4.status === 200 && text(r4) === "0123456789" && r5.status === 200 && text(r5) === "0123456789", JSON.stringify([r1.status, text(r1), r2.status, text(r2), r3.status, r4.status, r5.status]));
    const t0 = Date.now();
    const bigGet = await raw(p, "GET /big.bin");
    check("a 20 MiB file arrives whole and byte for byte (streamed in pieces)", bigGet.status === 200 && bigGet.body.length === big.length && createHash("sha256").update(bigGet.body).digest("hex") === createHash("sha256").update(big).digest("hex") && bigGet.headers["content-length"] === String(big.length), `${bigGet.status} ${bigGet.body.length} in ${Date.now() - t0} ms`);
    const bigRange = await raw(p, "GET /big.bin", { Range: `bytes=${big.length - 1000000}-` });
    check("a range of the big file starts at the right byte", bigRange.status === 206 && bigRange.body.equals(big.subarray(big.length - 1000000)));
    // A slow reader: the server must stop reading the file while the socket is full, and finish when the client drains.
    {
      const sock = net.connect(p, "127.0.0.1");
      sock.pause();
      sock.write(`GET /big.bin HTTP/1.1\r\nHost: site.localhost:${p}\r\nConnection: close\r\n\r\n`);
      await sleepMs(1500);
      const mid = (await get(p, "site.localhost", "/style.css")).body;
      let got = 0;
      sock.on("data", (d) => (got += d.length));
      sock.resume();
      const done = await until("drained", () => got >= big.length, 20000);
      sock.destroy();
      check("a client that reads slowly neither stalls the frontend nor loses bytes", mid === "body {}" && done, `mid=${mid} got=${got}`);
    }
    // Aborting in the middle of a big file leaves the frontend healthy.
    {
      const sock = net.connect(p, "127.0.0.1");
      sock.write(`GET /big.bin HTTP/1.1\r\nHost: site.localhost:${p}\r\n\r\n`);
      await new Promise<void>((r) => sock.once("data", () => r()));
      sock.destroy();
      await sleepMs(300);
      check("a client that hangs up mid-file leaves the frontend serving", (await raw(p, "GET /style.css")).status === 200);
    }
    // A crowd of paused readers holds files open; past the cap the next file request is a 503, the worker is untouched, and it recovers when they leave.
    {
      const crowd: net.Socket[] = [];
      for (let i = 0; i < 280; i++) {
        const s2 = net.connect(p, "127.0.0.1");
        s2.on("error", () => {});
        s2.pause();
        s2.write(`GET /big.bin HTTP/1.1\r\nHost: site.localhost:${p}\r\n\r\n`);
        crowd.push(s2);
      }
      await sleepMs(2500);
      const full = await raw(p, "GET /style.css");
      const viaWorker = await raw(p, "GET /missing");
      for (const s2 of crowd) s2.destroy();
      const recovered = await until("recovered", async () => (await raw(p, "GET /style.css")).status === 200, 15000);
      check("past 256 files held open for slow clients a file request is a 503 (Retry-After), the worker is untouched, and it recovers", full.status === 503 && full.headers["retry-after"] === "1" && text(viaWorker) === "site v1" && recovered, `${full.status} ${text(viaWorker)} recovered=${recovered}`);
    }
    // Misses: the worker, except a navigation, which gets the nearest 404 page.
    const miss = await raw(p, "GET /missing");
    const nav = await raw(p, "GET /missing", { "Sec-Fetch-Mode": "navigate" });
    const navDocs = await raw(p, "GET /docs/a/b", { "Sec-Fetch-Mode": "navigate" });
    check("a miss goes to the worker; a navigation gets the 404 page (status 404), the nearest one up the tree", text(miss) === "site v1" && nav.status === 404 && text(nav) === "<h1>missing</h1>" && navDocs.status === 404 && text(navDocs) === "<h1>docs missing</h1>", [text(miss), nav.status, text(nav), navDocs.status, text(navDocs)].join("|"));
    check("a POST to a file is 405 (Allow: GET, HEAD); a POST anywhere else is the worker's", (await raw(p, "POST /about")).status === 405 && (await raw(p, "POST /about")).headers["allow"] === "GET, HEAD" && text(await raw(p, "POST /missing")) === "site v1");
    check("the config files and dot files are not served; .well-known is", text(await raw(p, "GET /_headers")) === "site v1" && text(await raw(p, "GET /_redirects")) === "site v1" && text(await raw(p, "GET /.env")) === "site v1" && text(await raw(p, "GET /.well-known/security.txt")) === "contact");
    // Hostile paths, as the bytes go on the wire.
    const hostile = ["/..", "/../x", "/a/../../etc/passwd", "/%2e%2e/%2e%2e/etc/passwd", "/%2E%2E/", "/..%2f..%2f", "/blog/%2e%2e/%2e%2e/secret.txt", "/a%2fb", "/a%5cb", "/a\\b", "//site.localhost/about", "/%2f%2fevil.com/", "/x//y", "/%00", "/style.css%00.png", "/.", "/./index.html", "/%2e/index.html", "/.env", "/%2eenv", "/.git/config", "/link.txt", "/linkdir/secret.txt", "/linkdir/", "/_headers", "/%5fheaders", "/%", "/%zz", "/about%", "/" + "a".repeat(5000), "/" + "a".repeat(300), "/.well-known/../.env", "/.well-known/.hidden"];
    let leaked: string[] = [];
    let weird: string[] = [];
    for (const h of hostile) {
      const r = await raw(p, `GET ${h}`);
      const body = r.body.toString("latin1");
      if (body.includes("TOP-SECRET-OUTSIDE") || body.includes("DOTENV-SECRET") || body.includes("root:") || (r.headers["location"] ?? "").startsWith("//") || /^[a-z]+:/i.test(r.headers["location"] ?? "")) leaked.push(h);
      if (r.status === 0 || (r.status >= 500)) weird.push(h + " -> " + r.status);
    }
    check("hostile paths (.., encoded .., //, NUL, backslash, dot files, symlinks out, overlong, bad escapes) leak nothing and never break the frontend", leaked.length === 0 && weird.length === 0 && (await raw(p, "GET /style.css")).status === 200, `leaked: ${leaked.join(" ")} weird: ${weird.join(" ")}`);
    check("a symlink to a file outside, and a symlinked folder, are not served (the worker answers instead)", text(await raw(p, "GET /link.txt")) === "site v1" && text(await raw(p, "GET /linkdir/secret.txt")) === "site v1");
    // The Location of a redirect cannot be turned into another site.
    put("evil.com/x.html", "x");
    const loc = await raw(p, "GET /evil.com/x.html");
    check("a redirect for a path that looks like a host stays on this site", loc.status === 307 && loc.headers["location"] === "/evil.com/x", JSON.stringify(loc.headers));
    // Files are looked up as each request arrives.
    put("new.txt", "new");
    check("a file added while serving is served at once", text(await raw(p, "GET /new.txt")) === "new");
    const before = (await raw(p, "GET /style.css")).headers["etag"];
    const path = join(pub, "style.css");
    const m = lstatSync(path).mtimeMs;
    writeFileSync(path, "body{} ");
    utimesSync(path, new Date(), new Date(Math.floor(m / 1000) * 1000 + (m % 1000 === 500 ? 250 : 500)));
    const after = await raw(p, "GET /style.css", { "If-None-Match": before! });
    check("an edit of another size is seen at once (a stale validator gets the new file)", after.status === 200 && text(after) === "body{} " && after.headers["etag"] !== before);
    rmSync(join(pub, "new.txt"));
    check("a file removed while serving is gone at once", (await raw(p, "GET /new.txt")).status === 200 && text(await raw(p, "GET /new.txt")) === "site v1");
    // Serving a file does not wake the app: it sleeps while the files keep coming.
    const awakeNow = () => JSON.parse(cli(a.state, "health", "--json").stdout).awake as number;
    check("the app falls asleep (reap-ms 1500) and static files are served without waking it", await until("asleep", () => awakeNow() === 0, 15000) && text(await raw(p, "GET /about")) === "<h1>about</h1>" && (await raw(p, "GET /style.css")).status === 200 && awakeNow() === 0, `awake=${awakeNow()}`);
    check("and the worker still wakes for a path that is not a file", text(await raw(p, "GET /missing")) === "site v1" && awakeNow() >= 1);
    // A change in the wrangler file is live: no restart.
    writeFileSync(join(root, "site", "wrangler.jsonc"), `{"name": "site", "main": "x.js", "assets": {"directory": "public", "not_found_handling": "single-page-application", "html_handling": "drop-trailing-slash"}}`);
    check("html_handling and not_found_handling follow an edit of the wrangler file", await until("spa", async () => text(await raw(p, "GET /no/such", { "Sec-Fetch-Mode": "navigate" })) === "<h1>home</h1>" && (await raw(p, "GET /blog/")).headers["location"] === "/blog" && text(await raw(p, "GET /blog")) === "<h1>post</h1>", 15000), a.stderr().slice(-300));
    check("a plain (non-navigation) request still reaches the worker when there is one", text(await raw(p, "GET /no/such")) === "site v1");
    // run_worker_first: a list, and the negation.
    app(root, "api", "api v1", `{"name": "api", "main": "x.js", "assets": {"directory": "public", "run_worker_first": ["/*", "!/about"]}}`);
    mkdirSync(join(root, "api", "public"), { recursive: true });
    writeFileSync(join(root, "api", "public", "about.html"), "<h1>api about</h1>");
    writeFileSync(join(root, "api", "public", "style.css"), "api css");
    check("run_worker_first ['/*', '!/about']: the worker for everything but /about", await until("api", async () => text(await raw(p, "GET /style.css", {}, "api.localhost")) === "api v1", 15000) && text(await raw(p, "GET /about", {}, "api.localhost")) === "<h1>api about</h1>");
    // run_worker_first ["/"] (cloudflare/templates email-routing-template, #68): the worker for the root path only.
    app(root, "rootfirst", "rootfirst v1", `{"name": "rootfirst", "main": "x.js", "assets": {"directory": "public", "run_worker_first": ["/"]}}`);
    mkdirSync(join(root, "rootfirst", "public"), { recursive: true });
    writeFileSync(join(root, "rootfirst", "public", "index.html"), "<h1>root file</h1>");
    writeFileSync(join(root, "rootfirst", "public", "about.html"), "<h1>root about</h1>");
    check("run_worker_first ['/']: the worker for / only, the files for the other paths", await until("rootfirst", async () => text(await raw(p, "GET /", {}, "rootfirst.localhost")) === "rootfirst v1", 15000) && text(await raw(p, "GET /about", {}, "rootfirst.localhost")) === "<h1>root about</h1>" && text(await raw(p, "GET /index.html", {}, "rootfirst.localhost")) !== "rootfirst v1", a.stderr().slice(-300));
    // An app with no worker: every miss is the frontend's.
    app(root, "files", "unused", `{"name": "files", "assets": {"directory": "dist", "not_found_handling": "single-page-application"}}`);
    mkdirSync(join(root, "files", "dist"), { recursive: true });
    writeFileSync(join(root, "files", "dist", "index.html"), "<h1>spa</h1>");
    writeFileSync(join(root, "files", "dist", "app.js"), "console.log(1)");
    check("assets only (no main), single-page-application: any GET that is not a file is index.html (200)", await until("files", async () => text(await raw(p, "GET /deep/link/x", {}, "files.localhost")) === "<h1>spa</h1>", 15000) && text(await raw(p, "GET /app.js", {}, "files.localhost")) === "console.log(1)" && (await raw(p, "GET /deep/link/x", {}, "files.localhost")).status === 200);
    app(root, "plain", "unused", `{"name": "plain", "assets": {"directory": "d"}}`);
    mkdirSync(join(root, "plain", "d"), { recursive: true });
    writeFileSync(join(root, "plain", "d", "index.html"), "<h1>plain</h1>");
    check("assets only, not_found_handling none: a plain 404 from the frontend", await until("plain", async () => text(await raw(p, "GET /", {}, "plain.localhost")) === "<h1>plain</h1>", 15000) && (await raw(p, "GET /nope", {}, "plain.localhost")).status === 404 && text(await raw(p, "GET /nope", {}, "plain.localhost")) === "Not Found\n");
    // A directory that is a symlink (a release link) is followed once, at its root; one that does not exist is a problem said, not a crash.
    mkdirSync(join(scratch, "releases-assets/r1"), { recursive: true });
    writeFileSync(join(scratch, "releases-assets/r1/index.html"), "<h1>release 1</h1>");
    app(root, "linked", "unused", `{"name": "linked", "assets": {"directory": "current"}}`);
    symlinkSync(join(scratch, "releases-assets/r1"), join(root, "linked", "current"));
    check("an assets directory that is a symlink to a release folder is served", await until("linked", async () => text(await raw(p, "GET /", {}, "linked.localhost")) === "<h1>release 1</h1>", 15000));
    app(root, "nodir", "unused", `{"name": "nodir", "assets": {"directory": "nowhere"}}`);
    check("an assets directory that is missing is refused and said", await until("nodir", () => a.stderr().includes("assets.directory: nowhere: not a directory"), 15000) && (await raw(p, "GET /", {}, "nodir.localhost")).status === 404);
    app(root, "badrule", "unused", `{"name": "badrule", "main": "x.js", "assets": {"directory": "d", "run_worker_first": ["api/*"]}}`);
    check("a run_worker_first rule without a leading slash is refused and said", await until("badrule", () => a.stderr().includes("must start with '/'"), 15000));
  } finally { await a.stop(); }
  // Plain `sproutd serve` (no --experimental): the working static-assets features serve, and the half-working forms are refused naming them.
  {
    const droot = join(scratch, "apps-assets-default");
    app(droot, "web", "web v1", `{"name": "web", "main": "x.js", "assets": {"directory": "public", "binding": "ASSETS", "not_found_handling": "404-page", "run_worker_first": ["/api/*"]}}`);
    const wpub = join(droot, "web", "public");
    mkdirSync(join(wpub, "blog"), { recursive: true });
    writeFileSync(join(wpub, "index.html"), "<h1>web</h1>");
    writeFileSync(join(wpub, "about.html"), "<h1>web about</h1>");
    writeFileSync(join(wpub, "blog", "index.html"), "<h1>web post</h1>");
    writeFileSync(join(wpub, "app.js"), "web js");
    writeFileSync(join(wpub, "404.html"), "<h1>web missing</h1>");
    app(droot, "drop", "drop v1", `{"name": "drop", "assets": {"directory": "dist", "html_handling": "drop-trailing-slash", "not_found_handling": "single-page-application"}}`);
    const ddist = join(droot, "drop", "dist");
    mkdirSync(ddist, { recursive: true });
    writeFileSync(join(ddist, "index.html"), "<h1>drop home</h1>");
    writeFileSync(join(ddist, "about.html"), "<h1>drop about</h1>");
    const d = await serve(["--rescan-ms", "200", "--reap-ms", "1500"], droot);
    try {
      const p = d.port;
      check("plain serve (no --experimental) serves assets.directory files, nested files, Worker + ASSETS binding and html/not-found/run_worker_first",
        await until("web", async () => text(await raw(p, "GET /", {}, "web.localhost")) === "<h1>web</h1>", 15000) &&
          text(await raw(p, "GET /about", {}, "web.localhost")) === "<h1>web about</h1>" &&
          text(await raw(p, "GET /blog/", {}, "web.localhost")) === "<h1>web post</h1>" &&
          text(await raw(p, "GET /app.js", {}, "web.localhost")) === "web js" &&
          (await raw(p, "GET /nope", { "Sec-Fetch-Mode": "navigate" }, "web.localhost")).status === 404 &&
          text(await raw(p, "GET /nope", { "Sec-Fetch-Mode": "navigate" }, "web.localhost")) === "<h1>web missing</h1>",
        d.stderr().slice(-400));
      check("plain serve: run_worker_first sends /api/* to the worker, and the worker answers other misses", text(await raw(p, "GET /api/hello", {}, "web.localhost")) === "web v1" && text(await raw(p, "GET /missing", {}, "web.localhost")) === "web v1");
      check("plain serve: html_handling drop-trailing-slash and single-page-application without main",
        await until("drop", async () => text(await raw(p, "GET /about", {}, "drop.localhost")) === "<h1>drop about</h1>", 15000) &&
          (await raw(p, "GET /about/", {}, "drop.localhost")).status === 307 && (await raw(p, "GET /about/", {}, "drop.localhost")).headers["location"] === "/about" &&
          text(await raw(p, "GET /deep/link", {}, "drop.localhost")) === "<h1>drop home</h1>",
        d.stderr().slice(-400));
    } finally { await d.stop(); }

    // The half-working forms are refused without --experimental, naming the file or field and the flag; with the flag they are served and not applied, as before.
    const groot = join(scratch, "apps-assets-gate");
    app(groot, "ok", "ok v1", `{"name": "ok", "main": "x.js", "assets": {"directory": "public"}}`);
    mkdirSync(join(groot, "ok", "public"), { recursive: true });
    writeFileSync(join(groot, "ok", "public", "index.html"), "<h1>ok</h1>");
    for (const [id, file] of [["hdrs", "_headers"], ["redirs", "_redirects"], ["ignores", ".assetsignore"]] as const) {
      app(groot, id, id + " v1", `{"name": "${id}", "main": "x.js", "assets": {"directory": "public"}}`);
      mkdirSync(join(groot, id, "public"), { recursive: true });
      writeFileSync(join(groot, id, "public", "index.html"), `<h1>${id}</h1>`);
      writeFileSync(join(groot, id, "public", file), "/*\n");
    }
    app(groot, "basepath", "basepath v1", `{"name": "basepath", "main": "x.js", "assets": {"directory": "public", "base_path": "/x"}}`);
    mkdirSync(join(groot, "basepath", "public"), { recursive: true });
    writeFileSync(join(groot, "basepath", "public", "index.html"), "<h1>basepath</h1>");
    const g = await serve(["--rescan-ms", "200", "--reap-ms", "1500"], groot);
    try {
      const p = g.port;
      check("plain serve: an app with assets and no experimental fields is served", await until("ok", async () => text(await raw(p, "GET /", {}, "ok.localhost")) === "<h1>ok</h1>", 15000));
      check("without --experimental, _headers in assets.directory is refused naming _headers and the flag", await until("hdrs", () => g.stderr().includes("_headers is not applied yet") && g.stderr().includes("--experimental"), 15000) && (await raw(p, "GET /", {}, "hdrs.localhost")).status === 404, g.stderr().slice(0, 600));
      check("without --experimental, _redirects in assets.directory is refused naming _redirects and the flag", await until("redirs", () => g.stderr().includes("_redirects is not applied yet") && g.stderr().includes("--experimental"), 15000) && (await raw(p, "GET /", {}, "redirs.localhost")).status === 404, g.stderr().slice(0, 600));
      check("without --experimental, .assetsignore in assets.directory is refused naming .assetsignore and the flag", await until("ignores", () => g.stderr().includes(".assetsignore is not applied yet") && g.stderr().includes("--experimental"), 15000) && (await raw(p, "GET /", {}, "ignores.localhost")).status === 404, g.stderr().slice(0, 600));
      check("without --experimental, assets.base_path is refused naming the field and the flag", await until("basepath", () => g.stderr().includes("assets.base_path") && g.stderr().includes("not applied yet") && g.stderr().includes("--experimental"), 15000) && (await raw(p, "GET /", {}, "basepath.localhost")).status === 404, g.stderr().slice(0, 600));
    } finally { await g.stop(); }
    const gx = await serve(["--rescan-ms", "200", "--reap-ms", "1500", "--experimental"], groot);
    try {
      const p = gx.port;
      check("--experimental still serves the apps with _headers, _redirects, .assetsignore and base_path (those files and base_path are not applied)",
        await until("experimental", async () => text(await raw(p, "GET /", {}, "basepath.localhost")) === "<h1>basepath</h1>" && text(await raw(p, "GET /_headers", {}, "hdrs.localhost")) === "hdrs v1" && text(await raw(p, "GET /_redirects", {}, "redirs.localhost")) === "redirs v1" && text(await raw(p, "GET /.assetsignore", {}, "ignores.localhost")) === "ignores v1", 15000),
        gx.stderr().slice(0, 500));
    } finally { await gx.stop(); }
  }
  // The daemon refuses an assets line without the open provider (the hardened provider's assets are the Cloud's).
  if (closedProvider) {
    const cfg = join(scratch, "assets-hardened.conf");
    mkdirSync(join(scratch, "assets-hardened"), { recursive: true });
    writeFileSync(cfg, [`runtime ${runtime}`, `state ${join(scratch, "assets-hardened/data")}`, "port 0", `admin ${join(scratch, "assets-hardened/a.sock")}`, `app x ${fixture}`, "assets x dir=/tmp", ""].join("\n"));
    const hardenedAssets = spawnSync(join(dir, "native-host"), ["serve", cfg], { encoding: "utf8", timeout: 20000 });
    check("the daemon's default (hardened) provider refuses an assets line", hardenedAssets.status !== 0 && /needs `sandbox open`/.test(hardenedAssets.stderr), `${hardenedAssets.status} ${hardenedAssets.stderr.slice(0, 300)}`);
  } else missingClosed("src/sandbox-hardened.h", "the hardened assets check");
}

// ---- 13. the quiet output: what `sproutd serve` prints by default, and what --verbose brings back ----
{
  const root = join(scratch, "apps-quiet");
  app(root, "hello", "hello v1", `{"name": "hello", "routes": ["hello.test/*"]}`);
  app(root, "plain", "plain v1");  // no wrangler file and no build.json: each has a note, which only --verbose prints
  const noColour = (text: string) => !text.includes("\x1b");
  const q = await serve(["--default-output", "--rescan-ms", "200"], root);
  try {
    const lines = q.stderr().split("\n").filter(Boolean);
    check("the default output is the serving line, one address line per app and one hint line, and nothing else",
      lines.length === 4 && /^sproutd: serving 2 app\(s\) on http:\/\/127\.0\.0\.1:\d+$/.test(lines[0]) && new RegExp(`^sproutd: {3}hello -> http://hello\\.test:${q.port}/$`).test(lines[1]) && /^sproutd: {3}plain -> http:\/\/\S+:\d+\/$/.test(lines[2]) &&
        /^sproutd: apps are routed by host name: .*answers 404$/.test(lines[3]), JSON.stringify(lines));
    check("the default output has no isolation report, no admin API line, no provider notice and no notes",
      !/isolation|admin API|sandbox:|open provider|build\.json|state /.test(q.stderr()), q.stderr().slice(0, 400));
    check("the output has no colour", noColour(q.stderr()));
    check("the app still answers, and the admin socket is there", (await get(q.port, "hello.test", "/")).body === "hello v1" && existsSync(join(q.state, "admin.path")));
    // An unknown Host is the plain 404 of every daemon: status 404, the body `app not found`, and no host name of any app in the body or in a header.
    const bare = (hostLine: string, version = "1.1") => new Promise<{ status: number; head: string; body: string }>((done) => {
      const sock = net.connect(q.port, "127.0.0.1");
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => sock.destroy(), 8000);
      sock.on("data", (d: Buffer) => chunks.push(d));
      const end = () => {
        clearTimeout(timer);
        const all = Buffer.concat(chunks).toString("latin1");
        const cut = all.indexOf("\r\n\r\n");
        done({ status: Number(/^HTTP\/1\.[01] (\d+)/.exec(all)?.[1] ?? 0), head: cut < 0 ? all : all.slice(0, cut), body: cut < 0 ? "" : all.slice(cut + 4) });
      };
      sock.on("close", end);
      sock.on("error", () => sock.destroy());
      sock.write(`GET / HTTP/${version}\r\n${hostLine}Connection: close\r\n\r\n`);
    });
    for (const [what, hostLine, version] of [["an IP address Host", `Host: 127.0.0.1:${q.port}\r\n`], ["Host: localhost", `Host: localhost:${q.port}\r\n`], ["an empty Host", "Host: \r\n", "1.1"], ["another name", `Host: nope.test:${q.port}\r\n`]] as const) {
      const a = await bare(hostLine, version);
      const names = /hello\.test|plain\.localhost/i;
      check(`${what} answers the plain 404 (app not found), with no host name in the body or in any header`,
        a.status === 404 && a.body === "app not found" && !names.test(a.body) && !names.test(a.head.split("\r\n").slice(1).join("\n")), JSON.stringify(a));
    }
    // No Host header at all never reaches the routing: the HTTP parser answers it (400, unchanged by this serve output), and the answer names no app either.
    for (const version of ["1.1", "1.0"]) {
      const a = await bare("", version);
      check(`no Host header (HTTP/${version}) is answered by the parser, with no host name in the body or in any header`,
        (a.status === 400 || a.status === 404) && !/hello\.test|plain\.localhost/i.test(a.head + a.body), JSON.stringify(a));
    }
    const iso = cli(q.state, "isolation");
    const isoJson = cli(q.state, "isolation", "--json");
    check("isolation prints the phrase once (no 'ok isolation isolation'), and --json has the raw report", /^✓ isolation\s+shared user, open mode \(not running: .*\)$/m.test(iso.stdout) && !iso.stdout.includes("ok isolation") && !iso.stdout.includes("isolation isolation") && isoJson.status === 0 && JSON.parse(isoJson.stdout).isolation.includes("shared-uid"), iso.stdout + isoJson.stdout);
  } finally { await q.stop().catch(() => 0); }

  const v = await serve(["--rescan-ms", "200"], root);  // serve() adds --verbose
  try {
    const text = v.stderr();
    check("--verbose brings back the admin API line and the state directory", /^sproutd: admin API \S+ \(mode 0600; a bearer token from \S+ is required\); state \S+$/m.test(text), text.slice(0, 500));
    check("--verbose brings back the isolation report (in the serving line and from the daemon) and the open provider's notice",
      /^sproutd: serving 2 app\(s\) on http:\/\/127\.0\.0\.1:\d+ \(isolation shared-uid missing=/m.test(text) && /^isolation: shared-uid/m.test(text) && /^sandbox: open provider: per-worker rlimits only/m.test(text), text.slice(0, 700));
    check("--verbose brings back the notes of each app", /^sproutd: plain: no build\.json beside the module/m.test(text), text.slice(0, 500));
    check("the verbose output has no colour either", noColour(text));
  } finally { await v.stop().catch(() => 0); }

  const e = await serve(["--default-output", "--rescan-ms", "200"], root, { SPROUTD_VERBOSE: "1" });
  try {
    check("SPROUTD_VERBOSE=1 is --verbose", e.stderr().includes("sproutd: admin API") && /^isolation: shared-uid/m.test(e.stderr()) && e.stderr().includes("sandbox: open provider"), e.stderr().slice(0, 400));
  } finally { await e.stop().catch(() => 0); }

  // Errors are printed without --verbose: an app that is refused, and an isolation pin the open provider cannot meet.
  app(root, "typo", "typo v1", `{"name": "typo", "compatability_date": "2026-11-18"}`);
  const r = await serve(["--default-output", "--rescan-ms", "200"], root);
  try {
    check("an error is printed by default, with what the default output shows beside it", r.stderr().includes('unknown field "compatability_date" (did you mean "compatibility_date"?)') && /^sproutd: serving 2 app\(s\)/m.test(r.stderr()), r.stderr().slice(0, 500));
  } finally { await r.stop().catch(() => 0); }
  const pin = spawnSync(sproutd, ["serve", root, "--runtime", runtime, "--state", join(scratch, "state-quiet-pin"), "--listen", "127.0.0.1:0"], { encoding: "utf8", timeout: 30000, env: { PATH: process.env.PATH ?? "", SPROUTD_ISOLATION: "full" } });
  check("the isolation pin's refusal is printed without --verbose", pin.status !== 0 && /pinned to full/.test(pin.stderr) && /shared-uid/.test(pin.stderr) && !pin.stderr.includes("\x1b"), `${pin.status} ${pin.stderr.slice(0, 400)}`);
  const bad = spawnSync(sproutd, ["serve", root, "--runtime", runtime, "--bogus"], { encoding: "utf8", timeout: 20000 });
  check("a bad option is refused as before, and --verbose is a known option", bad.status === 2 && bad.stderr.includes("unknown option --bogus") && /--verbose/.test(spawnSync(sproutd, ["serve", "-h"], { encoding: "utf8", timeout: 20000 }).stdout), bad.stderr.slice(0, 200));
}

// ---- 13b. a compiled app that declares vpc_services or vpc_networks: said at every start, not only with --verbose ----
// The daemon has no engine for them, and the app reads the binding as undefined (`Cannot get property of null`, no field name), so the start names the field.
// The other fields with no engine (hyperdrive here) stay behind --verbose.
{
  const root = join(scratch, "apps-vpc");
  app(root, "vpcapp", "vpc v1", `{"name": "vpcapp", "routes": ["vpcapp.test/*"], "vpc_services": [{"binding": "VPC", "service_id": "x"}], "vpc_networks": [{"binding": "NET", "tunnel_id": "y"}], "hyperdrive": [{"binding": "DB", "id": "z"}]}`);
  const q = await serve(["--default-output", "--rescan-ms", "200"], root);
  try {
    const text = q.stderr();
    check("without --verbose the start names vpc_services and vpc_networks, once each",
      text.split("sproutd: vpcapp: `vpc_services` is declared, and this daemon has no engine for it: the binding is undefined in the app\n").length === 2 && text.split("sproutd: vpcapp: `vpc_networks` is declared, and this daemon has no engine for it: the binding is undefined in the app\n").length === 2, text.slice(0, 600));
    check("without --verbose the other fields with no engine stay quiet", !text.includes("hyperdrive"), text.slice(0, 600));
    check("the app still answers", (await get(q.port, "vpcapp.test", "/")).body === "vpc v1");
  } finally { await q.stop().catch(() => 0); }
  const v = await serve(["--rescan-ms", "200"], root);  // serve() adds --verbose
  try {
    const text = v.stderr();
    check("--verbose adds the hyperdrive note and does not say the vpc fields twice",
      /^sproutd: vpcapp: `hyperdrive` is declared, and this daemon has no engine for it$/m.test(text) && text.split("`vpc_services` is declared").length === 2, text.slice(0, 600));
  } finally { await v.stop().catch(() => 0); }
}

// ---- 14. releases (apps/NAME/current -> releases/TS), reload of one app, the daemon's probation ----
// The box layout of docs/operations.md section 6: an app folder holds releases/TS/ (module.so, wrangler.jsonc, ...), a `current` link to one of them and, outside the releases,
// secrets.env. serve reads the link; a code deploy is a new release and a switch of the link; POST /reload/ID answers after the swap with the app's row.
{
  const vidOf = (text: string) => createHash("sha256").update(text + "\n").digest("hex").slice(0, 16);
  const root = join(scratch, "apps-rel");
  const release = (name: string, ts: string, text: string, wrangler = `{"name":"${name}","routes":["${name}.test/*"],"workers_dev":false}`) => {
    const d = join(root, name, "releases", ts);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "module.so"), text + "\n");
    writeFileSync(join(d, "wrangler.jsonc"), wrangler);
  };
  // The atomic switch: a new link beside `current`, renamed over it.
  const point = (name: string, ts: string) => {
    const tmp = join(root, name, `.current.${Math.random().toString(36).slice(2)}`);
    symlinkSync(join("releases", ts), tmp);
    renameSync(tmp, join(root, name, "current"));
  };
  const ship = (name: string, ts: string, text: string) => { release(name, ts, text); point(name, ts); };
  release("rel", "r1", "rel r1");
  point("rel", "r1");
  writeFileSync(join(root, "rel", "secrets.env"), "TOKEN=one\n");
  release("other", "o1", "other o1");
  point("other", "o1");
  app(root, "flat", "flat v1", `{"name":"flat","routes":["flat.test/*"],"workers_dev":false}`);  // the flat layout, in the same folder
  mkdirSync(join(root, "building"));
  app(root, "held", "held v1", `{"name":"held","routes":["held.test/*"],"workers_dev":false,"bogus_field":1}`);
  const stateDir = join(scratch, "state-rel");
  const r = await serve(["--rescan-ms", "200", "--remove-grace-ms", "1000"], root, {}, stateDir);
  const rows = async () => ((await api(stateDir, "GET", "/apps")).json ?? []) as any[];
  const row = async (id: string) => (await rows()).find((a) => a.id === id);
  const g = (host: string, path = "/") => get(r.port, host, path);
  const reload = (id: string) => api(stateDir, "POST", `/reload/${id}`);
  const redeploys = (id: string, vid: string) => (r.stderr().match(new RegExp(`redeployed (\\(environment changed\\) )?${id} ${vid}`, "g")) ?? []).length;
  try {
    check("an app served from current/ answers, and so does a flat one beside it", (await g("rel.test")).body === "rel r1" && (await g("flat.test")).body === "flat v1" && (await g("other.test")).body === "other o1");
    check("its version is the module in the release", (await row("rel"))?.version === vidOf("rel r1"), JSON.stringify(await row("rel")));
    check("secrets.env in the app folder, outside the releases, reaches the app", (await g("rel.test", "/env?name=TOKEN")).body === "one");
    ship("rel", "r2", "rel r2");
    check("a switch of current deploys the new release by itself", await until("r2", async () => (await g("rel.test")).body === "rel r2", 10000));
    check("a code deploy does not drop the secrets", (await g("rel.test", "/env?name=TOKEN")).body === "one");
    writeFileSync(join(root, "rel", "secrets.env"), "TOKEN=two\n");
    check("a change of secrets.env alone is live, with the module unchanged", await until("secrets", async () => (await g("rel.test", "/env?name=TOKEN")).body === "two", 10000) && (await g("rel.test")).body === "rel r2" && r.stderr().includes("redeployed (environment changed) rel"));
    const st = await api(stateDir, "GET", "/status");
    check("GET /status names the folders it serves", Array.isArray(st.json?.targets) && st.json.targets[0] === root, JSON.stringify(st.json?.targets));

    // The rows POST /reload/ID answers with.
    ship("rel", "r3", "rel r3");
    const ok = await reload("rel");
    check("POST /reload/ID answers after the swap with the row: id, version, result deployed", ok.status === 200 && ok.json?.ok === true && ok.json.id === "rel" && ok.json.version === vidOf("rel r3") && ok.json.result === "deployed" && ok.json.reason === null && (await g("rel.test")).body === "rel r3", ok.text);
    const same = await reload("rel");
    check("a second reload of the same folder is unchanged", same.json?.result === "unchanged" && same.json.version === vidOf("rel r3"), same.text);
    const cliOk = cli(stateDir, "reload", "rel");
    const cliOkJson = cli(stateDir, "reload", "rel", "--json");
    check("`sproutd reload ID` prints a check mark row and exits 0 for unchanged, and --json prints the old row", cliOk.status === 0 && /^✓ unchanged\s+rel\b/m.test(cliOk.stdout) && cliOkJson.status === 0 && JSON.parse(cliOkJson.stdout).result === "unchanged", `${cliOk.status} ${cliOk.stdout} ${cliOkJson.stdout}`);
    check("an unknown app is a 404", (await reload("nope")).status === 404 && (await api(stateDir, "POST", "/reload/bad%20id")).status === 400);
    const building = await reload("building");
    check("a folder with no module yet is refused with the reason", building.status === 200 && building.json?.result === "refused" && /no module\.so/.test(building.json.reason), building.text);
    const held = await reload("held");
    check("an app whose files cannot be served as written is refused with what is wrong", held.json?.result === "refused" && /bogus_field/.test(held.json.reason) && (await g("held.test")).status === 404, held.text);
    release("rel", "r4bad", "init-fail r4");
    point("rel", "r4bad");
    const refused = await reload("rel");
    const cliRefused = cli(stateDir, "reload", "rel");
    check("a module that fails to load is refused, the old version keeps serving, and the row says why", refused.json?.result === "refused" && /rejected|previous worker retained/.test(refused.json.reason) && refused.json.version === vidOf("rel r3") && (await g("rel.test")).body === "rel r3", refused.text);
    const cliRefusedJson = cli(stateDir, "reload", "rel", "--json");
    check("a refused build is said once, not tried again, and `sproutd reload ID` exits 1 with a cross mark on stderr and --json keeps the row", (await reload("rel")).json?.result === "refused" && (r.stderr().match(/deploy of rel \S+ refused/g) ?? []).length === 1 && cliRefused.status === 1 && cliRefused.stdout === "" && /^✗ refused\s+rel$/m.test(cliRefused.stderr) && cliRefusedJson.status === 1 && JSON.parse(cliRefusedJson.stdout).result === "refused", cliRefused.stdout + cliRefused.stderr + cliRefusedJson.stdout);
    ship("rel", "r5", "rel r5");

    // Reload of one app leaves the others alone: other's switch is not applied by the reload of rel (its own scan takes it up after).
    ship("other", "o2", "other o2");
    ship("rel", "r6", "rel r6");
    const one = await reload("rel");
    check("reloading one app does not deploy another", one.json?.result === "deployed" && (await g("other.test")).body === "other o1", `${one.text} ${(await g("other.test")).body}`);
    check("the other app takes its own switch on its own scan", await until("o2", async () => (await g("other.test")).body === "other o2", 10000));
    ship("other", "o3", "other o3");
    ship("rel", "r7", "rel r7");
    const all = await api(stateDir, "POST", "/reload");
    const byId = Object.fromEntries((all.json?.results ?? []).map((x: any) => [x.id, x]));
    check("POST /reload keeps its answer and adds one row per app", all.json?.ok === true && typeof all.json.apps === "number" && byId.rel?.result === "deployed" && byId.other?.result === "deployed" && byId.flat?.result === "unchanged", all.text);

    // A switch of current under load: no request fails, no client sees an older release after a newer one.
    const seen: { status: number; body: string; client: number }[] = [];
    let stop = false;
    const client = async (n: number) => { while (!stop) { const x = await g("rel.test"); seen.push({ ...x, client: n }); } };
    const clients = Array.from({ length: 8 }, (_, n) => client(n));
    await sleep(300);
    for (let v = 8; v <= 20; v++) { ship("rel", `r${v}`, `rel r${v}`); const x = await reload("rel"); if (x.json?.result !== "deployed") check(`reload ${v} under load deployed`, false, x.text); }
    stop = true;
    await Promise.all(clients);
    const bad = seen.filter((x) => x.status !== 200 || !/^rel r\d+$/.test(x.body));
    check(`switching current under load: 13 reloads under 8 clients, ${seen.length} requests, none failed`, bad.length === 0 && seen.length > 100 && (await g("rel.test")).body === "rel r20", `${bad.length} failed of ${seen.length}: ${JSON.stringify(bad.slice(0, 3))}`);
    let backwards = 0;
    for (let n = 0; n < 8; n++) { let top = 0; for (const x of seen.filter((y) => y.client === n)) { const v = Number(/r(\d+)/.exec(x.body)?.[1] ?? 0); if (v < top) backwards++; top = Math.max(top, v); } }
    check("a client never sees an older release after a newer one", backwards === 0, `${backwards} went back`);

    // A request in flight when the link is switched is answered by the version it started on.
    const slow = get(r.port, "rel.test", "/sleep?ms=1500");
    await sleep(300);
    ship("rel", "r21", "rel r21");
    const swapped = await reload("rel");
    const slept = await slow;
    check("a request in flight during the swap is not dropped, and the next one is the new release", slept.status === 200 && slept.body === "slept" && swapped.json?.result === "deployed" && (await g("rel.test")).body === "rel r21", `${slept.status} ${slept.body} ${swapped.text}`);

    // The daemon's probation, for a flat folder and for a release folder. A build that fails its first requests is rolled back by the daemon;
    // the folder still holds it, and it must not be sent again.
    for (const layout of ["flat", "current"] as const) {
      const name = `loop${layout}`;
      const send = (ts: string, text: string) => {
        if (layout === "flat") { if (!existsSync(join(root, name))) app(root, name, text, `{"name":"${name}","routes":["${name}.test/*"],"workers_dev":false}`); else drop(root, name, text); }
        else ship(name, ts, text);
      };
      const label = `${layout} layout:`;
      send("p0", "good v0");
      check(`${label} a new app is served`, await until("p0", async () => (await g(`${name}.test`)).body === "good v0", 10000));
      send("p1", "good v1");
      check(`${label} a good redeploy is served`, await until("p1", async () => (await row(name))?.version === vidOf("good v1"), 10000) && (await g(`${name}.test`)).body === "good v1");
      send("p2", "fail v2");
      check(`${label} the bad build is deployed, and is on probation`, await until("p2", async () => (await row(name))?.version === vidOf("fail v2"), 10000) && (await row(name))?.probation === true, JSON.stringify(await row(name)));
      for (let i = 0; i < 6; i++) await g(`${name}.test`);
      const rolled = await until("rolled back", async () => (await row(name))?.rolledBackAt != null, 8000);
      const after = await row(name);
      check(`${label} GET /apps shows the rollback, its version and why, and the version that serves`, rolled && after.version === vidOf("good v1") && after.rolledBackVersion === vidOf("fail v2") && /\d+ of the first \d+ requests failed/.test(after.rolledBackReason) && after.probation === false, JSON.stringify(after));
      await sleep(3000);
      check(`${label} the folder still holds the bad build, and serve does not send it again`, redeploys(name, vidOf("fail v2")) === 1 && (await row(name))?.version === vidOf("good v1") && (await g(`${name}.test`)).body === "good v1", `${redeploys(name, vidOf("fail v2"))} deploys; ${JSON.stringify(await row(name))}`);
      check(`${label} serve says so once`, (r.stderr().match(new RegExp(`rolled back ${name} ${vidOf("fail v2")}`, "g")) ?? []).length === 1, r.stderr().split("\n").filter((l) => l.includes(name)).slice(-6).join("|"));
      if (layout === "current") {
        const again = await reload(name);
        check(`${label} POST /reload/ID says rolled_back with the reason, and does not deploy`, again.json?.result === "rolled_back" && /requests failed/.test(again.json.reason) && again.json.version === vidOf("good v1") && redeploys(name, vidOf("fail v2")) === 1, again.text);
        const cliRb = cli(stateDir, "reload", name);
        const cliRbJson = cli(stateDir, "reload", name, "--json");
        check(`${label} \`sproutd reload ID\` exits 1 for rolled_back with a cross mark on stderr and --json keeps the row`, cliRb.status === 1 && /^✗ rolled back\s+/m.test(cliRb.stderr) && cliRbJson.status === 1 && JSON.parse(cliRbJson.stdout).result === "rolled_back", cliRb.stdout + cliRb.stderr + cliRbJson.stdout);
        // What a deploy tool does after "rolled back": relink to the previous release. Nothing is deployed, the app is unchanged.
        const deploysBefore = (r.stderr().match(/redeployed /g) ?? []).length;
        point(name, "p1");
        const back = await reload(name);
        check(`${label} relinking to the release that serves is unchanged, with no new deploy`, back.json?.result === "unchanged" && back.json.version === vidOf("good v1") && (r.stderr().match(/redeployed /g) ?? []).length === deploysBefore, back.text);
      }
      send("p3", "good v3");
      check(`${label} a change in the folder ends the hold: the next build is deployed and the rollback record is gone`, await until("p3", async () => (await row(name))?.version === vidOf("good v3"), 10000) && (await row(name))?.rolledBackAt === null && (await g(`${name}.test`)).body === "good v3", JSON.stringify(await row(name)));
    }
    check("no build was refused by the daemon during probation", !/deploy of loop\S+ \S+ refused/.test(r.stderr()), r.stderr().split("\n").filter((l) => /loop/.test(l)).slice(-4).join("|"));
  } finally { await r.stop().catch(() => 0); }

  // A single app folder with current/ is a target of its own (not taken for a folder of apps).
  const one = await serve(["--rescan-ms", "200"], join(root, "rel"));
  try {
    check("serve DIR works on one app folder that holds current/", (await get(one.port, "rel.test", "/")).body === "rel r21" && /serving 1 app/.test(one.stderr()), one.stderr().slice(0, 300));
  } finally { await one.stop().catch(() => 0); }
}

// A keep-alive connection by hand (raw HTTP/1.1 on a socket): one request at a time on the same connection, so that a test can say whether it is still the one answering.
function keepAlive(port: number) {
  const sock = net.connect(port, "127.0.0.1");
  let buf = "", closed = false, waiter: ((r: { status: number; body: string } | null) => void) | null = null;
  sock.setEncoding("utf8");
  const settle = () => {
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0) return;
    const head = buf.slice(0, end), len = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
    if (buf.length < end + 4 + len) return;
    const reply = { status: Number(head.split(" ")[1]), body: buf.slice(end + 4, end + 4 + len) };
    buf = buf.slice(end + 4 + len);
    const w = waiter; waiter = null; w?.(reply);
  };
  sock.on("data", (d: string) => { buf += d; settle(); });
  sock.on("close", () => { closed = true; const w = waiter; waiter = null; w?.(null); });
  sock.on("error", () => {});
  return {
    get: (host: string, path = "/") => new Promise<{ status: number; body: string } | null>((done) => {
      if (closed) return done(null);
      waiter = done;
      sock.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: keep-alive\r\n\r\n`);
      setTimeout(() => { if (waiter === done) { waiter = null; done(null); } }, 8000);
    }),
    isClosed: () => closed,
    close: () => sock.destroy(),
  };
}

// ---- 14b. an app built for another runtime ABI (sproutd#200) ----
// A module holding OTHER_ABI between NULs is one built by another sproutd: serve holds it with one line (the app, both ABIs, what to do), starts no worker for it, answers
// POST /reload/ID with the reason (by the id the line prints, also when the folder has another name), keeps an earlier release serving after a switch of current to such a
// release, says a second hold again, and serves the app once its module is for this ABI, with no restart.
{
  const otherAbi = (first: string) => `${first}\n\0${OTHER_ABI}\0`;
  const root = join(scratch, "apps-abi");
  const release = (ts: string, text: string) => {
    const d = join(root, "web", "releases", ts);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "module.so"), text);
    writeFileSync(join(d, "wrangler.jsonc"), `{"name":"web","routes":["web.test/*"],"workers_dev":false}`);
  };
  const point = (ts: string) => {
    const tmp = join(root, "web", `.current.${Math.random().toString(36).slice(2)}`);
    symlinkSync(join("releases", ts), tmp);
    renameSync(tmp, join(root, "web", "current"));
  };
  release("w1", "web w1\n");
  point("w1");
  app(root, "good", "good v1", `{"name":"good","routes":["good.test/*"],"workers_dev":false}`);
  mkdirSync(join(root, "old-build"), { recursive: true });
  writeFileSync(join(root, "old-build", "module.so"), otherAbi("legacy v1"));
  writeFileSync(join(root, "old-build", "wrangler.jsonc"), `{"name":"legacy","routes":["legacy.test/*"],"workers_dev":false}`);
  const stateDir = join(scratch, "state-abi");
  const r = await serve(["--rescan-ms", "200"], root, {}, stateDir);
  const g = (host: string) => get(r.port, host, "/");
  const line = (id: string) => new RegExp(`skipped: app ${id}: \\S+ was built for runtime ABI ${OTHER_ABI.slice(0, 8)}; this sproutd runs ABI ${RUNTIME_ABI.slice(0, 8)}, so it cannot start here: `, "g");
  const said = (id: string) => (r.stderr().match(line(id)) ?? []).length;
  try {
    check("abi: the apps beside one built for another ABI are served", (await g("good.test")).body === "good v1" && (await g("web.test")).body === "web w1");
    check("abi: it is skipped with one line naming the app, both ABIs and what to do", said("legacy") === 1 && r.stderr().includes("build it again with this sproutd (sproutd build, or sproutd serve on its project)"), r.stderr().slice(-1500));
    for (let i = 0; i < 10; i++) await g("legacy.test");
    const rows = ((await api(stateDir, "GET", "/apps")).json ?? []) as any[];
    check("abi: no worker is started for it: no initialization failure, no row, its route not served", !/initialization failed/.test(r.stderr()) && !rows.some((a) => a.id === "legacy") && (await g("legacy.test")).status === 404, r.stderr().slice(-1500));
    const byId = await api(stateDir, "POST", "/reload/legacy");
    check("abi: POST /reload/ID by the app's id (its folder has another name) answers refused with the reason", byId.status === 200 && byId.json?.result === "refused" && /built for runtime ABI/.test(byId.json?.reason ?? ""), byId.text);
    const cliHeld = cli(stateDir, "reload", "legacy");
    check("abi: `sproutd reload ID` exits 1 for it", cliHeld.status === 1, cliHeld.stdout + cliHeld.stderr);

    release("w2", otherAbi("web w2"));
    point("w2");
    check("abi: a switch of current to a release of another ABI is held and said, with the deploy wording, and the earlier release keeps answering",
      await until("w2 held", () => said("web") === 1, 10000) && r.stderr().includes("deploy it again (sproutboat deploy --host)") && (await g("web.test")).body === "web w1", r.stderr().slice(-1500));
    const relHeld = await api(stateDir, "POST", "/reload/web");
    check("abi: POST /reload/ID of the held release answers refused with the reason, and the earlier release still answers", relHeld.json?.result === "refused" && /built for runtime ABI/.test(relHeld.json?.reason ?? "") && (await g("web.test")).body === "web w1", relHeld.text);

    release("w3", "web w3\n");
    point("w3");
    check("abi: a release for this ABI is served again", await until("w3", async () => (await g("web.test")).body === "web w3", 10000));
    release("w4", otherAbi("web w4"));
    point("w4");
    check("abi: a second hold of the same app is said again", await until("w4 held", () => said("web") === 2, 10000) && (await g("web.test")).body === "web w3", r.stderr().slice(-1500));

    drop(root, "old-build", "legacy v2");
    check("abi: rebuilt for this ABI, the app is served by the next scan with no restart", await until("legacy", async () => (await g("legacy.test")).body === "legacy v2", 10000));
    check("abi: no worker ever failed to start in this run", !/initialization failed/.test(r.stderr()), r.stderr().slice(-1500));
  } finally {
    await r.stop();
  }
}

// ---- 15. an app's own listen port (wrangler dev.port): beside the hostname routing on the main listener ----
// Two apps on two ports and one app reached by hostname only; a port two apps ask for, a privileged port and the main listener's own port are refused (the app is still served
// by hostname); a reload adds a port, moves one from an app to another and removes one without touching the others; a keep-alive connection on one port survives the removal of
// another, and one that outlived its own port is answered 404 and closed.
{
  const freePort = async () => new Promise<number>((done) => { const srv = net.createServer(); srv.listen(0, "127.0.0.1", () => { const p = (srv.address() as net.AddressInfo).port; srv.close(() => done(p)); }); });
  const [P1, P2, P3] = [await freePort(), await freePort(), await freePort()];
  const root = join(scratch, "apps-ports");
  const wr = (name: string, port?: number) => `{"name":"${name}","routes":["${name}.test/*"],"workers_dev":false${port === undefined ? "" : `,"dev":{"port":${port}}`}}`;
  app(root, "aa", "aa v1", wr("aa", P1));
  app(root, "bb", "bb v1", wr("bb", P2));
  app(root, "cc", "cc v1", wr("cc"));
  app(root, "dd", "dd v1", wr("dd", P1));      // the same port as aa: aa keeps it (the lower id), dd is told
  app(root, "ff", "ff v1", wr("ff", 80));      // below 1024: refused, with the reason
  const stateDir = join(scratch, "state-ports");
  const r = await serve(["--rescan-ms", "200", "--remove-grace-ms", "1000"], root, {}, stateDir);
  const rows = async () => ((await api(stateDir, "GET", "/apps")).json ?? []) as any[];
  const row = async (id: string) => (await rows()).find((a) => a.id === id);
  const main = (host: string, path = "/") => get(r.port, host, path);
  const on = (port: number, host: string, path = "/") => get(port, host, path);
  try {
    check("an app's own port answers for that app", (await on(P1, "aa.test")).body === "aa v1" && (await on(P2, "bb.test")).body === "bb v1");
    check("the port wins over the Host header: bb's name on aa's port reaches aa", (await on(P1, "bb.test")).body === "aa v1" && (await on(P2, "nope.test")).body === "bb v1");
    check("an app with a port is still reached by hostname on the main listener", (await main("aa.test")).body === "aa v1" && (await main("bb.test")).body === "bb v1");
    check("an app with no port is reached by hostname only", (await main("cc.test")).body === "cc v1");
    check("the main listener keeps routing by hostname alone: an unknown name is 404", (await main("nope.test")).status === 404);
    check("the app sees its own hostname and path on its port", (await on(P1, "aa.test", "/host")).body === `aa.test:${P1}`);
    check("a second app asking for aa's port is refused, naming both, and the first keeps it",
      r.stderr().includes(`port ${P1} is held by app "aa"; app "dd" cannot have it`) && (await on(P1, "dd.test")).body === "aa v1", r.stderr().split("\n").filter((l) => l.includes("dd")).join("|"));
    check("the refused app is still served by hostname", (await main("dd.test")).body === "dd v1");
    check("a port below 1024 is refused with the reason, the app is served by hostname", /ff: port 80 is below 1024/.test(r.stderr()) && (await main("ff.test")).body === "ff v1", r.stderr().split("\n").filter((l) => l.includes("ff")).join("|"));
    check("the start lines show each port beside the routes", new RegExp(`aa -> http://aa\\.test:\\d+/ and http://127\\.0\\.0\\.1:${P1}/`).test(r.stderr()) && new RegExp(`bb -> http://bb\\.test:\\d+/ and http://127\\.0\\.0\\.1:${P2}/`).test(r.stderr()), r.stderr().split("\n").filter((l) => l.includes("->")).join("|"));
    // The reload row of the refused app carries a warning with both names; a refused port is no refusal of the app: nothing else changed, so "unchanged", and the CLI exits 0.
    const dd = await api(stateDir, "POST", "/reload/dd");
    const ddWarn = dd.json?.warnings?.[0];
    check("POST /reload/dd: unchanged, with a port warning naming both apps", dd.json?.result === "unchanged" && dd.json?.reason === null && dd.json?.warnings?.length === 1 && ddWarn?.kind === "port" && ddWarn?.port === P1 && ddWarn?.reason === 'held by app "aa"; app "dd" cannot have it', dd.text);
    check("`sproutd reload dd` exits 0 for it", cli(stateDir, "reload", "dd").status === 0);
    const ffReload = await api(stateDir, "POST", "/reload/ff");
    check("the reload row of a privileged port: a warning with the reason, the result is not refused", ffReload.json?.result !== "refused" && ffReload.json?.warnings?.[0]?.port === 80 && /^below 1024, /.test(ffReload.json?.warnings?.[0]?.reason ?? ""), ffReload.text);
    check("an app with no port asked has an empty warnings list", (await api(stateDir, "POST", "/reload/cc")).json?.warnings?.length === 0);
    // A new build of an app whose port is refused is deployed: the module result is "deployed" and the warning rides on the same row.
    app(root, "dd", "dd v2", wr("dd", P1));
    const ddNew = await until("dd v2", async () => (await main("dd.test")).body === "dd v2", 15000);
    const ddAgain = await api(stateDir, "POST", "/reload/dd");
    check("a deploy whose only trouble is its port is served by hostname, and its row still warns", ddNew && (ddAgain.json?.result === "unchanged" || ddAgain.json?.result === "deployed") && ddAgain.json?.warnings?.[0]?.port === P1, ddAgain.text);
    check("the full reload carries the warnings per app", (await api(stateDir, "POST", "/reload")).json?.results?.some((x: any) => x.id === "dd" && x.warnings?.length === 1 && x.result !== "refused"));
    const aa = await row("aa"), ddRow = await row("dd"), ffRow = await row("ff");
    check("GET /apps: port for the apps that have one, null and portRefused for the others", aa?.port === P1 && aa?.portRefused === null && ddRow?.port === null && /held by app "aa"/.test(ddRow?.portRefused ?? "") && ffRow?.port === null && /below 1024/.test(ffRow?.portRefused ?? ""), JSON.stringify([aa, ddRow, ffRow]));
    const j = JSON.parse(cli(stateDir, "list", "--json").stdout);
    check("list --json carries port and portRefused", j.apps.find((a: any) => a.id === "bb")?.port === P2 && j.apps.find((a: any) => a.id === "cc")?.port === null && typeof j.apps.find((a: any) => a.id === "dd")?.portRefused === "string");
    const vl = cli(stateDir, "list", "--verbose").stdout.split("\n").filter(Boolean);
    check("list --verbose: a PORT column", /^APP +STATE +PID +MEMORY +VERSION +PORT +HOSTS$/.test(vl[0] ?? "") && vl.some((l) => new RegExp(`^aa\\s.*\\s${P1}\\s+aa\\.test`).test(l)) && vl.some((l) => /^dd\s.*\srefused\s+dd\.test/.test(l)) && vl.some((l) => /^cc\s.*\s-\s+cc\.test/.test(l)), vl.join("|"));
    check("list without --verbose is unchanged: no port column", !/PORT/.test(cli(stateDir, "list").stdout));

    // A port the main listener has (wrangler's 8787 on a serve that listens on 8787): no refusal and no listener of its own, one info line, the app answers by hostname.
    app(root, "ee", "ee v1", wr("ee", r.port));
    check("dev.port equal to the main listener's port: the app is served by hostname, and one info line says why", await until("ee", async () => (await main("ee.test")).body === "ee v1", 10000) && await until("ee said", () => r.stderr().includes(`ee: dev.port ${r.port} is this daemon's own port; the app is reached on it by hostname, no port of its own is opened`), 5000), r.stderr().split("\n").filter((l) => l.includes("ee")).join("|"));
    const ee1 = await api(stateDir, "POST", "/reload/ee"), ee2 = await api(stateDir, "POST", "/reload/ee");
    check("its reload rows are not refused and carry no warning, however often it is reloaded", ee1.json?.result !== "refused" && ee2.json?.result === "unchanged" && ee1.json?.warnings?.length === 0 && ee2.json?.warnings?.length === 0, ee1.text + ee2.text);
    check("and the line is said once, not at every reload", (r.stderr().match(/ee: dev\.port/g) ?? []).length === 1);
    const eeRow = await row("ee");
    check("GET /apps: no port, no refusal for it; the daemon holds no extra listener (the ports verb lists only the apps with their own)", eeRow?.port === null && eeRow?.portRefused === null);
    check("and nothing was routed by port on the main listener: another app's name still reaches its own app", (await main("aa.test")).body === "aa v1");

    // Keep-alive connections: one on bb's port, one on aa's port.
    const kb = keepAlive(P2), ka = keepAlive(P1);
    check("keep-alive connections are opened on both ports", (await kb.get("bb.test"))?.body === "bb v1" && (await ka.get("aa.test"))?.body === "aa v1");

    // A reload that removes aa's port and gives it to cc, and adds one for a new app: the others are not touched.
    writeFileSync(join(root, "aa", "wrangler.jsonc"), wr("aa"));
    writeFileSync(join(root, "cc", "wrangler.jsonc"), wr("cc", P1));
    app(root, "gg", "gg v1", wr("gg", P3));
    check("a port moves from one app to another in one reload (aa gave it up, cc takes it)", await until("moved", async () => (await on(P1, "x.test")).body === "cc v1", 10000), r.stderr().split("\n").slice(-6).join("|"));
    check("dd, which asked for that port and was refused, gets it only when its holder is gone: cc took it first (the lowest id asking), dd is still refused", (await on(P1, "dd.test")).body === "cc v1" && ((await api(stateDir, "POST", "/reload/dd")).json?.warnings?.length ?? 0) === 1);
    check("a new app with a port is served on it", await until("gg", async () => (await on(P3, "x.test")).body === "gg v1", 10000));
    check("bb's port was not touched by any of it: the connection opened before is still the one answering", (await kb.get("bb.test"))?.body === "bb v1" && !kb.isClosed());
    check("aa is still reached by hostname", (await main("aa.test")).body === "aa v1");
    const stale = await ka.get("aa.test");
    check("cc answers on the port now", (await on(P1, "aa.test")).body === "cc v1");
    // The keep-alive connection on P1 was accepted by aa's listener; that listener is closed and a new one holds the port, but the connection's local port is the same: it follows the port.
    check("a keep-alive connection opened to aa's listener follows the port: it is answered by the port's current app", stale?.body === "cc v1" && !ka.isClosed(), JSON.stringify(stale));

    // A port removed: the listener closes, the other ports and the main listener stay.
    writeFileSync(join(root, "gg", "wrangler.jsonc"), wr("gg"));
    check("a port removed from an app closes", await until("closed", async () => (await on(P3, "gg.test")).status === 0, 10000));
    check("the other ports and the main listener are untouched", (await on(P2, "x.test")).body === "bb v1" && (await on(P1, "x.test")).body === "cc v1" && (await main("gg.test")).body === "gg v1");
    check("the keep-alive connection on bb's port survived the removal of another", (await kb.get("bb.test"))?.body === "bb v1" && !kb.isClosed());
    kb.close();
    ka.close();
    // The removal of an app closes its port.
    rmSync(join(root, "bb"), { recursive: true, force: true });
    check("an app that is removed gives its port up", await until("removed", async () => (await on(P2, "x.test")).status === 0, 15000));

    // A connection that outlived its own port: open one on P3 first, then remove the port again later. (A fresh port, so the 404 is the one `http` answers for a local port nobody has.)
    app(root, "hh", "hh v1", wr("hh", P3));
    check("a port added again is served", await until("hh", async () => (await on(P3, "x.test")).body === "hh v1", 10000));
    const held = keepAlive(P3);
    check("a keep-alive connection on it", (await held.get("hh.test"))?.body === "hh v1");
    writeFileSync(join(root, "hh", "wrangler.jsonc"), wr("hh"));
    check("its port closes", await until("hh closed", async () => (await on(P3, "x.test")).status === 0, 10000));
    const outlived = await held.get("hh.test");
    check("a connection that outlived its port is answered 404 and is never routed by its Host", outlived?.status === 404 && outlived.body === "app not found", JSON.stringify(outlived));
    held.close();
    check("the daemon said which ports it opened", r.stderr().includes("aa: listening on port") || new RegExp(`aa -> http://aa\\.test:\\d+/ and http://127\\.0\\.0\\.1:${P1}/`).test(r.stderr()));
  } finally { await r.stop().catch(() => 0); }

  // A restart: the ports come back from the wrangler files, with the main listener on another port.
  const r2 = await serve(["--rescan-ms", "200"], root, {}, stateDir);
  try {
    check("after a restart the ports are open again", (await get(P1, "x.test", "/")).body === "cc v1" && (await get(P3, "x.test", "/")).status === 0);
  } finally { await r2.stop().catch(() => 0); }
  // A port another program holds: refused with that reason, the daemon serves the rest.
  const taken = net.createServer();
  await new Promise<void>((done) => taken.listen(P1, "127.0.0.1", () => done()));
  const r3 = await serve(["--rescan-ms", "200"], root, {}, join(scratch, "state-ports-taken"));
  try {
    check("a port another program holds is refused, said so, and the app is served by hostname", /cc: port \d+ is already in use by another program/.test(r3.stderr()) && (await get(r3.port, "cc.test", "/")).body === "cc v1", r3.stderr().split("\n").filter((l) => l.includes("cc")).join("|"));
    const ccTaken = await api(join(scratch, "state-ports-taken"), "POST", "/reload/cc");
    check("its reload row warns with the reason and is not refused", ccTaken.json?.result !== "refused" && /^already in use by another program on /.test(ccTaken.json?.warnings?.[0]?.reason ?? ""), ccTaken.text);
  } finally { await r3.stop().catch(() => 0); taken.close(); }
  // A serve that listens beyond this machine: its warning lists the apps' own ports, which are bound on the same addresses.
  const rw = await serve(["--rescan-ms", "200", "--wide"], root, {}, join(scratch, "state-ports-wide"));
  try {
    const beyond = rw.stderr().split("\n").find((l) => l.includes("listening beyond this machine")) ?? "";
    check("the public-bind warning lists the apps' own ports", /the apps' own ports are open on the same addresses: .*\d+ \(cc\)/.test(beyond) && beyond.includes(`${P1} (cc)`), beyond);
  } finally { await rw.stop().catch(() => 0); }
  // An ordinary serve says nothing about it.
  const rl = await serve(["--rescan-ms", "200"], root, {}, join(scratch, "state-ports-local"));
  try {
    check("a loopback serve prints no public-bind warning", !rl.stderr().includes("listening beyond this machine"));
  } finally { await rl.stop().catch(() => 0); }
}

// ---- 16. the client commands' text output and --json, against a fake operator API ----
{
  const fakeDir = join(scratch, "client-fake");
  mkdirSync(fakeDir);
  const fakeSock = join(fakeDir, "api.sock");
  const fakeToken = randomBytes(32).toString("hex");
  writeFileSync(join(fakeDir, "admin.token"), fakeToken + "\n", { mode: 0o600 });
  writeFileSync(join(fakeDir, "admin.path"), fakeSock + "\n");
  writeFileSync(join(scratch, "bin/VERSION"), "2026.12.14\n");
  const send = (res: http.ServerResponse, code: number, body: string, type = "application/json") => {
    res.writeHead(code, { "Content-Type": type, "Content-Length": Buffer.byteLength(body), "Connection": "close" });
    res.end(body);
  };
  const json = (res: http.ServerResponse, code: number, value: unknown) => send(res, code, JSON.stringify(value) + "\n");
  const fake = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${fakeToken}`) return json(res, 401, { error: "a bearer token is required" });
    const url = req.url ?? "/";
    if (req.method === "GET" && url === "/status") return json(res, 200, { ok: true, pid: 11285, daemon: 11322, uptime_s: 1, listen: "127.0.0.1:8787", state: "/home/user/work/hello/.wrangler/state/sproutd", isolation: "isolation shared-uid missing=uid-per-app,landlock-abi-4,seccomp,cgroup,disk-quota", targets: ["/home/user/work/hello"], apps: 1, awake: 0 });
    if (req.method === "GET" && url === "/logs/nosuch") return json(res, 404, { error: "error unknown app" });
    if (req.method === "GET" && url === "/logs/empty") return json(res, 200, []);
    if (req.method === "GET" && url.startsWith("/logs/hello")) return json(res, 200, ["@1795452909448 hello line one", "@1795452909449 second line"]);
    if (req.method === "POST" && url === "/reload/nosuch") return json(res, 404, { ok: false, id: "nosuch", error: "no app with this id in the folders sproutd serve watches" });
    if (req.method === "POST" && url === "/reload/rel") return json(res, 200, { ok: true, id: "rel", version: "a14f9dc562ac8cd2", result: "unchanged", reason: null, warnings: [] });
    if (req.method === "POST" && url === "/reload/warn") return json(res, 200, { ok: true, id: "warn", version: "b14f9dc562ac8cd2", result: "deployed", reason: null, warnings: [{ kind: "port", port: 9001, reason: "held by app \"aa\"; app \"warn\" cannot have it" }] });
    if (req.method === "POST" && url === "/reload/bad") return json(res, 200, { ok: true, id: "bad", version: null, result: "refused", reason: "the module did not load", warnings: [] });
    if (req.method === "POST" && url === "/reload") return json(res, 200, { ok: true, apps: 2, results: [{ id: "rel", version: "a14f9dc562ac8cd2", result: "unchanged", reason: null, warnings: [] }, { id: "bad", version: null, result: "refused", reason: "the module did not load", warnings: [] }] });
    if (req.method === "GET" && url === "/tail/nosuch") return json(res, 404, { error: "error unknown app nosuch" });
    if (req.method === "GET" && url === "/tail/hello") {
      const events = [
        { type: "log", app: "hello", ts: 1, message: "hello from app" },
        { type: "request", app: "hello", ts: 2, event: "fetch", method: "GET", url: "http://hello.test/", status: 200, outcome: "ok", ms: 5.2, cpu: 0.412 },
        { type: "exception", app: "hello", ts: 3, message: "worker crashed" },
      ].map((e) => JSON.stringify(e) + "\n").join("");
      return send(res, 200, events, "application/x-ndjson");
    }
    json(res, 404, { error: "no such route" });
  });
  await new Promise<void>((done) => fake.listen(fakeSock, done));
  try {
    const fc = async (...argv: string[]) => {
      const p = Bun.spawn([sproutd, ...argv, "--state", fakeDir], { stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, status] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { stdout, stderr, status };
    };
    const row = (mark: string, step: string, value: string) => `${mark} ${step.padEnd(17)}${value}`;
    const st = await fc("status");
    const stLines = st.stdout.split("\n");
    check("status text: header, state and isolation blocks, no colour when piped", st.status === 0 && st.stderr === "" && stLines[0] === "✓ sproutd 2026.12.14   serving 1 app on 127.0.0.1:8787 · up 1 s" && stLines[1] === "  state      /home/user/work/hello/.wrangler/state/sproutd" && stLines[2] === "  isolation  shared user, open mode (not running: uid per app, landlock, seccomp, cgroup, disk quota)" && !st.stdout.includes("\x1b"), JSON.stringify(st.stdout));
    const stj = await fc("status", "--json");
    const stjd = (() => { try { return JSON.parse(stj.stdout); } catch { return null; } })();
    check("status --json: the old /status JSON document", stj.status === 0 && stjd?.ok === true && stjd.pid === 11285 && stjd.uptime_s === 1 && stjd.listen === "127.0.0.1:8787" && stjd.apps === 1 && stjd.isolation === "isolation shared-uid missing=uid-per-app,landlock-abi-4,seccomp,cgroup,disk-quota", stj.stdout);
    const he = await fc("health");
    check("health text: a check mark line and the isolation block", he.status === 0 && he.stdout === row("✓", "healthy", "1 app, 0 awake") + "\n  isolation  shared user, open mode (not running: uid per app, landlock, seccomp, cgroup, disk quota)\n", JSON.stringify(he.stdout));
    const hej = await fc("health", "--json");
    check("health --json: the old compact JSON object", hej.status === 0 && JSON.stringify(JSON.parse(hej.stdout)) === JSON.stringify({ ok: true, apps: 1, awake: 0, isolation: "isolation shared-uid missing=uid-per-app,landlock-abi-4,seccomp,cgroup,disk-quota" }), hej.stdout);
    const ln = await fc("logs", "nosuch");
    check("logs unknown: cross mark, next line on stderr, exit 1", ln.status === 1 && ln.stdout === "" && ln.stderr === "✗ no app named nosuch\n  next: sproutd list\n", JSON.stringify([ln.stdout, ln.stderr]));
    const le = await fc("logs", "empty");
    check("logs empty: nothing on stdout, not ok [], exit 0", le.status === 0 && le.stdout === "" && le.stderr === "", JSON.stringify([le.stdout, le.stderr]));
    const lh = await fc("logs", "hello");
    check("logs text: one stored line per line", lh.status === 0 && lh.stdout === "@1795452909448 hello line one\n@1795452909449 second line\n" && lh.stderr === "", JSON.stringify([lh.stdout, lh.stderr]));
    const lhj = await fc("logs", "hello", "--json");
    check("logs --json: the JSON array of the answer", lhj.status === 0 && JSON.stringify(JSON.parse(lhj.stdout)) === JSON.stringify(["@1795452909448 hello line one", "@1795452909449 second line"]), lhj.stdout);
    const rn = await fc("reload", "nosuch");
    check("reload unknown: cross mark, reason and next line on stderr, exit 1", rn.status === 1 && rn.stdout === "" && rn.stderr === "✗ no app named nosuch in the folders sproutd serve watches\n  next: sproutd list\n", JSON.stringify([rn.stdout, rn.stderr]));
    const rnj = await fc("reload", "nosuch", "--json");
    check("reload unknown --json: the old JSON error body on stdout, exit 1", rnj.status === 1 && JSON.parse(rnj.stdout).ok === false && JSON.parse(rnj.stdout).id === "nosuch" && rnj.stdout.includes("no app with this id"), JSON.stringify([rnj.stdout, rnj.stderr]));
    const rr = await fc("reload", "rel");
    check("reload ID text: a check mark row with the version", rr.status === 0 && rr.stdout === row("✓", "unchanged", "rel · a14f9dc562ac8cd2") + "\n" && rr.stderr === "", JSON.stringify([rr.stdout, rr.stderr]));
    const rrj = await fc("reload", "rel", "--json");
    check("reload ID --json: the old row JSON", rrj.status === 0 && JSON.parse(rrj.stdout).result === "unchanged" && JSON.parse(rrj.stdout).version === "a14f9dc562ac8cd2", rrj.stdout);
    const rb = await fc("reload", "bad");
    check("reload refused: cross mark on stderr with the reason, exit 1, nothing on stdout", rb.status === 1 && rb.stdout === "" && rb.stderr === row("✗", "refused", "bad") + "\n  the module did not load\n", JSON.stringify([rb.stdout, rb.stderr]));
    const rw = await fc("reload", "warn");
    check("reload with a refused port: a check mark row and a warning on stderr", rw.status === 0 && rw.stdout === row("✓", "deployed", "warn · b14f9dc562ac8cd2") + "\n" && rw.stderr === "! port 9001 refused: held by app \"aa\"; app \"warn\" cannot have it\n", JSON.stringify([rw.stdout, rw.stderr]));
    const ra = await fc("reload");
    check("reload all: one row per result, refused on stderr, exit 0", ra.status === 0 && ra.stdout === row("✓", "unchanged", "rel · a14f9dc562ac8cd2") + "\n" && ra.stderr === row("✗", "refused", "bad") + "\n  the module did not load\n", JSON.stringify([ra.stdout, ra.stderr]));
    const raj = await fc("reload", "--json");
    check("reload --json: the old results JSON", raj.status === 0 && JSON.parse(raj.stdout).ok === true && JSON.parse(raj.stdout).results?.length === 2, raj.stdout);
    const iso = await fc("isolation");
    check("isolation text: the phrase once, no ok isolation isolation", iso.status === 0 && iso.stdout === row("✓", "isolation", "shared user, open mode (not running: uid per app, landlock, seccomp, cgroup, disk quota)") + "\n" && iso.stderr === "", JSON.stringify([iso.stdout, iso.stderr]));
    const isoj = await fc("isolation", "--json");
    check("isolation --json: JSON with the raw report", isoj.status === 0 && JSON.parse(isoj.stdout).ok === true && JSON.parse(isoj.stdout).isolation.includes("shared-uid"), isoj.stdout);
    const tl = await fc("tail", "hello");
    check("tail text: a log line, a request line and an exception on stderr", tl.status === 0 && tl.stdout === "hello: hello from app\nhello: GET http://hello.test/ 200 ok · 5.2 ms · cpu 0.412 ms\n" && tl.stderr === "✗ hello: worker crashed\n", JSON.stringify([tl.stdout, tl.stderr]));
    const tlj = await fc("tail", "hello", "--json");
    const tlLines = tlj.stdout.trim().split("\n").map((l) => JSON.parse(l));
    check("tail --json: the old NDJSON lines", tlj.status === 0 && tlj.stderr === "" && tlLines.length === 3 && tlLines[0].type === "log" && tlLines[1].type === "request" && tlLines[2].type === "exception", tlj.stdout + tlj.stderr);
    const tn = await fc("tail", "nosuch");
    check("tail unknown: cross mark and next line on stderr, exit 1", tn.status === 1 && tn.stdout === "" && tn.stderr === "✗ no app named nosuch\n  next: sproutd list\n", JSON.stringify([tn.stdout, tn.stderr]));
    const noargs = spawnSync(sproutd, [], { encoding: "utf8", timeout: 20000 });
    const help = spawnSync(sproutd, ["--help"], { encoding: "utf8", timeout: 20000 });
    check("the usage line and help text list service", noargs.status === 2 && /service install \[--listen/.test(noargs.stderr) && help.status === 0 && /service install \[--listen/.test(help.stdout), noargs.stderr + help.stdout.slice(0, 400));
    check("the client text has no em dash or en dash", ![st, he, lh, rr, rw, iso, tl].some((r) => /[\u2014\u2013]/.test(r.stdout + r.stderr)));
  } finally {
    await new Promise<void>((done) => fake.close(() => done()));
  }
}

// ---- 17. an apps folder that cannot be read for a while is not "every app is gone" ----
// A scan that fails to list a folder must not remove what the daemon serves: nothing is removed while it fails, and a real removal still works once it reads again.
// A user that can read any folder (root) cannot make the folder unreadable, so the section is skipped there.
if (process.getuid?.() === 0) console.log("SKIP unreadable apps folder: running as root, which reads any folder");
else {
  const root = join(scratch, "apps-unreadable");
  app(root, "keep", "keep v1", `{"name":"keep","routes":["keep.test/*"],"workers_dev":false}`);
  app(root, "gone", "gone v1", `{"name":"gone","routes":["gone.test/*"],"workers_dev":false}`);
  const r = await serve(["--rescan-ms", "200", "--remove-grace-ms", "1000"], root);
  const g = (host: string) => get(r.port, host, "/");
  try {
    check("an apps folder: both apps are served", (await g("keep.test")).body === "keep v1" && (await g("gone.test")).body === "gone v1");
    chmodSync(root, 0o000);
    await sleep(3500);  // several rescans, and past the removal grace (1 s)
    check("an apps folder that cannot be read: its apps keep serving past the grace period", (await g("keep.test")).body === "keep v1" && (await g("gone.test")).body === "gone v1", r.stderr().slice(-400));
    check("the unreadable folder is said, and nothing was removed", r.stderr().includes("cannot read the folder") && !/removed (keep|gone)\b/.test(r.stderr()), r.stderr().slice(-400));
    chmodSync(root, 0o755);
    rmSync(join(root, "gone"), { recursive: true });
    check("once the folder reads again, a folder that is really gone is removed after the grace period", await until("gone", async () => (await g("gone.test")).status === 404, 15000) && (await g("keep.test")).body === "keep v1");
  } finally { chmodSync(root, 0o755); await r.stop().catch(() => 0); }
}

rmSync(scratch, { recursive: true, force: true });
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length, failed: checks.filter((c) => !c.ok).map((c) => c.check) }));
process.exit(passed === checks.length ? 0 : 1);
