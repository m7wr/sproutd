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
// The runs of the other sections pass --verbose, so what they read from stderr (the notes, the isolation report, the admin API line) is there.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { missingClosed } from "./closed-files";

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
symlinkSync(fixture, join(runtime, "module-a.so"));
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
  check("health: ok, with the apps and the isolation", health.status === 0 && JSON.parse(health.stdout).ok === true && JSON.parse(health.stdout).apps === 6 && /shared-uid/.test(JSON.parse(health.stdout).isolation), health.stdout + health.stderr);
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
  check("list --verbose: adds the version and the hostnames, and ends with `ok 6`", vlist.status === 0 && /^APP +STATE +PID +MEMORY +VERSION +HOSTS$/.test(VL[0] ?? "") && VL.some((l) => /^hello\s.*\b[0-9a-f]{16}\b.*hello\.test/.test(l)) && /^total \(sproutd \+ \d+ apps? awake\): /.test(VL[VL.length - 2] ?? "") && VL[VL.length - 1] === "ok 6", vlist.stdout);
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
  check("logs answers for an app", logs.status === 0 && logs.stdout.startsWith("ok ["), logs.stdout + logs.stderr);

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
  const awake = () => JSON.parse(cli(s.state, "health").stdout).awake as number;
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
    check("the default state is PROJECT/.wrangler/state/sproutd (0700), and 'sproutd health' in PROJECT finds it", f3.up && existsSync(join(dflt, "admin.token")) && (lstatSync(dflt).mode & 0o077) === 0 && inCwd.status === 0 && JSON.parse(inCwd.stdout).ok === true, f3.stderr().slice(0, 300) + inCwd.stdout + inCwd.stderr);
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
    check("and the small commands in PROJECT find that one", inCwd.status === 0 && JSON.parse(inCwd.stdout).ok === true, inCwd.stdout + inCwd.stderr);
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
  // Without --experimental the app is refused, naming the flag.
  const refused = await serve(["--rescan-ms", "200", "--reap-ms", "1500"], root);
  try {
    check("assets need --experimental: the app is refused and the flag is named", refused.stderr().includes("`assets` is only partly served") && refused.stderr().includes("--experimental") && (await get(refused.port, "site.localhost", "/")).status === 404, refused.stderr().slice(0, 500));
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
    const awakeNow = () => JSON.parse(cli(a.state, "health").stdout).awake as number;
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
    check("the default output is the serving line and one line per app, and nothing else",
      lines.length === 3 && /^sproutd: serving 2 app\(s\) on http:\/\/127\.0\.0\.1:\d+$/.test(lines[0]) && /^sproutd: {3}hello <- \S/.test(lines[1]) && /^sproutd: {3}plain <- \S/.test(lines[2]), JSON.stringify(lines));
    check("the default output has no isolation report, no admin API line, no provider notice and no notes",
      !/isolation|admin API|sandbox:|open provider|build\.json|state /.test(q.stderr()), q.stderr().slice(0, 400));
    check("the output has no colour", noColour(q.stderr()));
    check("the app still answers, and the admin socket is there", (await get(q.port, "hello.test", "/")).body === "hello v1" && existsSync(join(q.state, "admin.path")));
    check("the isolation is still asked for with the admin verb", /isolation shared-uid/.test(cli(q.state, "isolation").stdout), cli(q.state, "isolation").stdout);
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

rmSync(scratch, { recursive: true, force: true });
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length, failed: checks.filter((c) => !c.ok).map((c) => c.check) }));
process.exit(passed === checks.length ? 0 : 1);
