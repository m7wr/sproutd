#!/usr/bin/env bun
/**
 * Admin socket (B2) smoke: PAYLOAD PROBE.so. Linux, cgroup v2, systemd --user.
 *
 * PAYLOAD is a bench-distinct.ts output (native/, programs.json); PROBE.so a hostile
 * native module (a host-only fixture that is not in this repository), which must never load. Runs `native-host serve` with
 * reaping and an admin socket, then deploys, replaces, removes and routes apps live.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";

const [payloadArg, probeArg] = process.argv.slice(2);
if (!payloadArg || !probeArg) {
  console.error("usage: bun test/admin-smoke.ts PAYLOAD PROBE.so");
  process.exit(2);
}
const payload = resolve(payloadArg), probe = resolve(probeArg);
const programs = (JSON.parse(readFileSync(join(payload, "programs.json"), "utf8")) as { programs: { id: string; expected: string }[] }).programs;
const native = join(payload, "native");
const module_ = (i: number) => join(native, `app-${i}.so`);
let port = 0;
const checks: { check: string; ok: boolean; detail: string }[] = [];
const show = (d: unknown) => (typeof d === "string" ? d : JSON.stringify(d));
const check = (name: string, ok: boolean, detail: unknown = "") => {
  checks.push({ check: name, ok: !!ok, detail: show(detail).slice(0, 300) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${show(detail)}`);
};
function get(host: string, path = "/proof?x=11", method = "GET"): Promise<[number, string]> {
  return new Promise((done) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { Host: `${host}:${port}` }, timeout: 10000, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => done([res.statusCode ?? 0, Buffer.concat(chunks).toString("utf8")]));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", (error) => done([0, String(error)]));
    req.end();
  });
}
const serves = async (host: string, i: number) =>
  (await get(host)).join() === `200,${programs[i].expected}` && (await get(host, "/runtime-app")).join() === `200,proof-${programs[i].id}`;
function admin(...lines: string[]): Promise<string> {
  return new Promise((done, fail) => {
    const s = createConnection({ path: join(scratch, "admin.sock") });
    let data = "";
    s.setEncoding("utf8");
    s.on("data", (d) => (data += d));
    s.on("error", fail);
    s.on("close", () => done(data.trim()));
    s.write(lines.map((l) => l + "\n").join(""));
    s.end();
  });
}
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-admin-${process.pid}`);
mkdirSync(scratch);
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(native, name), join(scratch, name));
writeFileSync(
  join(scratch, "sproutd.conf"),
  [`runtime ${scratch}`, "state apps", "port 0", "cgroup on", "reap-ms 400", "admin admin.sock", `app p0 ${module_(0)}`, "host p0 p0.localhost", `app p1 ${module_(1)}`, "host p1 p1.localhost"].join("\n") + "\n",
);
const unit = `sb-admin-${process.pid}`;
const host = Bun.spawn(
  ["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=512M", "-p", "MemorySwapMax=0", join(native, "native-host"), "serve", join(scratch, "sproutd.conf")],
  { cwd: scratch, stdout: "pipe", stderr: Bun.file(join(scratch, "stderr.log")) },
);
function firstLine(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  const pump = async (): Promise<string> => {
    while (!buffered.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) return buffered;
      buffered += decoder.decode(value, { stream: true });
    }
    return buffered.slice(0, buffered.indexOf("\n"));
  };
  return pump();
}
try {
  port = (JSON.parse(await firstLine(host.stdout)) as { port: number }).port;
  const cgroup = readFileSync(`/proc/${host.pid}/cgroup`, "utf8").trim().split("::").pop()!.replace(/^\//, "");
  let root = join("/sys/fs/cgroup", cgroup);
  if (root.endsWith("/host")) root = root.slice(0, root.lastIndexOf("/"));
  const mode = statSync(join(scratch, "admin.sock")).mode & 0o777;
  check("admin socket is owner-only", mode === 0o600, `0o${mode.toString(8)}`);
  check("boot apps serve by hostname", (await serves("p0.localhost", 0)) && (await serves("p1.localhost", 1)));
  let out = await admin("list");
  check("list", out.endsWith("ok 2") && out.includes("app p0 ") && out.includes("p1.localhost"), out.replace(/\n/g, " | "));
  check(
    "spike endpoint absent in serve mode",
    [404, 405].includes((await get("p0.localhost", "/__spike/redeploy/0", "POST"))[0]) || (await get("127.0.0.1", "/__spike/redeploy/0", "POST"))[0] === 404,
  );
  out = await admin(`deploy p2 ${module_(2)}`, "host p2 p2.localhost");
  check("deploy a new app and route it", out === "ok deployed p2\nok" && (await serves("p2.localhost", 2)), out);
  out = await admin(`deploy p0 ${module_(3)}`);
  check("replace an awake app", out === "ok replaced p0" && (await serves("p0.localhost", 3)), out);
  out = await admin(`deploy p1 ${probe}`);
  check("hostile replacement rejected, old worker kept", out.startsWith("error rejected; previous worker retained") && (await serves("p1.localhost", 1)), out);
  out = await admin(`deploy p9 ${probe}`, "list");
  check("hostile new app rejected and not added", out.startsWith("error rejected; app not added") && !out.includes("p9") && out.endsWith("ok 3"), out.replace(/\n/g, " | "));
  await Bun.sleep(1000);
  const asleep = (await admin("list")).includes("asleep");
  out = await admin(`deploy p1 ${module_(4)}`);
  check("replace a reaped app", asleep && out === "ok replaced p1" && (await serves("p1.localhost", 4)), `asleep=${asleep} ${out}`);
  await Bun.sleep(1000);
  check("a replaced app wakes with its new module", await serves("p0.localhost", 3));
  out = await admin("remove p2");
  check("remove", out === "ok removed p2" && (await get("p2.localhost"))[0] === 404 && statSync(join(scratch, "apps", "p2")).isDirectory(), out);
  out = await admin(`deploy p2 ${module_(5)}`, "host p2 p2.localhost");
  check("redeploy a removed id", out === "ok deployed p2\nok" && (await serves("p2.localhost", 5)), out);
  out = await admin("host p0 p1.localhost", "unhost nope.localhost", "remove nope", "deploy p0 relative.so", "frobnicate", `deploy ../x ${module_(0)}`);
  check(
    "bad commands refused",
    out.split("\n").join(" | ") ===
      ["error host taken", "error unknown host", "error unknown app", "error usage: deploy ID /MODULE [/SECRETS]", "error unknown command", "error usage: deploy ID /MODULE [/SECRETS]"].join(" | "),
    out.replace(/\n/g, " | "),
  );
  // Blue/green under steady traffic: every response comes from the old or the new
  // program, none is dropped, and the app ends on the new one.
  const old = programs[5].expected, next = programs[6].expected;
  let stopped = false;
  const load = async () => {
    const out: [number, string][] = [];
    while (!stopped) out.push(await get("p2.localhost"));
    return out;
  };
  const loaders = Array.from({ length: 4 }, load);
  await Bun.sleep(300);
  const deploys = await Promise.all([admin(`deploy p2 ${module_(6)}`), admin(`deploy p2 ${module_(6)}`)]);
  await Bun.sleep(300);
  stopped = true;
  const traffic = (await Promise.all(loaders)).flat();
  const ok = traffic.filter((t) => t.join() === `200,${old}` || t.join() === `200,${next}`).length;
  check(
    "blue/green deploy under traffic",
    ok === traffic.length && traffic.length > 50 && deploys.includes("ok replaced p2") && deploys.every((d) => ["ok replaced p2", "error superseded", "error deploy in progress"].includes(d)) && (await serves("p2.localhost", 6)),
    `${ok}/${traffic.length} answered (${traffic.filter((t) => t.join() === `200,${next}`).length} new), ${JSON.stringify(deploys)}`,
  );
  await Bun.sleep(1500);
  const live = existsSync(root) ? readdirSync(root).filter((n) => n.startsWith("app-")).sort() : [];
  check("no cgroup left after reaping", live.length === 0, live);
  check("host alive", host.exitCode === null, readFileSync(join(scratch, "stderr.log"), "utf8").slice(-300));
} finally {
  try {
    host.kill();
    const exited = await Promise.race([host.exited.then(() => true), Bun.sleep(10000).then(() => false)]);
    if (!exited) { try { host.kill(9); } catch {} }
  } catch {}
  Bun.spawnSync(["systemctl", "--user", "stop", unit + ".scope"], { stdout: "ignore", stderr: "ignore" });
  rmSync(scratch, { recursive: true, force: true });
}
console.log(JSON.stringify({ checks }));
process.exit(checks.length > 0 && checks.every((c) => c.ok) ? 0 : 1);
