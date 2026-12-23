#!/usr/bin/env bun
// A queue consumer on a class default export (a WorkerEntrypoint) is delivered to, as one on a plain object is.
//
//   bun test/queue-class-smoke.ts GENERATION       (GENERATION: a built generation, out/ci/generation)
//
// The embedded transport (what `sproutd serve` and the Cloud run) called `queue()` on the raw export, so a class export, whose
// handlers live on the prototype, threw TypeError on every batch and recorded nothing. This packs the compile kit from the
// generation, compiles test/fixtures/queue-class/object and /class with it, serves both under the generation's host,
// sends two messages through each app's producer binding and requires each consumer to have recorded both.
// Linux x86-64 or arm64 (the kit packs and links for the architecture SPROUTD_TARGET names, the one the generation was built for), no root.
// Compiles two apps: a few minutes. Exit 0 when every check passes.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { kitName } from "../build/kit";
import { abiStrings, holds } from "./module-abi-strings";

const ROOT = resolve(import.meta.dir, "..");
const generation = resolve(process.argv[2] ?? "");
if (!process.argv[2] || !existsSync(join(generation, "native-host", "native-host"))) {
  console.error("usage: bun test/queue-class-smoke.ts GENERATION (a built generation: out/ci/generation)");
  process.exit(2);
}
const work = join(ROOT, "out", `queue-class-${process.pid}`);
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });

const checks: { check: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok, detail: detail.slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${ok ? "" : detail.slice(0, 400)}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const run = (cmd: string[], cwd: string) => {
  const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd, encoding: "utf8", maxBuffer: 64 << 20 });
  return { status: r.status ?? 1, out: (r.stdout ?? "") + (r.stderr ?? "") };
};

const APPS = ["object", "class"];
let server: ReturnType<typeof spawn> | undefined;
let serveLog = "";
try {
  const kitDir = join(work, "kit");
  const version = "2026.12.13";
  const pack = run(["bun", "build/kit.ts", generation, version, "--out", kitDir, "--allow-new"], ROOT);
  check("the compile kit packs from the generation", pack.status === 0, pack.out.slice(-300));
  if (pack.status !== 0) throw new Error("kit");
  mkdirSync(join(kitDir, "x"), { recursive: true });
  run(["tar", "-xzf", join(kitDir, `${kitName(version)}.tar.gz`), "-C", join(kitDir, "x")], ROOT);
  const kit = join(kitDir, "x", kitName(version));

  const out = join(work, "apps");
  const cache = process.env.SPROUTD_CACHE || join(homedir(), ".cache/sproutd");
  for (const name of APPS) {
    const c = run(["bun", "./compile", "--wrangler", join(ROOT, "test/fixtures/queue-class", name, "wrangler.jsonc"), "--out", join(out, name), "--cache", cache], kit);
    check(`the ${name} consumer compiles`, c.status === 0 && existsSync(join(out, name, "module.so")), c.out.slice(-400));
    if (c.status !== 0) throw new Error("compile");
  }

  // sproutd#200: `sproutd serve` holds an app whose module.so is for another runtime ABI, by the 64-digit ABI string both files carry
  // (src/module-abi.h). On the real files of this build: the runtime holds exactly one, the manifest's, and a module the kit compiled holds
  // it too. A compiler or linker change that hid the string would turn that check into "unknown" with no sign; this fails instead.
  const abi = String(JSON.parse(readFileSync(join(generation, "manifest.json"), "utf8")).abi ?? "");
  const runtimeAbi = abiStrings(readFileSync(join(generation, "native-host", "module-a.so")));
  check("the runtime (module-a.so) holds exactly one ABI string, the manifest's", runtimeAbi.length === 1 && runtimeAbi[0] === abi, `${JSON.stringify(runtimeAbi)} manifest ${abi}`);
  for (const name of APPS) {
    const bytes = readFileSync(join(out, name, "module.so"));
    const strings = abiStrings(bytes);
    check(`the compiled ${name} module.so holds the runtime's ABI string`, strings.includes(abi) && holds(bytes, abi), JSON.stringify(strings));
  }

  const rt = join(work, "rt");
  mkdirSync(join(work, "bin"), { recursive: true });
  mkdirSync(rt, { recursive: true });
  symlinkSync(join(generation, "native-host", "native-host"), join(work, "bin", "sproutd"));
  for (const f of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(generation, "native-host", f), join(rt, f));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const state = join(work, "state");
  server = spawn(join(work, "bin", "sproutd"), ["serve", out, "--runtime", rt, "--state", state, "--listen", `127.0.0.1:${port}`, "--shutdown-delay-ms", "0", "--verbose"], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { PATH: process.env.PATH ?? "" },
  });
  server.stderr!.on("data", (d) => (serveLog += d));

  const get = (name: string, path: string) =>
    new Promise<{ status: number; body: string }>((done) => {
      const req = http.request({ host: "127.0.0.1", port, path, headers: { Host: `${name}.localhost:${port}` }, agent: false, timeout: 20000 }, (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => done({ status: res.statusCode ?? 0, body }));
      });
      req.on("timeout", () => req.destroy());
      req.on("error", () => done({ status: 0, body: "" }));
      req.end();
    });
  const until = async (fn: () => Promise<boolean>, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) if (await fn()) return true;
    return false;
  };

  for (const name of APPS) {
    check(`${name}: the app answers`, await until(async () => (await get(name, "/")).body === "ok\n", 60000), serveLog.slice(-400));
    for (const id of ["m1", "m2"]) check(`${name}: a message is accepted by the producer binding`, (await get(name, `/enqueue?id=${id}`)).body === "queued\n");
  }
  for (const name of APPS) {
    let seen: string[] = [];
    const delivered = await until(async () => {
      try {
        seen = JSON.parse((await get(name, "/seen")).body);
      } catch {
        seen = [];
      }
      return seen.includes("seen:m1") && seen.includes("seen:m2");
    }, 40000);
    check(`${name}: the consumer was delivered both messages and recorded them`, delivered, `seen ${JSON.stringify(seen)}`);
  }
  const log = (name: string) => {
    const file = join(state, "data", `${name}.log`);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  };
  for (const name of APPS) check(`${name}: no "Uncaught (in queue)" in the app's log`, !log(name).includes("Uncaught (in queue)") && !serveLog.includes("Uncaught (in queue)"), (log(name) + serveLog).slice(-400));
} catch (error) {
  if (!checks.some((c) => !c.ok)) check("the smoke ran", false, String(error));
} finally {
  if (server?.pid) {
    server.kill("SIGTERM");
    await sleep(500);
  }
  rmSync(work, { recursive: true, force: true });
}
const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length }));
process.exit(passed === checks.length && checks.length > 0 ? 0 : 1);
