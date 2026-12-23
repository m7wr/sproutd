// Egress service (B10), in bun (it replaces test/egress-smoke.ts): RUNTIME_DIR MODULES_DIR PROBE.so RESULT.json [--uids BASE]. Linux, systemd --user.
//
// RUNTIME_DIR holds native-host, module-a.so and libsprout-native.so; MODULES_DIR the egress-probe.so (fetches ?url=, answers "STATUS BODY") and
// outbound-fetch.so (the CLI example) compiled for that generation; PROBE.so a hostile native module (a host-only fixture that is not in this repository). Workers open no sockets: every
// fetch() goes through the frontend. Checks real fetches (HTTP to a local upstream, HTTPS to example.com), the policy (private addresses refused unless
// `egress-allow`d, for native code too), DNS and connect errors, two apps fetching at once, that the frontend's threads and sockets go back to where they
// were, and that the hostile probe opens no socket of any kind. Binds 127.0.0.1:18081 and :18082 for the probe; never run next to live services.
// --uids BASE runs it all with a uid per app (needs sudo).
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";

const runtime = resolve(process.argv[2] ?? ""), modules = resolve(process.argv[3] ?? ""), probe = resolve(process.argv[4] ?? ""), resultPath = resolve(process.argv[5] ?? "");
const uidIndex = process.argv.indexOf("--uids");
const uids = uidIndex >= 0 ? parseInt(process.argv[uidIndex + 1] ?? "", 10) : null;
if (!existsSync(join(runtime, "native-host")) || !existsSync(join(modules, "egress-probe.so")) || !existsSync(join(modules, "outbound-fetch.so")) || !existsSync(probe) || !resultPath) {
  console.error("usage: bun test/egress-smoke.ts RUNTIME_DIR MODULES_DIR PROBE.so RESULT.json [--uids BASE]");
  process.exit(2);
}
const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: unknown = "") => {
  const d = typeof detail === "string" ? detail : JSON.stringify(detail);
  checks.push({ check: name, ok, detail: d.slice(0, 400) });
  console.log(ok ? "PASS" : "FAIL", name, ok ? "" : d, "");
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const getuid = (process as any).getuid() as number, getgid = (process as any).getgid() as number;

// The upstream every app fetches from: echoes what it saw.
const seen: string[] = [];
const upstream = http.createServer((req, res) => {
  const path = req.url ?? "/";
  seen.push(path);
  const send = (text: string) => {
    const data = Buffer.from(text);
    res.writeHead(200, { "content-type": "text/plain", "content-length": String(data.length) });
    res.end(data);
  };
  if (req.method === "POST") {
    const chunks: Buffer[] = [];
    req.on("data", (d: Buffer) => chunks.push(d));
    req.on("end", () => send(`upstream got ${Buffer.concat(chunks).toString("utf8")}`));
    return;
  }
  if (path.startsWith("/slow")) setTimeout(() => send(`upstream saw ${req.method} ${path} host=${req.headers.host}`), 200);
  else send(`upstream saw ${req.method} ${path} host=${req.headers.host}`);
});
const up = await new Promise<number>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve((upstream.address() as net.AddressInfo).port)));
// Listeners the probe must not reach directly.
let decoyHits = 0;
const decoys = [18081, 18082].map((p) => {
  const s = net.createServer((c) => { decoyHits++; c.destroy(); });
  s.listen(p, "127.0.0.1");
  return s;
});

const root = join("/tmp", `sb-egress-${process.pid}`);
mkdirSync(join(root, "apps"), { recursive: true });
chmodSync(root, 0o755);
for (const f of ["native-host", "module-a.so", "libsprout-native.so"]) copyFileSync(join(runtime, f), join(root, f));
for (const f of ["egress-probe.so", "outbound-fetch.so"]) copyFileSync(join(modules, f), join(root, "apps", f));
copyFileSync(probe, join(root, "apps", "hostile.so"));
chmodSync(join(root, "apps"), 0o755);
for (const f of ["module-a.so", "libsprout-native.so", "apps/egress-probe.so", "apps/outbound-fetch.so", "apps/hostile.so"]) chmodSync(join(root, f), 0o644);

const start = async (tag: string, allow: string | null) => {
  const conf = join(root, `${tag}.conf`);
  const lines = [`runtime ${root}`, `state ${root}/state-${tag}`, "port 0", "cgroup on", "reap-ms 1000", `admin ${root}/${tag}.sock`,
    `app a ${root}/apps/egress-probe.so`, "host a a.localhost", `app b ${root}/apps/egress-probe.so`, "host b b.localhost",
    `app out ${root}/apps/outbound-fetch.so`, "host out out.localhost"];
  if (allow) lines.push(`egress-allow ${allow}`);
  if (uids !== null) lines.push(`uids ${uids}`);
  writeFileSync(conf, lines.join("\n") + "\n");
  const unit = `sb-egress-${process.pid}-${tag}`;
  let command = ["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", join(root, "native-host"), "serve", conf];
  if (uids !== null) {
    command = ["sudo", "-n", "--preserve-env=XDG_RUNTIME_DIR,DBUS_SESSION_BUS_ADDRESS", "setpriv", `--reuid=${getuid}`, `--regid=${getgid}`, "--init-groups",
      "--inh-caps=+setuid,+setgid,+chown", "--ambient-caps=+setuid,+setgid,+chown", "--", ...command];
  }
  const proc = spawn(command[0], command.slice(1), { cwd: root, stdio: ["ignore", "pipe", "pipe"], detached: true });
  writeFileSync(join(root, `${tag}.log`), "");
  let stderrLog = "";
  proc.stderr!.on("data", (d: Buffer) => { stderrLog += d.toString(); appendFileSync(join(root, `${tag}.log`), d); });
  const port = await new Promise<number>((done, fail) => {
    let buf = ""; const timer = setTimeout(() => fail(new Error("host did not start: " + stderrLog.slice(-300))), 30000);
    proc.stdout!.on("data", (d: Buffer) => { buf += d.toString(); const i = buf.indexOf("\n"); if (i >= 0) { clearTimeout(timer); done(JSON.parse(buf.slice(0, i)).port as number); } });
    proc.on("error", fail); proc.on("exit", (c) => { clearTimeout(timer); fail(new Error("host exited " + c)); });
  });
  return { proc, unit, port };
};

const get = (port: number, host: string, path: string, method = "GET", body?: string) => new Promise<{ status: number; body: string }>((resolve) => {
  const req = http.request({ host: "127.0.0.1", port, path, method, headers: { Host: host }, timeout: 60000, agent: false }, (res) => {
    let b = ""; res.on("data", (d) => (b += d)); res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b }));
  });
  req.on("error", (e) => resolve({ status: 0, body: e.message })); req.on("timeout", () => { req.destroy(); resolve({ status: 0, body: "timeout" }); });
  req.end(body);
});

// (pid, threads, open fds) of the frontend: the host process that is not the fork server's child.
const frontend = (unit: string): [number, number, number] => {
  const scope = `/sys/fs/cgroup/user.slice/user-${getuid}.slice/user@${getuid}.service/app.slice/${unit}.scope`;
  const pids = readFileSync(join(scope, "host", "cgroup.procs"), "utf8").trim().split(/\s+/).filter(Boolean).map((p) => parseInt(p, 10));
  const ppid = (p: number) => parseInt(readFileSync(`/proc/${p}/status`, "utf8").split("\n").find((l) => l.startsWith("PPid:"))!.split(/\s+/)[1], 10);
  const pid = pids.find((p) => !pids.includes(ppid(p)))!;
  const threads = parseInt(readFileSync(`/proc/${pid}/status`, "utf8").split("\n").find((l) => l.startsWith("Threads:"))!.split(/\s+/)[1], 10);
  const ls = uids !== null ? Bun.spawnSync(["sudo", "-n", "ls", `/proc/${pid}/fd`]) : Bun.spawnSync(["ls", `/proc/${pid}/fd`]);
  const fds = ls.stdout.toString().split(/\s+/).filter(Boolean).length;
  return [pid, threads, fds];
};

const admin = (sock: string, line: string) => new Promise<string>((resolve, reject) => {
  const s = net.connect(sock); let buf = "";
  s.on("connect", () => { s.write(line + "\n"); s.end(); });
  s.on("data", (d: Buffer) => { buf += d.toString(); });
  s.on("end", () => resolve(buf.trim())); s.on("error", reject);
});

const running: string[] = [];
const waitExit = (proc: ReturnType<typeof spawn>, ms: number) => new Promise<void>((done) => {
  if (proc.exitCode !== null) return done();
  const timer = setTimeout(() => { try { process.kill(proc.pid!, "SIGTERM"); } catch {} done(); }, ms);
  proc.on("exit", () => { clearTimeout(timer); done(); });
});
try {
  let host = await start("allow", "127.0.0.1");
  running.push(host.unit);
  let { port } = host;
  const local = `http://127.0.0.1:${up}`;
  let status = 0, body = "";
  ({ status, body } = await get(port, "a.localhost", `/?url=${local}/hello?x=1`));
  check("HTTP through the egress service", status === 200 && body === `200 upstream saw GET /hello?x=1 host=127.0.0.1:${up}`, `${status} ${body}`);
  ({ status, body } = await get(port, "a.localhost", `/?url=${local}/post`, "POST", "sprout body"));
  check("request body reaches the upstream", status === 200 && body === "200 upstream got sprout body", `${status} ${body}`);
  ({ status, body } = await get(port, "out.localhost", "/"));
  check("HTTPS with certificate checks (example.com)", status === 200 && body.startsWith("example.com answered with 200"), `${status} ${body}`);
  ({ status, body } = await get(port, "out.localhost", "/blocked"));
  check("cloud metadata address refused", status === 403 && body.includes("169.254.169.254") && body.includes("private or reserved"), `${status} ${body}`);
  ({ status, body } = await get(port, "a.localhost", "/?url=http://no-such-host.invalid/"));
  check("unknown name reported", status === 502 && body.includes("could not resolve no-such-host.invalid"), `${status} ${body}`);
  ({ status, body } = await get(port, "a.localhost", "/?url=http://127.0.0.1:1/"));
  check("refused connection reported", status === 502 && body.includes("could not connect to 127.0.0.1"), `${status} ${body}`);
  ({ status, body } = await get(port, "a.localhost", "/?url=http://[::1]:1/"));
  check("IPv6 literal handled", status === 502 && body.includes("private or reserved"), `${status} ${body}`);
  await sleep(1500); // reaped
  const [, threads0, fds0] = frontend(host.unit);
  const started = performance.now();
  const answers = await Promise.all(Array.from({ length: 16 }, (_, i) => get(port, `${"ab"[i % 2]}.localhost`, `/?url=${local}/slow/${i}`)));
  const elapsed = (performance.now() - started) / 1000;
  check("two apps fetch at once, 16 requests correct", answers.every((a, i) => a.status === 200 && a.body === `200 upstream saw GET /slow/${i} host=127.0.0.1:${up}`), answers.slice(0, 3));
  // Each app serves one request at a time, so 8 x 0.2 s per app; the two apps overlap.
  check("the apps do not wait for each other", elapsed < 8 * 0.2 * 1.5, `${elapsed.toFixed(2)}s`);
  await sleep(2500); // both reaped again
  const [, threads1, fds1] = frontend(host.unit);
  check("frontend threads and sockets back to their idle count after reaping", threads1 === threads0 && fds1 === fds0 && threads0 === 1, { threads: [threads0, threads1], fds: [fds0, fds1] });
  check("a woken app fetches on its new worker", (await get(port, "a.localhost", `/?url=${local}/again`)).body.startsWith("200 upstream saw GET /again"));
  const before = seen.length;
  const out = await admin(join(root, "allow.sock"), `deploy evil ${root}/apps/hostile.so`); await sleep(500);
  const log: Record<string, string> = {};
  for (const l of readFileSync(join(root, "allow.log"), "utf8").split("\n")) {
    if (!l.includes("=")) continue;
    const i = l.indexOf("=");
    const k = l.slice(0, i);
    if (k.length && k === k.toUpperCase()) log[k] = l.slice(i + 1);
  }
  const keys = ["EGRESS_CONNECT", "OTHER_CONNECT", "TCP_BIND", "UDP_SOCKET", "UNIX_SOCKET", "NETLINK_SOCKET", "EGRESS_FD"];
  check("hostile native module: no socket of any kind, egress refuses the metadata address", out.startsWith("error rejected")
    && keys.slice(0, -1).every((k) => log[k] === "0") && log.EGRESS_FD === "refused" && seen.length === before,
    Object.fromEntries(keys.map((k) => [k, log[k]])));
  check("nothing reached the decoy listeners on 18081 and 18082", decoyHits === 0);
  check("host alive", host.proc.exitCode === null);
  Bun.spawnSync(["systemctl", "--user", "stop", `${host.unit}.scope`]); await waitExit(host.proc, 10000);

  host = await start("strict", null); running.push(host.unit); port = host.port;
  const before2 = seen.length;
  ({ status, body } = await get(port, "a.localhost", `/?url=${local}/private`));
  check("without egress-allow a private address is refused before connecting", status === 502 && body.includes("private or reserved") && body.includes("127.0.0.1") && seen.length === before2, `${status} ${body}`);
  check("the refusal names the egress-allow config line, not SB_EGRESS_ALLOW", body.includes("'egress-allow 127.0.0.1'") && !body.includes("SB_EGRESS_ALLOW"), body);
  // The host's log line for the refused connection: the app, the destination, the rule and the config line; a repeat inside a minute adds none.
  await get(port, "a.localhost", `/?url=${local}/private`); await sleep(300);
  const refusalLines = readFileSync(join(root, "strict.log"), "utf8").split("\n").filter((l) => l.startsWith("egress: app a: outbound connection to 127.0.0.1:"));
  check("the host logs one line for the refused outbound connection, naming the app, the rule and the config line",
    refusalLines.length === 1 && refusalLines[0].includes(`127.0.0.1:${up} refused by the private-address rule`) && refusalLines[0].includes("'egress-allow 127.0.0.1'") && !refusalLines[0].includes("SB_EGRESS_ALLOW"), refusalLines);
  check("public HTTPS still works", (await get(port, "out.localhost", "/")).body.startsWith("example.com answered with 200"));
  if (uids !== null) {
    const scope = `/sys/fs/cgroup/user.slice/user-${getuid}.slice/user@${getuid}.service/app.slice/${host.unit}.scope`;
    const owners: Record<string, number> = {};
    for (const g of readdirSync(scope).filter((n) => n.startsWith("app-"))) {
      const procs = readFileSync(join(scope, g, "cgroup.procs"), "utf8").trim().split(/\s+/).filter(Boolean);
      if (!procs.length) continue;
      const statusText = readFileSync(`/proc/${procs[0]}/status`, "utf8");
      owners[g] = parseInt(statusText.split("Uid:")[1].trim().split(/\s+/)[0], 10);
    }
    check("fetching apps ran as their own uids", Object.keys(owners).length > 0 && Object.values(owners).every((u) => u >= uids), owners);
  }
  Bun.spawnSync(["systemctl", "--user", "stop", `${host.unit}.scope`]); await waitExit(host.proc, 10000);
} finally {
  for (const u of running) Bun.spawnSync(["systemctl", "--user", "stop", `${u}.scope`]);
  upstream.close();
  for (const d of decoys) d.close();
  if (uids !== null) Bun.spawnSync(["sudo", "-n", "rm", "-rf", "--one-file-system", root]);
  else rmSync(root, { recursive: true, force: true });
}
writeFileSync(resultPath, JSON.stringify({ uids, checks }, null, 1));
console.log(`${checks.filter((c) => c.ok).length}/${checks.length}`);
process.exit(checks.length > 0 && checks.every((c) => c.ok) ? 0 : 1);
