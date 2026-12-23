/**
 * scripts/sproutd, the front command the release ships as bin/sproutd. These tests run it against a stub daemon (prints
 * its argv) and a stub kit (writes module.so from the source, refuses a source holding BROKEN), with stub buns (sproutd's
 * own in <version>/bun/bun, and one on PATH) that report a version, so they run the same on macOS and Linux with no build. The real compile and serve are run by hand
 * against a release (RELEASING.md).
 *
 * serve is quiet, as workerd is: one "compiled NAME in N s" line per compiled app and nothing for an app that is up to date. --verbose (or
 * SPROUTD_VERBOSE=1) brings back the "compiling" line, "is up to date" and the kit's notes. build prints them always.
 */
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../scripts/sproutd");
const root = mkdtempSync(join(tmpdir(), "sproutd-dispatcher-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const STUB_KIT = `
const a = process.argv;
const w = a[a.indexOf("--wrangler") + 1], o = a[a.indexOf("--out") + 1];
const fs = require("fs"), path = require("path");
const dir = path.dirname(w);
// The module is the source, plus a linked-in file when there is one (src/extra.js, which may be a symlink out of the project).
const extra = path.join(dir, "src/extra.js");
let src = fs.readFileSync(path.join(dir, "src/index.js"), "utf8") + (fs.existsSync(extra) ? fs.readFileSync(extra, "utf8") : "");
// A bundler too: every import "REL"; line of src/index.js (REL from src/) is read into the module, and a file outside the project
// is an input, listed in the inputs file as the kit writes it. A file that is not there is a bundle refusal.
const outside = [];
for (const m of src.matchAll(/^import "([^"]+)";/gm)) {
  const file = path.resolve(dir, "src", m[1]);
  if (!fs.existsSync(file)) {
    console.error(JSON.stringify({ reason: "the app did not bundle: Could not resolve: " + m[1], field: "main" }));
    process.exit(2);
  }
  src += fs.readFileSync(file, "utf8");
  const real = fs.realpathSync(file);
  if (!real.startsWith(fs.realpathSync(dir) + path.sep)) outside.push(real);
}
let inputs = [...new Set(outside)].sort().map((p) => require("crypto").createHash("sha256").update(fs.readFileSync(p)).digest("hex") + "  " + p + "\\n").join("");
// A wrangler file with assets.directory bakes that directory into the module; one outside the project is an input, as a dir: line
// with the kit's own digest (the real function, so the front command's shell digest is checked against it).
let config = {};
try { config = JSON.parse(fs.readFileSync(w, "utf8")); } catch {}
if (config.assets && config.assets.directory) {
  const assets = fs.realpathSync(path.resolve(dir, config.assets.directory));
  const digest = require(${JSON.stringify(join(import.meta.dir, "../kit/compile.ts"))}).assetsDigest(assets);
  src += " ASSETS " + digest;
  if (!assets.startsWith(fs.realpathSync(dir) + path.sep)) inputs += "dir:" + digest + "  " + assets + "\\n";
}
fs.appendFileSync(process.env.KIT_LOG + ".env", (process.env.SPROUTD_LINK_OPT ?? "-") + "\\n");
fs.appendFileSync(process.env.KIT_LOG, w + "\\n");
// A controllable compile: it logs its pid and the source it read, then waits as long as KIT_LOG.delay[.NAME] says (seconds).
const name = path.basename(dir);
fs.appendFileSync(process.env.KIT_LOG + ".starts", process.pid + " " + name + " " + src + "\\n");
for (const d of [process.env.KIT_LOG + ".delay." + name, process.env.KIT_LOG + ".delay"]) {
  if (fs.existsSync(d)) { Bun.sleepSync(Number(fs.readFileSync(d, "utf8")) * 1000); break; }
}
fs.writeFileSync(process.env.KIT_LOG + ".cache", a.includes("--cache") ? a[a.indexOf("--cache") + 1] : "");
// A compile that dies of a signal, as one the kernel kills for memory does (137).
if (src.includes("KILLED")) process.kill(process.pid, "SIGKILL");
if (src.includes("BROKEN")) {
  console.error(JSON.stringify({ reason: "the app did not compile:\\nsrc/index.js:3:7: unexpected token", field: "compile" }));
  process.exit(2);
}
fs.mkdirSync(o, { recursive: true });
fs.writeFileSync(o + "/module.so", "module of " + src);
fs.writeFileSync(o + "/build.json", JSON.stringify({ wrangler: path.basename(w) }));
fs.copyFileSync(w, o + "/wrangler.jsonc");
fs.writeFileSync(o + "/inputs", inputs);
fs.appendFileSync(process.env.KIT_LOG + ".finished", name + " " + src + "\\n");
console.error("compatibility_date: not set: using 2026-11-22");
console.log("{}");
`;

let n = 0;
const stubBun = (version: string) => `#!/bin/sh\n[ "$1" = --version ] && { echo ${version}; exit 0; }\nexec "${process.execPath}" "$@"\n`;

/**
 * A fresh install layout: <ver>/daemon/{sproutd,bin/sproutd}, <ver>/kit, <ver>/bun/bun (sproutd's own Bun, unless
 * privateBun is false: a --no-bun install), a bin dir linking to the front command, HOME, and a tools dir on PATH that
 * holds a bun only when pathBun names a version.
 */
function layout(privateBun = true, pathBun: string | null = null) {
  const dir = join(root, `t${n++}`);
  const ver = join(dir, "share/sproutd/2026.12.10");
  mkdirSync(join(ver, "daemon/bin"), { recursive: true });
  mkdirSync(join(ver, "kit"), { recursive: true });
  mkdirSync(join(dir, "bin"));
  mkdirSync(join(dir, "tools"));
  mkdirSync(join(dir, "home"));
  // TEST_SH=/bin/dash runs the front command under another shell (the Linux /bin/sh); the default is its own #!/bin/sh.
  const text = readFileSync(script, "utf8");
  writeFileSync(join(ver, "daemon/bin/sproutd"), process.env.TEST_SH ? text.replace(/^#!.*\n/, `#!${process.env.TEST_SH}\n`) : text);
  chmodSync(join(ver, "daemon/bin/sproutd"), 0o755);
  writeFileSync(join(ver, "daemon/sproutd"), `#!/bin/sh\necho "DAEMON $(basename "$0") $*"\n`);
  chmodSync(join(ver, "daemon/sproutd"), 0o755);
  writeFileSync(join(ver, "kit/compile"), STUB_KIT);
  writeFileSync(join(ver, "kit/manifest.json"), `{"version":"2026.12.10"}\n`);
  symlinkSync(join(dir, "share/sproutd/2026.12.10"), join(dir, "share/sproutd/current"));
  symlinkSync(join(dir, "share/sproutd/current/daemon/bin/sproutd"), join(dir, "bin/sproutd"));
  if (privateBun) {
    mkdirSync(join(ver, "bun"));
    writeFileSync(join(ver, "bun/bun"), stubBun("1.4.5"));
    chmodSync(join(ver, "bun/bun"), 0o755);
  }
  // The tools a run may use: the system's (sh, find, sort, ...) and, when asked, a bun on PATH that reports pathBun.
  if (pathBun !== null) {
    writeFileSync(join(dir, "tools/bun"), stubBun(pathBun));
    chmodSync(join(dir, "tools/bun"), 0o755);
  }
  return { dir, kit: join(ver, "kit"), privateBun: join(ver, "bun"), log: join(dir, "kit.log") };
}

function project(dir: string, name: string, source = "export default { fetch() { return new Response('hi') } }") {
  mkdirSync(join(dir, name, "src"), { recursive: true });
  writeFileSync(join(dir, name, "wrangler.jsonc"), `{ "name": "${name}", "main": "src/index.js" }\n`);
  writeFileSync(join(dir, name, "src/index.js"), source);
  return join(dir, name);
}

function run(l: ReturnType<typeof layout>, args: string[], extraEnv: Record<string, string> = {}) {
  const p = Bun.spawnSync([join(l.dir, "bin/sproutd"), ...args], {
    cwd: l.dir,
    env: { PATH: `${join(l.dir, "tools")}:/usr/bin:/bin`, HOME: join(l.dir, "home"), KIT_LOG: l.log, TMPDIR: l.dir, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}
const COMPILED = (name: string) => new RegExp(`^sproutd: compiled ${name} in \\d+ s\\n$`);
const compiles = (l: ReturnType<typeof layout>) => (existsSync(l.log) ? readFileSync(l.log, "utf8").split("\n").filter(Boolean).length : 0);

test("the script is POSIX sh: dash and sh parse it", () => {
  for (const sh of ["sh", "dash"]) {
    if (Bun.which(sh) === null) continue;
    expect(Bun.spawnSync([sh, "-n", script]).exitCode).toBe(0);
  }
});

test("shellcheck has nothing to say", () => {
  if (Bun.which("shellcheck") === null) return;
  const p = Bun.spawnSync(["shellcheck", "-s", "sh", "--severity=warning", script], { stdout: "pipe" });
  expect(p.stdout.toString()).toBe("");
  expect(p.exitCode).toBe(0);
});

test("other commands go to the daemon unchanged, under the name sproutd", () => {
  const l = layout(false);
  expect(run(l, ["status", "--state", "x y"]).out).toBe("DAEMON sproutd status --state x y\n");
  expect(run(l, ["list"]).out).toBe("DAEMON sproutd list\n");
  expect(run(l, ["tail", "visits"]).out).toBe("DAEMON sproutd tail visits\n");
  expect(run(l, []).out).toBe("DAEMON sproutd \n");
  expect(compiles(l)).toBe(0);
});

test("a project is compiled into PROJECT/.sproutboat/build/sproutd, then served with the arguments as given", () => {
  const l = layout();
  const p = project(l.dir, "visits");
  const r = run(l, ["serve", "--listen", "0.0.0.0:8787", "./visits", "--memory-mb", "64"]);
  expect(r.code).toBe(0);
  expect(r.out).toBe("DAEMON sproutd serve --listen 0.0.0.0:8787 ./visits --memory-mb 64\n");
  // Exactly one line: the wait is visible as one line per app, and the kit's notes (a raised compatibility_date) are not shown.
  expect(r.err).toMatch(COMPILED("visits"));
  expect(r.err.split("\n").filter(Boolean)).toHaveLength(1);
  const out = join(p, ".sproutboat/build/sproutd");
  expect(readdirSync(out).sort()).toEqual(["build.json", "module.so", "source.sha256"]);
  expect(readFileSync(join(out, "module.so"), "utf8")).toContain("module of export default");
  expect(compiles(l)).toBe(1);
  // The kit's cache (Zig and the like) is outside the install, so a re-install keeps it.
  expect(readFileSync(l.log + ".cache", "utf8")).toMatch(new RegExp(`^${join(l.dir, "home/.cache/sproutd/kit-")}[0-9a-f]{16}$`));
});

test("unchanged source compiles nothing, even with no bun; a change compiles again; going back is a cache hit", () => {
  const l = layout();
  const p = project(l.dir, "visits");
  expect(run(l, ["serve", "./visits"]).code).toBe(0);
  rmSync(l.privateBun, { recursive: true });
  const again = run(l, ["serve", "./visits/wrangler.jsonc"]);
  expect(again.code).toBe(0);
  expect(again.err).toBe(""); // an app that is up to date prints nothing
  expect(again.out).toBe("DAEMON sproutd serve ./visits/wrangler.jsonc\n");
  expect(compiles(l)).toBe(1);

  // What the daemon reads or writes at serve time is not source: no compile.
  writeFileSync(join(p, ".dev.vars"), "SECRET=1\n");
  writeFileSync(join(p, "secrets.env"), "X=1\n");
  mkdirSync(join(p, ".wrangler/state/sproutd"), { recursive: true });
  writeFileSync(join(p, ".wrangler/state/sproutd/data"), "x");
  mkdirSync(join(p, "node_modules/dep"), { recursive: true });
  writeFileSync(join(p, "node_modules/dep/index.js"), "x");
  expect(run(l, ["serve", "./visits"]).err).toBe("");

  // An edit needs a compile, and so bun. Without one the previous build is served, and the line says so (sproutd#200).
  const first = readFileSync(join(p, "src/index.js"), "utf8");
  writeFileSync(join(p, "src/index.js"), first + "\n// edited\n");
  const noBun = run(l, ["serve", "./visits"]);
  expect(noBun.code).toBe(0);
  expect(noBun.out).toBe("DAEMON sproutd serve ./visits\n");
  expect(noBun.err).toContain("no compiler installed to compile visits");
  expect(noBun.err).toContain("sproutd: visits did not compile: its previous build is kept, and served if this sproutd can run it. Fix the error above; then run sproutd serve again.");
  expect(readFileSync(join(p, ".sproutboat/build/sproutd/module.so"), "utf8")).not.toContain("// edited");
  mkdirSync(l.privateBun);
  writeFileSync(join(l.privateBun, "bun"), stubBun("1.4.5"));
  chmodSync(join(l.privateBun, "bun"), 0o755);
  expect(run(l, ["serve", "./visits"]).err).toMatch(COMPILED("visits"));
  expect(readFileSync(join(p, ".sproutboat/build/sproutd/module.so"), "utf8")).toContain("// edited");
  expect(compiles(l)).toBe(2);

  // Back to the first source: the build is in the cache, so no compile and no bun.
  writeFileSync(join(p, "src/index.js"), first);
  rmSync(l.privateBun, { recursive: true });
  const back = run(l, ["serve", "./visits"]);
  expect(back.code).toBe(0);
  expect(compiles(l)).toBe(2);
  expect(readFileSync(join(p, ".sproutboat/build/sproutd/module.so"), "utf8")).not.toContain("// edited");
});

test("the kit's version is part of the hash: a new kit compiles again", () => {
  const l = layout();
  project(l.dir, "visits");
  run(l, ["serve", "./visits"]);
  writeFileSync(join(l.kit, "manifest.json"), `{"version":"2026.12.11"}\n`);
  expect(run(l, ["serve", "./visits"]).err).toMatch(COMPILED("visits"));
  expect(compiles(l)).toBe(2);
});

test("--verbose (or SPROUTD_VERBOSE=1) brings back the compile line, the kit's notes and \"is up to date\"; the daemon gets --verbose", () => {
  const l = layout();
  project(l.dir, "visits");
  const r = run(l, ["serve", "--verbose", "./visits"]);
  expect(r.code).toBe(0);
  expect(r.out).toBe("DAEMON sproutd serve --verbose ./visits\n");
  expect(r.err.split("\n").filter(Boolean)).toEqual([
    "sproutd: compiling visits ...",
    "  compatibility_date: not set: using 2026-11-22",
    expect.stringMatching(/^sproutd: compiled visits in \d+ s$/),
  ]);
  const again = run(l, ["serve", "--verbose", "./visits"]);
  expect(again.err).toBe("sproutd: visits is up to date\n");

  // The environment does the same for the front command; the daemon reads it itself, so the arguments are as given.
  const env = layout();
  project(env.dir, "visits");
  const e = run(env, ["serve", "./visits"], { SPROUTD_VERBOSE: "1" });
  expect(e.out).toBe("DAEMON sproutd serve ./visits\n");
  expect(e.err).toContain("sproutd: compiling visits ...");
  expect(e.err).toContain("compatibility_date: not set");
  expect(run(env, ["serve", "./visits"], { SPROUTD_VERBOSE: "1" }).err).toBe("sproutd: visits is up to date\n");
  // Anything but 1 is off.
  const off = layout();
  project(off.dir, "visits");
  expect(run(off, ["serve", "./visits"], { SPROUTD_VERBOSE: "0" }).err).toMatch(COMPILED("visits"));
});

test("compiles with sproutd's own Bun by default, even with an old bun on PATH", () => {
  const l = layout(true, "1.3.14");
  project(l.dir, "visits");
  const r = run(l, ["serve", "./visits"]);
  expect(r.code).toBe(0);
  expect(compiles(l)).toBe(1);
});

test("a serve-only install (no own Bun): one clear line on how to get a compiler, and nothing is served", () => {
  const l = layout(false, "1.4.5");
  project(l.dir, "visits");
  const r = run(l, ["serve", "./visits"]);
  expect(r.code).toBe(1);
  expect(r.out).toBe("");
  expect(r.err.trim().split("\n")).toHaveLength(1);
  expect(r.err).toContain("no compiler installed to compile visits");
  expect(r.err).toContain("Re-run the installer without --no-bun");
  expect(r.err).toContain("--use-system-bun");
  expect(compiles(l)).toBe(0);
});

test("--use-system-bun (or SPROUTD_USE_SYSTEM_BUN=1): the bun on PATH, refused below 1.4.5, newer ones pass", () => {
  for (const [v, ok] of [["1.3.14", false], ["1.4.4", false], ["1.4.5", true], ["1.4.10", true], ["1.5.0-canary.1", true], ["2.0.0", true]] as const) {
    const l = layout(false, v);
    project(l.dir, "visits");
    const r = run(l, ["serve", "--use-system-bun", "./visits"]);
    expect([v, r.code]).toEqual([v, ok ? 0 : 1]);
    if (ok) expect(r.out).toBe("DAEMON sproutd serve ./visits\n"); // the flag is the front command's
    else expect(r.err).toContain(`needs Bun 1.4.5 or later, and ${join(l.dir, "tools/bun")} is ${v}`);
  }
  const env = layout(false, "1.4.4");
  project(env.dir, "visits");
  expect(run(env, ["serve", "./visits"], { SPROUTD_USE_SYSTEM_BUN: "1" }).err).toContain("is 1.4.4");
  const none = layout(true);
  project(none.dir, "visits");
  const r = run(none, ["build", "./visits", "--use-system-bun"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("bun is not on PATH");
}, 30_000); // nine runs of the front command: about 4 s alone, more than bun's default 5 s on a busy machine

test("prebuilt apps (module.so, as the kit writes them) are served as they are, with no bun and no kit", () => {
  const l = layout(false);
  rmSync(l.kit, { recursive: true });
  mkdirSync(join(l.dir, "release/visits"), { recursive: true });
  for (const f of ["module.so", "wrangler.jsonc", "build.json"]) writeFileSync(join(l.dir, "release/visits", f), "x");
  const folder = run(l, ["serve", "./release"]);
  expect(folder.code).toBe(0);
  expect(folder.out).toBe("DAEMON sproutd serve ./release\n");
  const one = run(l, ["serve", "./release/visits"]);
  expect(one.code).toBe(0);
  expect(one.out).toBe("DAEMON sproutd serve ./release/visits\n");
});

test("a folder of projects: each one is compiled, only the changed one again, and the folder is served", () => {
  const l = layout();
  project(join(l.dir, "apps"), "one");
  project(join(l.dir, "apps"), "two");
  mkdirSync(join(l.dir, "apps/notes")); // not an app: left alone
  const r = run(l, ["serve", "./apps"]);
  expect(r.code).toBe(0);
  expect(r.out).toBe("DAEMON sproutd serve ./apps\n");
  expect(r.err.split("\n").filter(Boolean).sort()).toEqual([expect.stringMatching(/^sproutd: compiled one in \d+ s$/), expect.stringMatching(/^sproutd: compiled two in \d+ s$/)]);
  expect(compiles(l)).toBe(2);
  writeFileSync(join(l.dir, "apps/two/src/index.js"), "export default { fetch() { return new Response('two') } }");
  const again = run(l, ["serve", "./apps"]);
  expect(again.err).toMatch(COMPILED("two")); // one is up to date: nothing is said of it
  expect(compiles(l)).toBe(3);
});

test("a compile error: the kit's reason with its file:line, the COMPATIBILITY.md link, a non-zero exit, nothing served", () => {
  const l = layout();
  project(l.dir, "visits", "export default {\n  fetch() {\n    BROKEN(\n");
  const r = run(l, ["serve", "./visits"]);
  expect(r.code).not.toBe(0);
  expect(r.out).toBe("");
  expect(r.err).toContain("visits did not compile");
  expect(r.err).toContain("compile: the app did not compile:");
  expect(r.err).toContain("src/index.js:3:7: unexpected token");
  expect(r.err).toContain("See COMPATIBILITY.md: https://github.com/sproutboat/sproutd/blob/main/COMPATIBILITY.md");
  expect(existsSync(join(l.dir, "visits/.sproutboat/build/sproutd/module.so"))).toBe(false);
  expect(existsSync(join(l.dir, "home/.cache/sproutd/apps")) ? readdirSync(join(l.dir, "home/.cache/sproutd/apps")).filter((f) => !f.startsWith(".")) : []).toEqual([]);
});

// sproutd#200: one project that does not compile does not stop the others.
test("a folder with one broken project: the others are served, and the broken one is named with what to do", () => {
  const l = layout();
  project(join(l.dir, "apps"), "good");
  project(join(l.dir, "apps"), "visits", "BROKEN");
  project(join(l.dir, "apps"), "web"); // after the broken one: the loop goes on past a failure
  const r = run(l, ["serve", "./apps"]);
  expect(r.code).toBe(0);
  expect(r.out).toBe("DAEMON sproutd serve ./apps\n");
  expect(r.err).toMatch(/sproutd: compiled good in \d+ s/);
  expect(r.err).toMatch(/sproutd: compiled web in \d+ s/);
  expect(existsSync(join(l.dir, "apps/web/.sproutboat/build/sproutd/module.so"))).toBe(true);
  expect(r.err).toContain("sproutd: visits did not compile:");
  expect(r.err).toContain("src/index.js:3:7: unexpected token");
  expect(r.err.trimEnd().split("\n").at(-1)).toBe("sproutd: visits is not served: it did not compile. Fix the error above; then run sproutd serve again.");
  expect(existsSync(join(l.dir, "apps/visits/.sproutboat/build/sproutd/module.so"))).toBe(false);
});

test("a broken project beside an app compiled already: the compiled one is served", () => {
  const l = layout();
  project(join(l.dir, "apps"), "visits", "BROKEN");
  mkdirSync(join(l.dir, "apps/notes"));
  for (const f of ["module.so", "wrangler.jsonc", "build.json"]) writeFileSync(join(l.dir, "apps/notes", f), "x");
  const r = run(l, ["serve", "./apps"]);
  expect(r.code).toBe(0);
  expect(r.out).toBe("DAEMON sproutd serve ./apps\n");
  expect(r.err).toContain("sproutd: visits is not served: it did not compile.");
  // The same as two targets.
  const two = run(l, ["serve", "./apps/visits", "./apps/notes"]);
  expect(two.code).toBe(0);
  expect(two.out).toBe("DAEMON sproutd serve ./apps/visits ./apps/notes\n");
});

test("a compile killed by a signal (the kernel's out-of-memory kill) is that project's failure: the others are served", () => {
  const l = layout();
  project(join(l.dir, "apps"), "good");
  project(join(l.dir, "apps"), "visits", "KILLED");
  project(join(l.dir, "apps"), "web");
  const r = run(l, ["serve", "./apps"]);
  expect(r.code).toBe(0);
  expect(r.out).toBe("DAEMON sproutd serve ./apps\n");
  expect(r.err).toMatch(/sproutd: compiled web in \d+ s/);
  expect(r.err).toContain("sproutd: visits is not served: it did not compile.");
  // Alone, it is nothing to serve: exit 1, as for any failure, not the signal's status.
  const alone = layout();
  project(alone.dir, "visits", "KILLED");
  const one = run(alone, ["serve", "./visits"]);
  expect(one.code).toBe(1);
  expect(one.out).toBe("");
});

test("a broken project beside a deployed release (current -> releases/TS): the release is served", () => {
  const l = layout();
  project(join(l.dir, "apps"), "visits", "BROKEN");
  const rel = join(l.dir, "apps/notes/releases/20261221T000000Z");
  mkdirSync(rel, { recursive: true });
  for (const f of ["module.so", "wrangler.jsonc", "build.json"]) writeFileSync(join(rel, f), "x");
  symlinkSync("releases/20261221T000000Z", join(l.dir, "apps/notes/current"));
  const r = run(l, ["serve", "./apps"]);
  expect(r.code).toBe(0);
  expect(r.out).toBe("DAEMON sproutd serve ./apps\n");
  expect(r.err).toContain("sproutd: visits is not served: it did not compile.");
});

test("nothing to serve: every project broken and none built before exits 1, and the daemon is not started", () => {
  const l = layout();
  project(join(l.dir, "apps"), "one", "BROKEN");
  project(join(l.dir, "apps"), "two", "BROKEN");
  const r = run(l, ["serve", "./apps"]);
  expect(r.code).toBe(1);
  expect(r.out).toBe("");
  expect(r.err).toContain("sproutd: one did not compile:");
  expect(r.err).toContain("sproutd: two did not compile:");
  expect(r.err).not.toContain("is not served"); // the errors say it, and the exit says it to a service manager
});

test("a project with no compile kit is named; a prebuilt app beside it is still served", () => {
  const l = layout();
  rmSync(l.kit, { recursive: true });
  project(join(l.dir, "apps"), "visits");
  mkdirSync(join(l.dir, "apps/notes"));
  for (const f of ["module.so", "wrangler.jsonc", "build.json"]) writeFileSync(join(l.dir, "apps/notes", f), "x");
  const r = run(l, ["serve", "./apps"]);
  expect(r.code).toBe(0);
  expect(r.out).toBe("DAEMON sproutd serve ./apps\n");
  expect(r.err).toContain("no compile kit found to compile visits");
  expect(r.err).toContain("sproutd: visits is not served: it did not compile. Fix the error above; then run sproutd serve again.");
  // --watch with no kit: nothing would compile on a save, so the line says to serve again and no watch loop starts.
  const w = run(l, ["serve", "--watch", "./apps"]);
  expect(w.code).toBe(0);
  expect(w.out).toBe("DAEMON sproutd serve ./apps\n");
  expect(w.err).toContain("sproutd: visits is not served: it did not compile. Fix the error above; then run sproutd serve again.");
  expect(w.err).not.toContain("next save");
  expect(w.err).not.toContain("still serves its last build");
  expect(lingering(l)).toEqual([]);
});

/** A project whose only config is a wrangler.toml (the stub kit copies the file; the real kit writes the JSON of it). */
function tomlProject(dir: string, name: string, files: string[] = ["wrangler.toml"]) {
  mkdirSync(join(dir, name, "src"), { recursive: true });
  for (const file of files) writeFileSync(join(dir, name, file), file.endsWith(".toml") ? `name = "${name}"\nmain = "src/index.js"\n` : `{ "name": "${name}", "main": "src/index.js" }\n`);
  writeFileSync(join(dir, name, "src/index.js"), "export default { fetch() { return new Response('hi') } }");
  return join(dir, name);
}
const kitFiles = (l: ReturnType<typeof layout>) => (existsSync(l.log) ? readFileSync(l.log, "utf8").split("\n").filter(Boolean).map((p) => p.split("/").pop()) : []);

test("a project with only a wrangler.toml is compiled and served; the daemon gets the JSON copy beside the module", () => {
  const l = layout();
  tomlProject(l.dir, "tomlapp");
  const r = run(l, ["serve", "./tomlapp"]);
  expect(r.code).toBe(0);
  expect(r.err).toMatch(COMPILED("tomlapp"));
  expect(r.out).toBe("DAEMON sproutd serve ./tomlapp\n");
  expect(kitFiles(l)).toEqual(["wrangler.toml"]);
  expect(existsSync(join(l.dir, "tomlapp/.sproutboat/build/sproutd/wrangler.jsonc"))).toBe(true);
  // Up to date the second time: nothing is compiled again.
  expect(run(l, ["serve", "./tomlapp"]).err).toBe("");
  expect(compiles(l)).toBe(1);
  // A file target names the TOML itself.
  expect(run(l, ["serve", "./tomlapp/wrangler.toml"]).out).toBe("DAEMON sproutd serve ./tomlapp/wrangler.toml\n");
  expect(compiles(l)).toBe(1);
}, 30000);

test("a changed wrangler.toml is a changed source: the project compiles again", () => {
  const l = layout();
  const dir = tomlProject(l.dir, "tomlapp");
  run(l, ["serve", "./tomlapp"]);
  writeFileSync(join(dir, "wrangler.toml"), 'name = "tomlapp"\nmain = "src/index.js"\n[vars]\nX = "1"\n');
  expect(run(l, ["serve", "./tomlapp"]).err).toMatch(COMPILED("tomlapp"));
  expect(compiles(l)).toBe(2);
}, 30000);

test("several config files: Wrangler's order, the first of wrangler.json, wrangler.jsonc, wrangler.toml wins and nothing is merged", () => {
  const l = layout();
  tomlProject(l.dir, "all", ["wrangler.toml", "wrangler.jsonc", "wrangler.json"]);
  tomlProject(l.dir, "two", ["wrangler.toml", "wrangler.jsonc"]);
  tomlProject(l.dir, "jsons", ["wrangler.jsonc", "wrangler.json"]);
  expect(run(l, ["build", "./all"]).code).toBe(0);
  expect(run(l, ["build", "./two"]).code).toBe(0);
  expect(run(l, ["build", "./jsons"]).code).toBe(0);
  expect(kitFiles(l)).toEqual(["wrangler.json", "wrangler.jsonc", "wrangler.json"]);
  // The JSON copy is for a TOML that was read, so a project that was read from JSON has none.
  expect(existsSync(join(l.dir, "all/.sproutboat/build/sproutd/wrangler.jsonc"))).toBe(false);
  expect(existsSync(join(l.dir, "two/.sproutboat/build/sproutd/wrangler.jsonc"))).toBe(false);
}, 30000);

test("a project that moves from wrangler.toml to wrangler.jsonc does not keep the old JSON copy", () => {
  const l = layout();
  const dir = tomlProject(l.dir, "moved");
  run(l, ["serve", "./moved"]);
  const copy = join(dir, ".sproutboat/build/sproutd/wrangler.jsonc");
  expect(existsSync(copy)).toBe(true);
  rmSync(join(dir, "wrangler.toml"));
  writeFileSync(join(dir, "wrangler.jsonc"), '{ "name": "moved", "main": "src/index.js" }\n');
  expect(run(l, ["serve", "./moved"]).err).toMatch(COMPILED("moved"));
  expect(existsSync(copy)).toBe(false);
}, 30000);

test("a folder of projects serves its wrangler.toml projects too", () => {
  const l = layout();
  mkdirSync(join(l.dir, "apps"));
  tomlProject(join(l.dir, "apps"), "toml-one");
  project(join(l.dir, "apps"), "json-one");
  const r = run(l, ["serve", "./apps"]);
  expect(r.code).toBe(0);
  expect(r.err).not.toContain("skipping");
  expect(compiles(l)).toBe(2);
  expect(existsSync(join(l.dir, "apps/toml-one/.sproutboat/build/sproutd/module.so"))).toBe(true);
}, 30000);

test("build --out of a wrangler.toml project writes wrangler.jsonc, build.json and module.so", () => {
  const l = layout();
  tomlProject(l.dir, "tomlapp");
  const r = run(l, ["build", "./tomlapp", "--out", "./release/tomlapp"]);
  expect(r.code).toBe(0);
  expect(readdirSync(join(l.dir, "release/tomlapp")).sort()).toEqual(["build.json", "module.so", "wrangler.jsonc"]);
});

test("no config file at all names the three it looks for", () => {
  const l = layout();
  mkdirSync(join(l.dir, "empty"));
  const r = run(l, ["build", "./empty"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("no wrangler.json, wrangler.jsonc or wrangler.toml");
  expect(r.err).not.toContain("not wrangler.toml");
});

test("--watch is the front command's (the daemon never sees it); option values are never taken for a target", () => {
  const l = layout();
  // A directory named like an option's value must not be compiled: `--data-dir visits` is a value, not a target.
  project(l.dir, "visits");
  const r = run(l, ["serve", "--data-dir", "visits", "--rescan-ms", "500", "--help"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("DAEMON sproutd serve --help");
  expect(r.out).toContain("-w, --watch");
  expect(compiles(l)).toBe(0);

  mkdirSync(join(l.dir, "release/visits"), { recursive: true });
  writeFileSync(join(l.dir, "release/visits/module.so"), "x");
  const w = run(l, ["serve", "--data-dir", "visits", "-w", "./release", "--listen", "8788"]);
  expect(w.code).toBe(0);
  expect(w.out).toBe("DAEMON sproutd serve --data-dir visits ./release --listen 8788\n");
  expect(compiles(l)).toBe(0);
});

test("--watch is quiet too: the watch loop says nothing unless --verbose", () => {
  const l = layout();
  project(l.dir, "visits");
  // A daemon that stays up a moment, so the watch loop beside it has started.
  const daemon = join(l.dir, "share/sproutd/2026.12.10/daemon/sproutd");
  writeFileSync(daemon, `#!/bin/sh\nsleep 2\necho "DAEMON $(basename "$0") $*"\n`);
  chmodSync(daemon, 0o755);
  const quiet = run(l, ["serve", "-w", "./visits"]);
  expect(quiet.code).toBe(0);
  expect(quiet.err).toMatch(COMPILED("visits"));
  const loud = run(l, ["serve", "-w", "--verbose", "./visits"]);
  expect(loud.code).toBe(0);
  expect(loud.out).toBe("DAEMON sproutd serve --verbose ./visits\n");
  expect(loud.err).toContain("sproutd: watching the source for changes");
}, 20_000); // two runs of a daemon that sleeps 2 s each: more than bun's default 5 s on a busy machine

test("sproutd build --out writes the compiled app; a folder of projects gives DIR/NAME each; serve DIR needs no bun", () => {
  const l = layout();
  project(l.dir, "visits");
  const one = run(l, ["build", "./visits", "--out", "./release/visits"]);
  expect(one.code).toBe(0);
  // build is run to see it: the compile line, the kit's notes and where the build went are printed without --verbose.
  expect(one.err).toContain("sproutd: compiling visits ...");
  expect(one.err).toContain("compatibility_date: not set");
  expect(one.err).toContain("sproutd: visits -> ./release/visits");
  expect(readdirSync(join(l.dir, "release/visits")).sort()).toEqual(["build.json", "module.so", "wrangler.jsonc"]);

  project(join(l.dir, "apps"), "one");
  project(join(l.dir, "apps"), "two");
  const folder = run(l, ["build", "./apps", "--out", "./dist"]);
  expect(folder.code).toBe(0);
  expect(readdirSync(join(l.dir, "dist")).sort()).toEqual(["one", "two"]);
  expect(readdirSync(join(l.dir, "dist/two")).sort()).toEqual(["build.json", "module.so", "wrangler.jsonc"]);

  rmSync(l.privateBun, { recursive: true });
  expect(run(l, ["serve", "./dist"]).out).toBe("DAEMON sproutd serve ./dist\n");
});

test("sproutd build of a folder without --out builds each project in place", () => {
  const l = layout();
  project(join(l.dir, "apps"), "one");
  project(join(l.dir, "apps"), "two");
  const r = run(l, ["build", "./apps"]);
  expect(r.code).toBe(0);
  for (const a of ["one", "two"]) expect(existsSync(join(l.dir, "apps", a, ".sproutboat/build/sproutd/module.so"))).toBe(true);
});

test("sproutd build fails on a compile error, with the link", () => {
  const l = layout();
  project(l.dir, "visits", "BROKEN");
  const r = run(l, ["build", "./visits", "--out", "./release/visits"]);
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("COMPATIBILITY.md");
  expect(existsSync(join(l.dir, "release/visits/module.so"))).toBe(false);
});

test('a project served as "." is named by its directory (messages and the build cache)', () => {
  const l = layout();
  const p = project(l.dir, "visits");
  const r = Bun.spawnSync([join(l.dir, "bin/sproutd"), "serve", "."], {
    cwd: p,
    env: { PATH: `${join(l.dir, "tools")}:/usr/bin:/bin`, HOME: join(l.dir, "home"), KIT_LOG: l.log, TMPDIR: l.dir },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(r.exitCode).toBe(0);
  expect(r.stderr.toString()).toMatch(COMPILED("visits"));
  expect(readdirSync(join(l.dir, "home/.cache/sproutd/apps")).filter((f) => !f.startsWith("."))[0]).toMatch(/^visits-[0-9a-f]{16}$/);
});

test("--version, -V and version print the release version from the VERSION file, else the install folder's name", () => {
  const l = layout(false);
  for (const a of ["--version", "-V", "version"]) {
    const r = run(l, [a]);
    expect(r.code).toBe(0);
    expect(r.out).toBe("sproutd 2026.12.10\n");
  }
  writeFileSync(join(l.dir, "share/sproutd/2026.12.10/daemon/VERSION"), "2026.12.15\n");
  expect(run(l, ["--version"]).out).toBe("sproutd 2026.12.15\n");
});

test("--version in a tarball unpacked by hand reads the folder's name", () => {
  const dir = join(root, `t${n++}`);
  const top = join(dir, "sproutd-2026.12.10-linux-x64");
  mkdirSync(join(top, "bin"), { recursive: true });
  writeFileSync(join(top, "bin/sproutd"), readFileSync(script));
  chmodSync(join(top, "bin/sproutd"), 0o755);
  const p = Bun.spawnSync([join(top, "bin/sproutd"), "--version"], { env: { PATH: "/usr/bin:/bin", HOME: dir }, stdout: "pipe" });
  expect(p.stdout.toString()).toBe("sproutd 2026.12.10\n");
});

test("--version reads a later release of the same day from the folder name (2026.12.10.1)", () => {
  const dir = join(root, `t${n++}`);
  const top = join(dir, "sproutd-2026.12.10.1-linux-x64");
  mkdirSync(join(top, "bin"), { recursive: true });
  writeFileSync(join(top, "bin/sproutd"), readFileSync(script));
  chmodSync(join(top, "bin/sproutd"), 0o755);
  const p = Bun.spawnSync([join(top, "bin/sproutd"), "--version"], { env: { PATH: "/usr/bin:/bin", HOME: dir }, stdout: "pipe" });
  expect(p.stdout.toString()).toBe("sproutd 2026.12.10.1\n");
});

test("--version reads a release candidate from the folder name (2026.12.10-rc.1, 2026.12.10.2-rc.12)", () => {
  for (const v of ["2026.12.10-rc.1", "2026.12.10.2-rc.12"]) {
    const dir = join(root, `t${n++}`);
    const top = join(dir, `sproutd-${v}-linux-x64`);
    mkdirSync(join(top, "bin"), { recursive: true });
    writeFileSync(join(top, "bin/sproutd"), readFileSync(script));
    chmodSync(join(top, "bin/sproutd"), 0o755);
    const p = Bun.spawnSync([join(top, "bin/sproutd"), "--version"], { env: { PATH: "/usr/bin:/bin", HOME: dir }, stdout: "pipe" });
    expect(p.stdout.toString()).toBe(`sproutd ${v}\n`);
  }
});

test("--version reads a release candidate from the install folder's name (<version>/daemon/bin, no VERSION file)", () => {
  const dir = join(root, `t${n++}`);
  const bin = join(dir, "share/sproutd/2026.12.10.2-rc.3/daemon/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "sproutd"), readFileSync(script));
  chmodSync(join(bin, "sproutd"), 0o755);
  const p = Bun.spawnSync([join(bin, "sproutd"), "--version"], { env: { PATH: "/usr/bin:/bin", HOME: dir }, stdout: "pipe" });
  expect(p.stdout.toString()).toBe("sproutd 2026.12.10.2-rc.3\n");
});

test("--version does not take -rc.0, -rc.01, -rc, -RC.1, -rc.1.2 or -beta.1 from a folder name", () => {
  for (const v of ["2026.12.10-rc.0", "2026.12.10-rc.01", "2026.12.10-rc", "2026.12.10-RC.1", "2026.12.10-rc.1.2", "2026.12.10-beta.1"]) {
    const dir = join(root, `t${n++}`);
    const top = join(dir, `sproutd-${v}-linux-x64`);
    mkdirSync(join(top, "bin"), { recursive: true });
    writeFileSync(join(top, "bin/sproutd"), readFileSync(script));
    chmodSync(join(top, "bin/sproutd"), 0o755);
    const p = Bun.spawnSync([join(top, "bin/sproutd"), "--version"], { env: { PATH: "/usr/bin:/bin", HOME: dir }, stdout: "pipe" });
    expect(p.stdout.toString()).toBe("sproutd unknown\n");
  }
});

test("--help is the daemon's own text, passed through; the front command adds its options, --verbose among them", () => {
  const l = layout(false);
  const daemon = join(l.dir, "share/sproutd/2026.12.10/daemon/sproutd");
  const line = "and build.json (written by 'sproutd build'). sproutd serve compiles a project first when its source changed. Add .dev.vars";
  writeFileSync(daemon, `#!/bin/sh\necho "${line}"\n`);
  chmodSync(daemon, 0o755);
  for (const args of [["--help"], ["-h"]]) {
    const r = run(l, args);
    expect(r.code).toBe(0);
    expect(r.out).toBe(line + "\n");
  }
  const serve = run(l, ["serve", "--help"]);
  expect(serve.code).toBe(0);
  expect(serve.out.startsWith(line + "\n")).toBe(true);
  expect(serve.out).toContain("--verbose");
  expect(serve.out).not.toContain("never compiles");
});

// ---- what the build hash covers (scripts/sproutd source_hash) ----

const logLines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

test("a linked-in source is source: a symlinked file's and a symlinked folder's content are hashed", () => {
  const l = layout();
  const p = project(l.dir, "visits");
  mkdirSync(join(l.dir, "shared"));
  writeFileSync(join(l.dir, "shared/extra.js"), "// one\n");
  symlinkSync(join(l.dir, "shared/extra.js"), join(p, "src/extra.js"));
  expect(run(l, ["serve", "./visits"]).err).toMatch(COMPILED("visits"));
  expect(run(l, ["serve", "./visits"]).err).toBe("");
  // The file the link points at changed, nothing inside the project did.
  writeFileSync(join(l.dir, "shared/extra.js"), "// two\n");
  expect(run(l, ["serve", "./visits"]).err).toMatch(COMPILED("visits"));
  expect(readFileSync(join(p, ".sproutboat/build/sproutd/module.so"), "utf8")).toContain("// two");
  // A linked-in folder too.
  rmSync(join(p, "src/extra.js"));
  mkdirSync(join(l.dir, "shared/dir"));
  writeFileSync(join(l.dir, "shared/dir/extra.js"), "// dir one\n");
  symlinkSync(join(l.dir, "shared/dir"), join(p, "linked"));
  expect(run(l, ["serve", "./visits"]).err).toMatch(COMPILED("visits"));
  writeFileSync(join(l.dir, "shared/dir/extra.js"), "// dir two\n");
  expect(run(l, ["serve", "./visits"]).err).toMatch(COMPILED("visits"));
  expect(compiles(l)).toBe(4);
});

test("sproutd build --out inside the project: the second build is up to date, the output is not source", () => {
  const l = layout();
  const p = project(l.dir, "visits");
  expect(run(l, ["build", "./visits", "--out", "./visits/dist"]).code).toBe(0);
  expect(existsSync(join(p, "dist/module.so"))).toBe(true);
  const again = run(l, ["build", "./visits", "--out", "./visits/dist"]);
  expect(again.code).toBe(0);
  expect(compiles(l)).toBe(1);
  // A project served from its own sources afterwards finds the same build: dist is not part of the hash either way.
  // A project served from its own sources afterwards finds the same build: dist is output, not source.
  expect(run(l, ["serve", "./visits"]).err).toBe("");
  expect(compiles(l)).toBe(1);
  expect(run(l, ["build", "./visits"]).err).toContain("sproutd: visits is up to date");
  expect(compiles(l)).toBe(1);
});

test("sproutd build --out equal to the project folder refuses before compiling and leaves the project untouched", () => {
  const l = layout();
  const app = join(l.dir, "app");
  const wrangler = `{ "name": "app", "main": "src/index.js" }\n`;
  const source = "export default { fetch() { return new Response('hi') } }\n";
  mkdirSync(join(app, "src"), { recursive: true });
  writeFileSync(join(app, "wrangler.json"), wrangler);
  writeFileSync(join(app, "src/index.js"), source);

  const r = run(l, ["build", "./app", "--out", "./app"]);
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("./app");
  expect(r.err).toContain("project folder itself");
  expect(readFileSync(join(app, "wrangler.json"), "utf8")).toBe(wrangler);
  expect(readFileSync(join(app, "src/index.js"), "utf8")).toBe(source);
  expect(existsSync(join(app, "module.so"))).toBe(false);
  expect(existsSync(join(app, "wrangler.jsonc"))).toBe(false);
  expect(compiles(l)).toBe(0);

  // Folder-of-projects form: --out ./apps maps each project to ./apps/NAME (the project folder itself).
  const alpha = join(l.dir, "apps/alpha");
  const beta = join(l.dir, "apps/beta");
  for (const [dir, name] of [[alpha, "alpha"], [beta, "beta"]] as const) {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "wrangler.json"), `{ "name": "${name}", "main": "src/index.js" }\n`);
    writeFileSync(join(dir, "src/index.js"), source);
  }
  const folder = run(l, ["build", "./apps", "--out", "./apps"]);
  expect(folder.code).not.toBe(0);
  expect(folder.err).toMatch(/\.\/apps\/(alpha|beta)/);
  expect(folder.err).toContain("project folder itself");
  for (const [dir, name] of [[alpha, "alpha"], [beta, "beta"]] as const) {
    expect(readFileSync(join(dir, "wrangler.json"), "utf8")).toBe(`{ "name": "${name}", "main": "src/index.js" }\n`);
    expect(readFileSync(join(dir, "src/index.js"), "utf8")).toBe(source);
    expect(existsSync(join(dir, "module.so"))).toBe(false);
    expect(existsSync(join(dir, "wrangler.jsonc"))).toBe(false);
  }
  expect(compiles(l)).toBe(0);
});

test("a build output reached through a symlink inside the project is output too", () => {
  const l = layout();
  const p = project(l.dir, "linked");
  const out = join(l.dir, "release-output");
  mkdirSync(out);
  symlinkSync(out, join(p, "dist"));
  expect(run(l, ["build", "./linked", "--out", "./linked/dist"]).code).toBe(0);
  expect(existsSync(join(out, "module.so"))).toBe(true);
  expect(compiles(l)).toBe(1);
  expect(run(l, ["serve", "./linked"]).err).toBe("");
  expect(compiles(l)).toBe(1);
});

test("the wrangler file the build is for is part of the hash: a second config in the same folder is its own build", () => {
  const l = layout();
  const p = project(l.dir, "visits");
  writeFileSync(join(p, "staging.jsonc"), `{ "name": "visits-staging", "main": "src/index.js" }\n`);
  expect(run(l, ["serve", "./visits/wrangler.jsonc"]).err).toMatch(COMPILED("visits"));
  expect(JSON.parse(readFileSync(join(p, ".sproutboat/build/sproutd/build.json"), "utf8")).wrangler).toBe("wrangler.jsonc");
  expect(run(l, ["serve", "./visits/staging.jsonc"]).err).toMatch(COMPILED("visits"));
  expect(JSON.parse(readFileSync(join(p, ".sproutboat/build/sproutd/build.json"), "utf8")).wrangler).toBe("staging.jsonc");
  expect(compiles(l)).toBe(2);
});

test("SPROUTD_TARGET, SPROUTD_LINK_SPLIT_KB and SPROUTD_ZIG change the module, so they are in the hash", () => {
  const l = layout();
  project(l.dir, "visits");
  run(l, ["serve", "./visits"]);
  expect(run(l, ["serve", "./visits"]).err).toBe("");
  expect(run(l, ["serve", "./visits"], { SPROUTD_TARGET: "aarch64-linux-gnu.2.31" }).err).toMatch(COMPILED("visits"));
  expect(run(l, ["serve", "./visits"], { SPROUTD_LINK_SPLIT_KB: "0" }).err).toMatch(COMPILED("visits"));
  expect(compiles(l)).toBe(3);
  // A Zig other than the kit's pinned one (SPROUTD_ZIG) is named by its path and version.
  const z = join(l.dir, "tools/zig");
  const mkzig = (version: string) => {
    writeFileSync(z, `#!/bin/sh\n[ "$1" = version ] && { echo ${version}; exit 0; }\nexit 1\n`);
    chmodSync(z, 0o755);
  };
  mkzig("0.16.0");
  expect(run(l, ["serve", "./visits"], { SPROUTD_ZIG: z }).err).toMatch(COMPILED("visits"));
  expect(run(l, ["serve", "./visits"], { SPROUTD_ZIG: z }).err).toBe("");
  mkzig("0.16.1");
  expect(run(l, ["serve", "./visits"], { SPROUTD_ZIG: z }).err).toMatch(COMPILED("visits"));
  expect(compiles(l)).toBe(5);
});

test("a Bun that is not sproutd's own is part of the hash by its version", () => {
  const l = layout(true, "1.4.5");
  project(l.dir, "visits");
  expect(run(l, ["serve", "--use-system-bun", "./visits"]).err).toMatch(COMPILED("visits"));
  expect(run(l, ["serve", "--use-system-bun", "./visits"]).err).toBe("");
  writeFileSync(join(l.dir, "tools/bun"), stubBun("1.4.6"));
  expect(run(l, ["serve", "--use-system-bun", "./visits"]).err).toMatch(COMPILED("visits"));
  // sproutd's own Bun is pinned by the release: no version lookup, so no bun is needed to find a build up to date.
  expect(compiles(l)).toBe(2);
});

test("the state directory of an earlier sproutd (PROJECT/.sproutd) is not source", () => {
  const l = layout();
  const p = project(l.dir, "visits");
  run(l, ["serve", "./visits"]);
  mkdirSync(join(p, ".sproutd/data"), { recursive: true });
  writeFileSync(join(p, ".sproutd/data/db"), "x");
  expect(run(l, ["serve", "./visits"]).err).toBe("");
  expect(compiles(l)).toBe(1);
});

test("--watch builds link for speed (SPROUTD_LINK_OPT=dev); serve and build keep the release link, and the two never share a build", () => {
  const l = layout();
  const p = project(l.dir, "visits");
  const daemon = join(l.dir, "share/sproutd/2026.12.10/daemon/sproutd");
  writeFileSync(daemon, `#!/bin/sh\necho "DAEMON $(basename "$0") $*"\n`);
  chmodSync(daemon, 0o755);
  expect(run(l, ["serve", "./visits"]).code).toBe(0);
  expect(run(l, ["serve", "--watch", "./visits"]).err).toMatch(COMPILED("visits")); // a dev build: not the release build
  expect(run(l, ["serve", "--watch", "./visits"]).err).toBe(""); // and then it is up to date
  // build is a release build: the same hash as the first serve, so it takes that build from the cache.
  expect(run(l, ["build", "./visits", "--out", "./release/visits"]).err).toContain("sproutd: visits -> ");
  expect(logLines(l.log + ".env")).toEqual(["-", "dev"]); // the release build sets no link level: the kit's default (-O3) stands
  expect(compiles(l)).toBe(2);
  expect(readFileSync(join(l.dir, "release/visits/module.so"), "utf8")).toContain("module of");
  expect(readdirSync(join(p, ".sproutboat/build/sproutd")).sort()).toEqual(["build.json", "module.so", "source.sha256"]);
  // An explicit level wins, and an unknown one is refused before anything compiles.
  expect(run(l, ["serve", "--watch", "./visits"], { SPROUTD_LINK_OPT: "release" }).err).toBe("");
  const bad = run(l, ["serve", "./visits"], { SPROUTD_LINK_OPT: "fast" });
  expect(bad.code).toBe(1);
  expect(bad.err).toContain("SPROUTD_LINK_OPT=fast");
});

// ---------------------------------------------------------------------------------------------------------------------
// serve --watch: cancel and restart. The stub kit waits as long as KIT_LOG.delay[.NAME] says and logs the pid and the
// source it read (KIT_LOG.starts), and, when it gets to the end, KIT_LOG.finished: a killed compile never gets there.
// ---------------------------------------------------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what: string, cond: () => boolean, ms = 15_000, each?: () => void) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    each?.();
    if (cond()) return;
    await sleep(20);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const starts = (l: ReturnType<typeof layout>) =>
  (existsSync(l.log + ".starts") ? readFileSync(l.log + ".starts", "utf8").split("\n").filter(Boolean) : []).map((line) => {
    const [pid, name, ...src] = line.split(" ");
    return { pid: Number(pid), name, src: src.join(" ") };
  });
const finished = (l: ReturnType<typeof layout>) => (existsSync(l.log + ".finished") ? readFileSync(l.log + ".finished", "utf8").split("\n").filter(Boolean) : []);
const setDelay = (l: ReturnType<typeof layout>, seconds: number, name?: string) => writeFileSync(`${l.log}.delay${name ? "." + name : ""}`, String(seconds));
const readModule = (p: string) => {
  try {
    return readFileSync(join(p, ".sproutboat/build/sproutd/module.so"), "utf8");
  } catch {
    return "";
  }
};
const cacheEntries = (l: ReturnType<typeof layout>) => {
  try {
    return readdirSync(join(l.dir, "home/.cache/sproutd/apps")).sort();
  } catch {
    return [];
  }
};
const lingering = (l: ReturnType<typeof layout>) => readdirSync(l.dir).filter((f) => f.startsWith("sproutd-watch."));

/** serve --watch with a stub daemon that stays up until l.dir/stop exists, and touches l.dir/up when it starts. */
function session(l: ReturnType<typeof layout>, targets: string[], extraEnv: Record<string, string> = {}) {
  const daemon = join(l.dir, "share/sproutd/2026.12.10/daemon/sproutd");
  writeFileSync(daemon, `#!/bin/sh\ntouch "${join(l.dir, "up")}"\nwhile [ ! -e "${join(l.dir, "stop")}" ]; do sleep 0.1; done\n`);
  chmodSync(daemon, 0o755);
  const p = Bun.spawn([join(l.dir, "bin/sproutd"), "serve", "--watch", ...targets], {
    cwd: l.dir,
    env: { PATH: `${join(l.dir, "tools")}:/usr/bin:/bin`, HOME: join(l.dir, "home"), KIT_LOG: l.log, TMPDIR: l.dir, SPROUTD_VERBOSE: "1", ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  let err = "";
  void (async () => {
    for await (const chunk of p.stderr) err += new TextDecoder().decode(chunk);
  })();
  return {
    p,
    err: () => err,
    up: () => waitFor("the daemon to start", () => existsSync(join(l.dir, "up"))),
    stop: async () => {
      writeFileSync(join(l.dir, "stop"), "");
      await p.exited;
    },
  };
}
const srcOf = (v: string) => `export default { fetch() { return new Response('${v}') } }`;
const writeSrc = (p: string, v: string) => writeFileSync(join(p, "src/index.js"), srcOf(v));
const moduleOf = (v: string) => `module of ${srcOf(v)}`;

test("a save during a compile kills that compile and starts again from the newest source; the stale build is never served", async () => {
  const l = layout();
  const p = project(l.dir, "visits", srcOf("v1"));
  const s = session(l, ["./visits"], { SPROUTD_WATCH: "poll" });
  await s.up();
  expect(readModule(p)).toBe(moduleOf("v1"));
  setDelay(l, 4);
  const seen = new Set<string>();
  const sample = () => seen.add(readModule(p));
  writeSrc(p, "v2");
  await waitFor("the v2 compile to start", () => starts(l).some((c) => c.src === srcOf("v2")), 15_000, sample);
  const stale = starts(l).find((c) => c.src === srcOf("v2"))!;
  expect(alive(stale.pid)).toBe(true);
  // Two more saves while it compiles; the next compiles do not wait.
  setDelay(l, 0);
  writeSrc(p, "v3");
  await sleep(100);
  writeSrc(p, "v4");
  await waitFor("the final build", () => readModule(p) === moduleOf("v4"), 15_000, sample);
  await waitFor("the kill", () => !alive(stale.pid), 5_000);
  await s.stop();
  // Only the sources that were in place when the loop looked were ever compiled, and the stale one never finished.
  expect(finished(l)).not.toContain(`visits ${srcOf("v2")}`);
  expect([...seen].filter(Boolean).sort()).toEqual([moduleOf("v1"), moduleOf("v4")].sort());
  expect(readFileSync(join(p, ".sproutboat/build/sproutd/source.sha256"), "utf8")).toHaveLength(65);
  // No half-written build and no work directory left in the cache: only the two finished builds (v1 and v4).
  const cache = cacheEntries(l);
  expect(cache.filter((e) => e.startsWith(".compile."))).toEqual([]);
  expect(cache.filter((e) => e.startsWith("visits-"))).toHaveLength(2);
  for (const e of cache) expect(readFileSync(join(l.dir, "home/.cache/sproutd/apps", e, "module.so"), "utf8")).toMatch(/^module of /);
  expect(s.err()).toContain("sproutd: visits changed while it compiled; starting again from the newest source");
  expect(lingering(l)).toEqual([]);
  for (const c of starts(l)) expect(alive(c.pid)).toBe(false);
}, 60_000);

test("a compile that finishes on a source that has changed since is dropped, not swapped in", async () => {
  const l = layout();
  stubInotify(l);
  const p = project(l.dir, "visits", srcOf("v1"));
  // Events only, and none for the second save: nothing but the finished compile wakes the loop, so it meets a source that
  // changed under it (v3) with a finished build of v2, which must not be swapped in.
  const s = session(l, ["./visits"], { SPROUTD_WATCH_POLL_S: "3600" });
  await s.up();
  await waitFor("inotifywait", () => existsSync(l.log + ".inotify"));
  await sleep(1000); // the loop's first look at the sources has been made
  setDelay(l, 1.5);
  const seen = new Set<string>();
  const sample = () => seen.add(readModule(p));
  writeSrc(p, "v2");
  writeFileSync(l.log + ".trigger", "");
  await waitFor("the v2 compile to start", () => starts(l).some((c) => c.src === srcOf("v2")), 5_000, sample);
  writeSrc(p, "v3");
  await waitFor("the v2 compile to finish", () => finished(l).includes(`visits ${srcOf("v2")}`), 8_000, sample);
  await waitFor("the drop", () => s.err().includes("sproutd: visits changed again while it compiled; that build is dropped"), 5_000, sample);
  expect(readModule(p)).toBe(moduleOf("v1"));
  // Then the event for v3: it compiles, and only that is swapped in.
  setDelay(l, 0);
  writeFileSync(l.log + ".trigger", "");
  await waitFor("the final build", () => readModule(p) === moduleOf("v3"), 8_000, sample);
  await s.stop();
  expect([...seen].filter(Boolean).sort()).toEqual([moduleOf("v1"), moduleOf("v3")].sort());
}, 60_000);

test("a failed compile keeps the last build serving, is not retried until the source changes, and a fix is built", async () => {
  const l = layout();
  const p = project(l.dir, "visits", srcOf("v1"));
  const s = session(l, ["./visits"], { SPROUTD_WATCH: "poll" });
  await s.up();
  const before = readFileSync(join(p, ".sproutboat/build/sproutd/source.sha256"), "utf8");
  writeFileSync(join(p, "src/index.js"), "BROKEN");
  await waitFor("the failure", () => s.err().includes("sproutd: visits still serves its last build"));
  expect(s.err()).toContain("sproutd: visits did not compile:");
  expect(readModule(p)).toBe(moduleOf("v1"));
  expect(readFileSync(join(p, ".sproutboat/build/sproutd/source.sha256"), "utf8")).toBe(before);
  const n = starts(l).length;
  await sleep(2500);
  expect(starts(l)).toHaveLength(n); // the same broken source is not compiled again
  expect(readModule(p)).toBe(moduleOf("v1"));
  writeSrc(p, "v2");
  await waitFor("the fix", () => readModule(p) === moduleOf("v2"));
  await s.stop();
}, 60_000);

test("--watch: a project broken at the start does not stop the others, waits for a save, and is built once fixed", async () => {
  const l = layout();
  const good = project(join(l.dir, "apps"), "good", srcOf("g1"));
  const p = project(join(l.dir, "apps"), "visits", "BROKEN");
  const s = session(l, ["./apps"], { SPROUTD_WATCH: "poll" });
  await s.up();
  expect(readModule(good)).toBe(moduleOf("g1"));
  expect(s.err()).toContain("sproutd: visits is not served: it did not compile. Fix the error above; it compiles again on the next save.");
  const n = starts(l).filter((c) => c.name === "visits").length;
  expect(n).toBe(1);
  await sleep(2500);
  expect(starts(l).filter((c) => c.name === "visits")).toHaveLength(n); // the same broken source is not compiled again
  writeSrc(p, "v2");
  await waitFor("the fix", () => readModule(p) === moduleOf("v2"));
  await s.stop();
}, 60_000);

test("two projects: one restarts while the other still builds and swaps in", async () => {
  const l = layout();
  const a = project(join(l.dir, "apps"), "a", srcOf("a1"));
  const b = project(join(l.dir, "apps"), "b", srcOf("b1"));
  // Two at once is what the test is about: the default depends on the host's memory, so it is set.
  const s = session(l, ["./apps"], { SPROUTD_WATCH: "poll", SPROUTD_WATCH_JOBS: "2" });
  await s.up();
  setDelay(l, 6, "a");
  const seen = new Set<string>();
  const sample = () => seen.add(readModule(a));
  writeSrc(a, "a2");
  await waitFor("the a2 compile to start", () => starts(l).some((c) => c.src === srcOf("a2")), 15_000, sample);
  const stale = starts(l).find((c) => c.src === srcOf("a2"))!;
  // b changes while a compiles: b builds and swaps in, a is still compiling.
  writeSrc(b, "b2");
  await waitFor("b's build", () => readModule(b) === moduleOf("b2"), 15_000, sample);
  expect(alive(stale.pid)).toBe(true);
  expect(readModule(a)).toBe(moduleOf("a1"));
  // a changes again: its compile is killed, the new one is quick, and b is untouched.
  setDelay(l, 0, "a");
  const bStarts = starts(l).filter((c) => c.name === "b").length;
  writeSrc(a, "a3");
  await waitFor("a's final build", () => readModule(a) === moduleOf("a3"), 15_000, sample);
  await waitFor("the kill", () => !alive(stale.pid), 5_000);
  await s.stop();
  expect([...seen].filter(Boolean).sort()).toEqual([moduleOf("a1"), moduleOf("a3")].sort());
  expect(finished(l)).not.toContain(`a ${srcOf("a2")}`);
  expect(starts(l).filter((c) => c.name === "b")).toHaveLength(bStarts);
  expect(readModule(b)).toBe(moduleOf("b2"));
  expect(lingering(l)).toEqual([]);
}, 60_000);

test("with no inotifywait on PATH the loop polls, and the hash decides", async () => {
  const l = layout();
  const p = project(l.dir, "visits", srcOf("v1"));
  // A PATH of the tools the script uses, without inotifywait, wherever the system keeps it.
  const farm = join(l.dir, "farm");
  mkdirSync(farm);
  for (const tool of "sh find sort tr xargs sha256sum shasum cut cat mktemp date mkdir rm mv cp cmp ls basename dirname readlink sleep kill head tail wc grep ps awk sed touch pwd tee".split(" ")) {
    const real = Bun.which(tool);
    if (real) symlinkSync(real, join(farm, tool));
  }
  symlinkSync(join(l.dir, "tools"), join(farm, "t"));
  expect(existsSync(join(farm, "inotifywait"))).toBe(false);
  const s = session(l, ["./visits"], { PATH: `${join(l.dir, "tools")}:${farm}` });
  await s.up();
  await waitFor("the loop", () => s.err().includes("sproutd: watching the source for changes"));
  expect(s.err()).toContain("sproutd: watching the source for changes\n"); // not "(inotifywait)"
  const n = compiles(l);
  writeFileSync(join(p, "README.md"), "x"); // a change is a change: it compiles
  await waitFor("the rebuild", () => compiles(l) === n + 1);
  await sleep(1500);
  expect(compiles(l)).toBe(n + 1);
  await s.stop();
}, 60_000);

/** A stand-in for inotifywait: logs its pid and arguments, and prints a line each time l.log.trigger appears. */
function stubInotify(l: ReturnType<typeof layout>) {
  const f = join(l.dir, "tools/inotifywait");
  writeFileSync(f, `#!/bin/sh\necho "$$ $*" >> "$KIT_LOG.inotify"\nwhile :; do\n  if [ -e "$KIT_LOG.trigger" ]; then rm -f "$KIT_LOG.trigger"; echo x; fi\n  sleep 0.05\ndone\n`);
  chmodSync(f, 0o755);
}

test("with inotifywait events wake the loop, the hash still decides, and the watch skips what the hash skips", async () => {
  const l = layout();
  stubInotify(l);
  const p = project(l.dir, "visits", srcOf("v1"));
  // Events only: the safety poll is an hour away.
  const s = session(l, ["./visits"], { SPROUTD_WATCH_POLL_S: "3600" });
  await s.up();
  await waitFor("inotifywait", () => existsSync(l.log + ".inotify"));
  await sleep(1000); // the loop's first look at the sources has been made
  const [pid, ...argv] = readFileSync(l.log + ".inotify", "utf8").trim().split(" ");
  expect(argv).toContain("-r");
  expect(argv).toContain("-m");
  expect(argv[argv.length - 1]).toBe("./visits");
  const skip = new RegExp(argv[argv.indexOf("--exclude") + 1]!);
  for (const hidden of ["visits/.git/HEAD", "visits/node_modules/x/index.js", "visits/.sproutboat/build/sproutd/module.so", "visits/.wrangler/state/x", "visits/.sproutd/data", "visits/.git"]) {
    expect(skip.test(hidden)).toBe(true);
  }
  for (const shown of ["visits/src/index.js", "visits/wrangler.jsonc", "visits/src/.gitignore", "visits/src/node_modules_shim.js", "visits/src/.wrangler.js"]) {
    expect(skip.test(shown)).toBe(false);
  }
  expect(s.err()).toContain("(inotifywait)");
  // A save with no event: nothing yet. (The poll is off.)
  const n = compiles(l);
  writeSrc(p, "v2");
  await sleep(2000);
  expect(compiles(l)).toBe(n);
  // The event: the build follows in well under a poll's time.
  writeFileSync(l.log + ".trigger", "");
  await waitFor("the rebuild", () => readModule(p) === moduleOf("v2"), 5_000);
  // An event with no change in the source compiles nothing.
  writeFileSync(l.log + ".trigger", "");
  await sleep(1000);
  expect(compiles(l)).toBe(n + 1);
  await s.stop();
  expect(alive(Number(pid))).toBe(false);
  expect(lingering(l)).toEqual([]);
}, 60_000);

test("with inotifywait, saves during a compile restart it too, and an inotifywait that stops falls back to polling", async () => {
  const l = layout();
  stubInotify(l);
  const p = project(l.dir, "visits", srcOf("v1"));
  const s = session(l, ["./visits"], { SPROUTD_WATCH_POLL_S: "3600" });
  await s.up();
  await waitFor("inotifywait", () => existsSync(l.log + ".inotify"));
  await sleep(1000); // the loop's first look at the sources has been made
  const pid = Number(readFileSync(l.log + ".inotify", "utf8").split(" ")[0]);
  setDelay(l, 4);
  writeSrc(p, "v2");
  writeFileSync(l.log + ".trigger", "");
  await waitFor("the v2 compile to start", () => starts(l).some((c) => c.src === srcOf("v2")), 5_000);
  const stale = starts(l).find((c) => c.src === srcOf("v2"))!;
  setDelay(l, 0);
  writeSrc(p, "v3");
  writeFileSync(l.log + ".trigger", "");
  await waitFor("the final build", () => readModule(p) === moduleOf("v3"), 8_000);
  expect(alive(stale.pid)).toBe(false);
  expect(finished(l)).not.toContain(`visits ${srcOf("v2")}`);
  // inotifywait dies (the watch limit, say): the loop says so and polls from then on.
  process.kill(pid, "SIGKILL");
  writeSrc(p, "v4");
  await waitFor("the fallback", () => s.err().includes("watching by polling every second") && readModule(p) === moduleOf("v4"), 20_000);
  await s.stop();
}, 60_000);

test("stopping serve --watch (TERM) kills a compile in flight and inotifywait, and leaves no state behind", async () => {
  const l = layout();
  stubInotify(l);
  const p = project(l.dir, "visits", srcOf("v1"));
  const s = session(l, ["./visits"], { SPROUTD_WATCH_POLL_S: "3600" });
  await s.up();
  await waitFor("inotifywait", () => existsSync(l.log + ".inotify"));
  await sleep(1000); // the loop's first look at the sources has been made
  const ino = Number(readFileSync(l.log + ".inotify", "utf8").split(" ")[0]);
  setDelay(l, 60);
  writeSrc(p, "v2");
  writeFileSync(l.log + ".trigger", "");
  await waitFor("the compile to start", () => starts(l).some((c) => c.src === srcOf("v2")), 5_000);
  const compile = starts(l).find((c) => c.src === srcOf("v2"))!;
  s.p.kill("SIGTERM");
  await s.p.exited;
  await waitFor("the children to be gone", () => !alive(compile.pid) && !alive(ino) && lingering(l).length === 0, 8_000);
  expect(cacheEntries(l).filter((e) => e.startsWith(".compile."))).toEqual([]);
  expect(readModule(p)).toBe(moduleOf("v1"));
}, 60_000);

test("with a real inotifywait, a save is built", async () => {
  if (Bun.which("inotifywait") === null) return;
  const l = layout();
  const p = project(l.dir, "visits", srcOf("v1"));
  const s = session(l, ["./visits"], { PATH: `${join(l.dir, "tools")}:${process.env.PATH}`, SPROUTD_WATCH_POLL_S: "3600" });
  await s.up();
  await waitFor("the loop", () => s.err().includes("(inotifywait)"));
  await sleep(1000);
  writeSrc(p, "v2");
  await waitFor("the rebuild", () => readModule(p) === moduleOf("v2"), 5_000);
  await s.stop();
}, 60_000);

// ---------------------------------------------------------------------------------------------------------------------
// serve --watch: how many projects compile at once. SPROUTD_MEMINFO, SPROUTD_CGROUP_ROOT and SPROUTD_PROC_CGROUP (undocumented)
// stand in for /proc/meminfo, /sys/fs/cgroup and /proc/self/cgroup, so the host's own memory never decides a test.
// ---------------------------------------------------------------------------------------------------------------------

const GIB = 1024 * 1024 * 1024;
const meminfo = (l: ReturnType<typeof layout>, availGiB: number) => {
  const f = join(l.dir, `meminfo-${availGiB}`);
  writeFileSync(f, `MemTotal:       16000000 kB\nMemFree:          100000 kB\nMemAvailable:   ${availGiB * 1024 * 1024} kB\nBuffers:           10000 kB\n`);
  return f;
};
/** A cgroup v2 tree whose current cgroup (/work/app) says `own` and whose parent (/work) says `parent`; "max" is no limit. */
const cgroupV2 = (l: ReturnType<typeof layout>, own: string, parent = "max") => {
  const root = join(l.dir, "cgroup");
  mkdirSync(join(root, "work/app"), { recursive: true });
  writeFileSync(join(root, "work/app/memory.max"), `${own}\n`);
  writeFileSync(join(root, "work/memory.max"), `${parent}\n`);
  const proc = join(l.dir, "proc-cgroup");
  writeFileSync(proc, "0::/work/app\n");
  return { SPROUTD_CGROUP_ROOT: root, SPROUTD_PROC_CGROUP: proc };
};

/** The line the watch loop prints for the default, from a --watch --verbose session started in this environment. */
async function watchJobs(env: Record<string, string>) {
  const l = layout();
  project(l.dir, "visits", srcOf("v1"));
  const s = session(l, ["./visits"], { SPROUTD_WATCH: "poll", ...env });
  await s.up();
  await waitFor("the jobs line", () => /compiling up to \d+ projects at once/.test(s.err()));
  await s.stop();
  return s.err().match(/compiling up to (\d+) projects at once/)![1];
}
const NO_CGROUP = { SPROUTD_CGROUP_ROOT: "/nonexistent-cgroup", SPROUTD_PROC_CGROUP: "/nonexistent-proc-cgroup" };

test("--watch compiles two projects at once when MemAvailable is big and the cgroup is unlimited", async () => {
  const l = layout();
  expect(await watchJobs({ SPROUTD_MEMINFO: meminfo(l, 8), ...cgroupV2(l, "max") })).toBe("2");
}, 30_000);

test("--watch compiles one project at a time when MemAvailable is small", async () => {
  const l = layout();
  expect(await watchJobs({ SPROUTD_MEMINFO: meminfo(l, 2), ...cgroupV2(l, "max") })).toBe("1");
}, 30_000);

test("--watch compiles one project at a time when the cgroup limit is small, its own or a parent's, though MemAvailable is big", async () => {
  const l = layout();
  expect(await watchJobs({ SPROUTD_MEMINFO: meminfo(l, 8), ...cgroupV2(l, String(1 * GIB)) })).toBe("1");
  expect(await watchJobs({ SPROUTD_MEMINFO: meminfo(l, 8), ...cgroupV2(l, "max", String(1 * GIB)) })).toBe("1");
  // A limit with room for two compiles does not lower it.
  expect(await watchJobs({ SPROUTD_MEMINFO: meminfo(l, 8), ...cgroupV2(l, String(4 * GIB)) })).toBe("2");
}, 60_000);

test("--watch reads a cgroup v1 limit when there is no v2 one", async () => {
  const l = layout();
  const root = join(l.dir, "cgroup1");
  mkdirSync(join(root, "memory/work"), { recursive: true });
  writeFileSync(join(root, "memory/work/memory.limit_in_bytes"), `${1 * GIB}\n`);
  const proc = join(l.dir, "proc-cgroup1");
  writeFileSync(proc, "12:cpu,cpuacct:/work\n4:memory:/work\n");
  expect(await watchJobs({ SPROUTD_MEMINFO: meminfo(l, 8), SPROUTD_CGROUP_ROOT: root, SPROUTD_PROC_CGROUP: proc })).toBe("1");
  // v1's "no limit" is a huge number.
  writeFileSync(join(root, "memory/work/memory.limit_in_bytes"), "9223372036854771712\n");
  expect(await watchJobs({ SPROUTD_MEMINFO: meminfo(l, 8), SPROUTD_CGROUP_ROOT: root, SPROUTD_PROC_CGROUP: proc })).toBe("2");
}, 60_000);

test("--watch compiles one project at a time when neither meminfo nor a cgroup can be read", async () => {
  expect(await watchJobs({ SPROUTD_MEMINFO: "/nonexistent-meminfo", ...NO_CGROUP })).toBe("1");
  // An unlimited cgroup alone is no number either.
  const l = layout();
  expect(await watchJobs({ SPROUTD_MEMINFO: "/nonexistent-meminfo", ...cgroupV2(l, "max") })).toBe("1");
}, 60_000);

test("SPROUTD_WATCH_JOBS wins over the memory the host has; a bad value falls back to the default", async () => {
  const l = layout();
  const small = { SPROUTD_MEMINFO: meminfo(l, 1), ...NO_CGROUP };
  const big = { SPROUTD_MEMINFO: meminfo(l, 8), ...cgroupV2(l, "max") };
  expect(await watchJobs({ ...small, SPROUTD_WATCH_JOBS: "3" })).toBe("3");
  expect(await watchJobs({ ...big, SPROUTD_WATCH_JOBS: "1" })).toBe("1");
  expect(await watchJobs({ ...small, SPROUTD_WATCH_JOBS: "many" })).toBe("1");
  expect(await watchJobs({ ...big, SPROUTD_WATCH_JOBS: "0" })).toBe("2");
}, 90_000);

// ---------------------------------------------------------------------------------------------------------------------
// Files an app imports from outside its folder (a monorepo's ../shared): the kit lists them in `inputs`, and the hash, the
// build cache and --watch cover them.
// ---------------------------------------------------------------------------------------------------------------------

/** mono/shared/util.js and mono/other.js (nothing imports it) beside two apps that import ../shared. Sources have no newline: the stub puts them on one log line. */
function monorepo(l: ReturnType<typeof layout>) {
  mkdirSync(join(l.dir, "mono/shared"), { recursive: true });
  writeFileSync(join(l.dir, "mono/shared/util.js"), "// shared one");
  writeFileSync(join(l.dir, "mono/other.js"), "// other one");
  const imp = (v: string) => `import "../../../shared/util.js"; // ${v}`;
  return {
    shared: join(l.dir, "mono/shared/util.js"),
    other: join(l.dir, "mono/other.js"),
    a: project(join(l.dir, "mono/apps"), "a", imp("a")),
    b: project(join(l.dir, "mono/apps"), "b", imp("b")),
  };
}
const bothCompiled = (err: string) => err.includes("compiled a in") && err.includes("compiled b in");

test("an edit to a file two apps import from ../shared rebuilds both; an unrelated outside file rebuilds neither", () => {
  const l = layout();
  const m = monorepo(l);
  expect(bothCompiled(run(l, ["serve", "./mono/apps"]).err)).toBe(true);
  // The list is kept with the build, as the kit wrote it: the real path of the one outside file.
  const kept = readFileSync(join(m.a, ".sproutboat/build/sproutd/inputs"), "utf8");
  expect(kept).toMatch(new RegExp(`^[0-9a-f]{64}  ${realpathSync(m.shared)}\\n$`));
  expect(readFileSync(join(m.a, ".sproutboat/build/sproutd/module.so"), "utf8")).toContain("// shared one");
  // Unchanged: the hash that includes the list is the hash the build was stored under (no compile on the second run).
  expect(run(l, ["serve", "./mono/apps"]).err).toBe("");
  expect(compiles(l)).toBe(2);
  // A file nothing imports: neither app is stale.
  writeFileSync(m.other, "// other two");
  expect(run(l, ["serve", "./mono/apps"]).err).toBe("");
  expect(compiles(l)).toBe(2);
  // The shared file: both apps are, in serve ...
  writeFileSync(m.shared, "// shared two");
  expect(bothCompiled(run(l, ["serve", "./mono/apps"]).err)).toBe(true);
  expect(readFileSync(join(m.b, ".sproutboat/build/sproutd/module.so"), "utf8")).toContain("// shared two");
  expect(compiles(l)).toBe(4);
  // ... and in build: an up-to-date app says so, a stale one compiles.
  expect(run(l, ["build", "./mono/apps/a"]).err).toContain("sproutd: a is up to date");
  writeFileSync(m.shared, "// shared three");
  const built = run(l, ["build", "./mono/apps/a"]);
  expect(built.err).toContain("sproutd: compiled a in");
  expect(readFileSync(join(m.a, ".sproutboat/build/sproutd/module.so"), "utf8")).toContain("// shared three");
});

test("a deleted shared file is a change, not an error in the hash: the compile says what is missing, and dropping the import builds", () => {
  const l = layout();
  const m = monorepo(l);
  expect(bothCompiled(run(l, ["serve", "./mono/apps"]).err)).toBe(true);
  rmSync(m.shared);
  const gone = run(l, ["serve", "./mono/apps"]);
  expect(gone.code).toBe(0); // a keeps its previous build, so there is something to serve (sproutd#200)
  expect(gone.out).toBe("DAEMON sproutd serve ./mono/apps\n");
  expect(gone.err).toContain("sproutd: a did not compile:");
  expect(gone.err).toContain("Could not resolve: ../../../shared/util.js");
  expect(gone.err).not.toMatch(/No such file|cannot open/);
  // The app that no longer imports it builds; its list is gone with the import.
  writeFileSync(join(m.a, "src/index.js"), "// a without the import");
  const fixed = run(l, ["serve", "./mono/apps/a"]);
  expect(fixed.code).toBe(0);
  expect(fixed.err).toMatch(COMPILED("a"));
  expect(existsSync(join(m.a, ".sproutboat/build/sproutd/inputs"))).toBe(false);
  expect(run(l, ["serve", "./mono/apps/a"]).err).toBe("");
  // The file comes back with other content: the app that imports it builds again.
  writeFileSync(m.shared, "// shared back");
  const back = run(l, ["serve", "./mono/apps/b"]);
  expect(back.code).toBe(0);
  expect(back.err).toMatch(COMPILED("b"));
});

test("a new import of an outside file is seen through the importing file, and the new file is then part of the hash", () => {
  const l = layout();
  const m = monorepo(l);
  writeFileSync(join(m.a, "src/index.js"), "// a, no import");
  expect(run(l, ["serve", "./mono/apps/a"]).err).toMatch(COMPILED("a"));
  expect(existsSync(join(m.a, ".sproutboat/build/sproutd/inputs"))).toBe(false);
  writeFileSync(join(m.a, "src/index.js"), 'import "../../../shared/util.js"; // a');
  expect(run(l, ["serve", "./mono/apps/a"]).err).toMatch(COMPILED("a"));
  expect(readFileSync(join(m.a, ".sproutboat/build/sproutd/inputs"), "utf8")).toContain(realpathSync(m.shared));
  writeFileSync(m.shared, "// shared two");
  expect(run(l, ["serve", "./mono/apps/a"]).err).toMatch(COMPILED("a"));
});

test("the build cache holds an app's outside files too: a build is reused only while they are the ones it read", () => {
  const l = layout();
  const m = monorepo(l);
  expect(run(l, ["serve", "./mono/apps/a"]).err).toMatch(COMPILED("a"));
  // The project's own build is gone, the shared file is as it was: the cache entry serves.
  rmSync(join(m.a, ".sproutboat"), { recursive: true });
  expect(run(l, ["serve", "./mono/apps/a"]).err).toBe("");
  expect(compiles(l)).toBe(1);
  expect(readFileSync(join(m.a, ".sproutboat/build/sproutd/module.so"), "utf8")).toContain("// shared one");
  expect(existsSync(join(m.a, ".sproutboat/build/sproutd/inputs"))).toBe(true);
  // The shared file changed (a second checkout with other shared code, say): the entry is stale and compiles again.
  rmSync(join(m.a, ".sproutboat"), { recursive: true });
  writeFileSync(m.shared, "// shared two");
  expect(run(l, ["serve", "./mono/apps/a"]).err).toMatch(COMPILED("a"));
  expect(readFileSync(join(m.a, ".sproutboat/build/sproutd/module.so"), "utf8")).toContain("// shared two");
  // build --out takes the same rule.
  expect(run(l, ["build", "./mono/apps/b", "--out", "./release/b"]).err).toContain("sproutd: compiling b ...");
  writeFileSync(m.shared, "// shared three");
  expect(run(l, ["build", "./mono/apps/b", "--out", "./release/b"]).err).toContain("sproutd: compiling b ...");
  expect(readFileSync(join(l.dir, "release/b/module.so"), "utf8")).toContain("// shared three");
});

test("--watch rebuilds both apps when the shared file they import changes, and neither when an unrelated outside file does", async () => {
  const l = layout();
  const m = monorepo(l);
  const s = session(l, ["./mono/apps"], { SPROUTD_WATCH: "poll", SPROUTD_WATCH_JOBS: "2" });
  await s.up();
  expect(readModule(m.a)).toContain("// shared one");
  const n = starts(l).length;
  writeFileSync(m.other, "// other two");
  await sleep(2500);
  expect(starts(l)).toHaveLength(n);
  writeFileSync(m.shared, "// shared two");
  await waitFor("both rebuilds", () => readModule(m.a).includes("// shared two") && readModule(m.b).includes("// shared two"), 15_000);
  expect(starts(l)).toHaveLength(n + 2);
  // The new build's list is the hash's: the loop does not build the same source again.
  await sleep(2500);
  expect(starts(l)).toHaveLength(n + 2);
  await s.stop();
  expect(lingering(l)).toEqual([]);
}, 60_000);

test("with inotifywait the directories of the outside files are watched too, and an event there rebuilds", async () => {
  const l = layout();
  stubInotify(l);
  const m = monorepo(l);
  // Events only: the safety poll is an hour away.
  const s = session(l, ["./mono/apps"], { SPROUTD_WATCH_POLL_S: "3600", SPROUTD_WATCH_JOBS: "2" });
  await s.up();
  await waitFor("the second inotifywait", () => existsSync(l.log + ".inotify") && readFileSync(l.log + ".inotify", "utf8").trim().split("\n").length >= 2, 10_000);
  const lines = readFileSync(l.log + ".inotify", "utf8").trim().split("\n");
  const outside = lines.find((line) => line.endsWith(` ${realpathSync(join(l.dir, "mono/shared"))}`))!;
  expect(outside).toBeDefined();
  expect(outside).not.toContain(" -r "); // a directory, one deep
  const [pid] = outside.split(" ");
  await sleep(1000);
  const n = starts(l).length;
  writeFileSync(m.shared, "// shared two");
  expect(starts(l)).toHaveLength(n); // no event, no poll: nothing yet
  writeFileSync(l.log + ".trigger", "");
  await waitFor("both rebuilds", () => readModule(m.a).includes("// shared two") && readModule(m.b).includes("// shared two"), 15_000);
  await s.stop();
  expect(alive(Number(pid))).toBe(false);
  expect(lingering(l)).toEqual([]);
}, 60_000);

// ---------------------------------------------------------------------------------------------------------------------
// An assets.directory outside the project (../shared-assets): the kit bakes it into the build and lists it in `inputs` (a
// dir: line), and the hash, the build cache and --watch cover it.
// ---------------------------------------------------------------------------------------------------------------------

/**
 * mono/shared-assets (a nested folder, a name with a space, `_headers`, a dotfile and a symlink, which the kit does not bake),
 * mono/other.txt (outside the directory) and mono/app, whose wrangler file points at ../shared-assets.
 */
function sharedAssets(l: ReturnType<typeof layout>) {
  const dir = join(l.dir, "mono/shared-assets");
  mkdirSync(join(dir, "css"), { recursive: true });
  mkdirSync(join(dir, "img/icons"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<h1>one</h1>");
  writeFileSync(join(dir, "css/site.css"), "body{}");
  writeFileSync(join(dir, "img/icons/a b.txt"), "icon");
  writeFileSync(join(dir, "_headers"), "/*\n  X-A: 1\n");
  writeFileSync(join(dir, ".hidden"), "h");
  symlinkSync(join(dir, "index.html"), join(dir, "link.html"));
  writeFileSync(join(l.dir, "mono/other.txt"), "other one");
  const app = project(join(l.dir, "mono"), "app");
  writeFileSync(join(app, "wrangler.jsonc"), `{ "name": "app", "main": "src/index.js", "assets": { "directory": "../shared-assets", "binding": "ASSETS" } }\n`);
  return { dir, app, other: join(l.dir, "mono/other.txt"), built: join(app, ".sproutboat/build/sproutd") };
}

test("an outside assets.directory is part of the hash: an edit, a new file (root or nested) and a deleted one rebuild; a file the kit does not bake and an unrelated file do not", () => {
  const l = layout();
  const a = sharedAssets(l);
  expect(run(l, ["serve", "./mono/app"]).err).toMatch(COMPILED("app"));
  // The list is kept with the build: the real path of the directory, and a digest the shell recomputes the same (no compile the second time).
  expect(readFileSync(join(a.built, "inputs"), "utf8")).toMatch(new RegExp(`^dir:[0-9a-f]{64}  ${realpathSync(a.dir)}\\n$`));
  expect(run(l, ["serve", "./mono/app"]).err).toBe("");
  expect(run(l, ["build", "./mono/app"]).err).toContain("sproutd: app is up to date");
  expect(compiles(l)).toBe(1);
  // Not part of what is baked, or outside the directory: nothing to do.
  writeFileSync(a.other, "other two");
  writeFileSync(join(a.dir, "_headers"), "/*\n  X-A: 2\n");
  writeFileSync(join(a.dir, ".hidden"), "h2");
  writeFileSync(join(a.dir, ".newhidden"), "h");
  writeFileSync(join(a.dir, "img/.dot"), "h");
  writeFileSync(join(a.dir, "back\\slash.txt"), "b");
  writeFileSync(join(a.dir, "new\nline.txt"), "n");
  symlinkSync(join(a.dir, "css/site.css"), join(a.dir, "css/link.css"));
  expect(run(l, ["serve", "./mono/app"]).err).toBe("");
  expect(compiles(l)).toBe(1);
  // An edit.
  writeFileSync(join(a.dir, "css/site.css"), "body{color:red}");
  expect(run(l, ["serve", "./mono/app"]).err).toMatch(COMPILED("app"));
  expect(readFileSync(join(a.built, "module.so"), "utf8")).toContain(readFileSync(join(a.built, "inputs"), "utf8").slice(4, 68));
  expect(run(l, ["serve", "./mono/app"]).err).toBe("");
  // A new file, and one in a new folder.
  writeFileSync(join(a.dir, "robots.txt"), "User-agent: *");
  expect(run(l, ["build", "./mono/app"]).err).toContain("sproutd: compiling app ...");
  expect(run(l, ["build", "./mono/app"]).err).toContain("sproutd: app is up to date");
  mkdirSync(join(a.dir, "fonts/x"), { recursive: true });
  writeFileSync(join(a.dir, "fonts/x/f.woff2"), "font");
  expect(run(l, ["serve", "./mono/app"]).err).toMatch(COMPILED("app"));
  expect(run(l, ["serve", "./mono/app"]).err).toBe("");
  // A deleted one, and an emptied folder.
  rmSync(join(a.dir, "robots.txt"));
  expect(run(l, ["serve", "./mono/app"]).err).toMatch(COMPILED("app"));
  rmSync(join(a.dir, "fonts"), { recursive: true });
  expect(run(l, ["serve", "./mono/app"]).err).toMatch(COMPILED("app"));
  expect(run(l, ["serve", "./mono/app"]).err).toBe("");
  expect(compiles(l)).toBe(6);
});

test("the build cache holds an outside assets directory too: a build is reused only while the directory is as it was built", () => {
  const l = layout();
  const a = sharedAssets(l);
  expect(run(l, ["serve", "./mono/app"]).err).toMatch(COMPILED("app"));
  rmSync(join(a.app, ".sproutboat"), { recursive: true });
  expect(run(l, ["serve", "./mono/app"]).err).toBe("");
  expect(compiles(l)).toBe(1);
  expect(existsSync(join(a.built, "inputs"))).toBe(true);
  // The directory changed (a second checkout with other assets, say): the entry is stale.
  rmSync(join(a.app, ".sproutboat"), { recursive: true });
  writeFileSync(join(a.dir, "new.txt"), "new");
  expect(run(l, ["serve", "./mono/app"]).err).toMatch(COMPILED("app"));
  expect(compiles(l)).toBe(2);
  // build --out takes the same rule: the entry just built serves it, and the entry is stale once the directory changes again.
  expect(run(l, ["build", "./mono/app", "--out", "./release/app"]).err).not.toContain("sproutd: compiling app ...");
  expect(compiles(l)).toBe(2);
  rmSync(join(a.dir, "new.txt"));
  expect(run(l, ["build", "./mono/app", "--out", "./release/app"]).err).toContain("sproutd: compiling app ...");
  expect(compiles(l)).toBe(3);
});

test("an assets directory inside the project is not listed: the project walk has it", () => {
  const l = layout();
  const app = project(join(l.dir, "mono"), "app");
  mkdirSync(join(app, "public"));
  writeFileSync(join(app, "public/a.txt"), "a");
  writeFileSync(join(app, "wrangler.jsonc"), `{ "name": "app", "main": "src/index.js", "assets": { "directory": "./public", "binding": "ASSETS" } }\n`);
  expect(run(l, ["serve", "./mono/app"]).err).toMatch(COMPILED("app"));
  expect(existsSync(join(app, ".sproutboat/build/sproutd/inputs"))).toBe(false);
  writeFileSync(join(app, "public/b.txt"), "b");
  expect(run(l, ["serve", "./mono/app"]).err).toMatch(COMPILED("app"));
});

test("--watch rebuilds when a file in an outside assets directory is edited, added or deleted, and not for an unrelated file", async () => {
  const l = layout();
  const a = sharedAssets(l);
  const s = session(l, ["./mono/app"], { SPROUTD_WATCH: "poll" });
  await s.up();
  const digestOf = () => readFileSync(join(a.built, "module.so"), "utf8");
  const first = digestOf();
  const n = starts(l).length;
  writeFileSync(a.other, "other two");
  await sleep(2500);
  expect(starts(l)).toHaveLength(n);
  writeFileSync(join(a.dir, "index.html"), "<h1>two</h1>");
  await waitFor("the rebuild after an edit", () => starts(l).length === n + 1 && digestOf() !== first, 15_000);
  const second = digestOf();
  mkdirSync(join(a.dir, "new/deep"), { recursive: true });
  writeFileSync(join(a.dir, "new/deep/p.txt"), "p");
  await waitFor("the rebuild after a new file", () => starts(l).length === n + 2 && digestOf() !== second, 15_000);
  const third = digestOf();
  rmSync(join(a.dir, "css/site.css"));
  await waitFor("the rebuild after a delete", () => starts(l).length === n + 3 && digestOf() !== third, 15_000);
  // The new build's list is the hash's: the loop does not build the same source again.
  await sleep(2500);
  expect(starts(l)).toHaveLength(n + 3);
  await s.stop();
  expect(lingering(l)).toEqual([]);
}, 90_000);

test("with inotifywait the whole outside assets directory is watched (-r), and an event there rebuilds", async () => {
  const l = layout();
  stubInotify(l);
  const a = sharedAssets(l);
  const s = session(l, ["./mono/app"], { SPROUTD_WATCH_POLL_S: "3600" });
  await s.up();
  const lines = () => (existsSync(l.log + ".inotify") ? readFileSync(l.log + ".inotify", "utf8").trim().split("\n") : []);
  await waitFor("the directory's inotifywait", () => lines().some((line) => line.endsWith(` ${realpathSync(a.dir)}`)), 10_000);
  const assets = lines().find((line) => line.endsWith(` ${realpathSync(a.dir)}`))!;
  expect(assets).toContain(" -r ");
  const [pid] = assets.split(" ");
  await sleep(1000);
  const n = starts(l).length;
  mkdirSync(join(a.dir, "new"));
  writeFileSync(join(a.dir, "new/p.txt"), "p");
  expect(starts(l)).toHaveLength(n); // no event, no poll: nothing yet
  writeFileSync(l.log + ".trigger", "");
  await waitFor("the rebuild", () => starts(l).length === n + 1, 15_000);
  await s.stop();
  expect(alive(Number(pid))).toBe(false);
  expect(lingering(l)).toEqual([]);
}, 60_000);

test("root _headers and _redirects directories in an outside assets directory are config in the shell digest too", () => {
  const l = layout();
  const a = sharedAssets(l);
  rmSync(join(a.dir, "_headers"));
  mkdirSync(join(a.dir, "_headers"));
  writeFileSync(join(a.dir, "_headers/x.txt"), "not served");
  mkdirSync(join(a.dir, "_redirects/deep"), { recursive: true });
  writeFileSync(join(a.dir, "_redirects/deep/y.txt"), "not served");
  expect(run(l, ["serve", "./mono/app"]).err).toMatch(COMPILED("app"));
  expect(run(l, ["serve", "./mono/app"]).err).toBe("");
  expect(run(l, ["build", "./mono/app"]).err).toContain("sproutd: app is up to date");
  expect(compiles(l)).toBe(1);
});

test("build --out copies an assets.directory outside the project and rewrites the output wrangler file to name the copy", () => {
  const l = layout();
  const a = sharedAssets(l);
  // A comment, a trailing comma and a "directory" that is not the assets one: only the assets value is rewritten.
  writeFileSync(join(a.app, "wrangler.jsonc"), `{\n  // the framework writes its client beside the server folder\n  "name": "app", "main": "src/index.js",\n  "vars": { "directory": "../decoy" },\n  "assets": { "directory": "../shared-assets", "binding": "ASSETS", },\n}\n`);
  // Dot-names and symlinks are not copied, as the kit does not bake them: no .env, .git or link out of the folder.
  writeFileSync(join(a.dir, ".env"), "not copied");
  mkdirSync(join(a.dir, ".git"));
  writeFileSync(join(a.dir, ".git/config"), "[core]\n");
  writeFileSync(join(a.dir, "css/.hidden"), "h");
  symlinkSync(join(a.dir, "css"), join(a.dir, "img/linked-css"));
  const r = run(l, ["build", "./mono/app", "--out", "./release/app"]);
  expect(r.code).toBe(0);
  expect(r.err).not.toContain("has static assets");
  expect(readFileSync(join(l.dir, "release/app/shared-assets/index.html"), "utf8")).toBe("<h1>one</h1>");
  expect(readFileSync(join(l.dir, "release/app/shared-assets/_headers"), "utf8")).toContain("X-A: 1");
  for (const skipped of [".env", ".git", ".hidden", "css/.hidden", "link.html", "img/linked-css"]) {
    expect(existsSync(join(l.dir, "release/app/shared-assets", skipped))).toBe(false);
  }
  // The copy carries the marker that lets a rebuild replace it (and only it).
  expect(existsSync(join(l.dir, "release/app/shared-assets/.sproutd-assets-copy"))).toBe(true);
  expect(readFileSync(join(l.dir, "release/app/shared-assets/css/site.css"), "utf8")).toBe("body{}");
  expect(readFileSync(join(l.dir, "release/app/shared-assets/img/icons/a b.txt"), "utf8")).toBe("icon");
  const written = readFileSync(join(l.dir, "release/app/wrangler.jsonc"), "utf8");
  expect(written).toContain(`"assets": { "directory": "./shared-assets", "binding": "ASSETS", }`);
  expect(written).toContain(`"vars": { "directory": "../decoy" }`);
  expect(written).toContain("// the framework writes its client beside the server folder");
  // The source wrangler file is not touched.
  expect(readFileSync(join(a.app, "wrangler.jsonc"), "utf8")).toContain(`"directory": "../shared-assets"`);
  // A rebuild replaces the copy: a deleted asset does not linger, an edited one follows.
  rmSync(join(a.dir, "css/site.css"));
  writeFileSync(join(a.dir, "index.html"), "<h1>two</h1>");
  const again = run(l, ["build", "./mono/app", "--out", "./release/app"]);
  expect(again.code).toBe(0);
  expect(again.err).not.toContain("has static assets");
  expect(existsSync(join(l.dir, "release/app/shared-assets/css/site.css"))).toBe(false);
  expect(readFileSync(join(l.dir, "release/app/shared-assets/index.html"), "utf8")).toBe("<h1>two</h1>");
  // An absolute assets.directory outside the project is copied and rewritten the same way.
  writeFileSync(join(a.app, "wrangler.jsonc"), `{ "name": "app", "main": "src/index.js", "assets": { "directory": ${JSON.stringify(a.dir)}, "binding": "ASSETS" } }\n`);
  const abs = run(l, ["build", "./mono/app", "--out", "./release/abs"]);
  expect(abs.code).toBe(0);
  expect(abs.err).not.toContain("has static assets");
  expect(readFileSync(join(l.dir, "release/abs/shared-assets/index.html"), "utf8")).toBe("<h1>two</h1>");
  expect(readFileSync(join(l.dir, "release/abs/wrangler.jsonc"), "utf8")).toContain(`"directory": "./shared-assets"`);
});

test("build --out into a non-empty folder refuses to replace a folder sproutd did not make, and leaves it untouched", () => {
  const l = layout();
  sharedAssets(l);
  // --out points at a folder the user already uses, holding a folder with the assets directory's name (the --out .
  // case, with an assets folder named src or dist): replacing the copy must not delete it.
  mkdirSync(join(l.dir, "release/app/shared-assets/nested"), { recursive: true });
  writeFileSync(join(l.dir, "release/app/shared-assets/keep.txt"), "mine");
  writeFileSync(join(l.dir, "release/app/shared-assets/nested/keep.txt"), "mine too");
  const r = run(l, ["build", "./mono/app", "--out", "./release/app"]);
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("refusing to replace");
  expect(r.err).toContain("not made by sproutd");
  expect(readFileSync(join(l.dir, "release/app/shared-assets/keep.txt"), "utf8")).toBe("mine");
  expect(readFileSync(join(l.dir, "release/app/shared-assets/nested/keep.txt"), "utf8")).toBe("mine too");
  expect(existsSync(join(l.dir, "release/app/shared-assets/index.html"))).toBe(false);
  // No staged temp folder is left behind in the output.
  expect(readdirSync(join(l.dir, "release/app")).filter((f) => f.startsWith(".sproutd-assets-"))).toEqual([]);
  // An empty folder of that name holds nothing to lose, so the copy may take its place.
  rmSync(join(l.dir, "release/app/shared-assets"), { recursive: true });
  mkdirSync(join(l.dir, "release/app/shared-assets"), { recursive: true });
  const again = run(l, ["build", "./mono/app", "--out", "./release/app"]);
  expect(again.code).toBe(0);
  expect(readFileSync(join(l.dir, "release/app/shared-assets/index.html"), "utf8")).toBe("<h1>one</h1>");
});

test("build --out copies an assets.directory inside the project at the same relative path, skips dotfiles and symlinks, and replaces on rebuild", () => {
  const l = layout();
  const app = project(l.dir, "app");
  mkdirSync(join(app, "public/css"), { recursive: true });
  mkdirSync(join(app, "public/img/icons"), { recursive: true });
  writeFileSync(join(app, "public/index.html"), "<h1>one</h1>");
  writeFileSync(join(app, "public/css/site.css"), "body{}");
  writeFileSync(join(app, "public/img/icons/a b.txt"), "icon");
  writeFileSync(join(app, "public/_headers"), "/*\n  X-A: 1\n");
  writeFileSync(join(app, "public/.env"), "not copied");
  mkdirSync(join(app, "public/.git"));
  writeFileSync(join(app, "public/.git/config"), "[core]\n");
  writeFileSync(join(app, "public/css/.hidden"), "h");
  symlinkSync(join(app, "public/index.html"), join(app, "public/link.html"));
  symlinkSync(join(app, "public/css"), join(app, "public/img/linked-css"));
  const wranglerText = `{\n  // assets inside the project\n  "name": "app", "main": "src/index.js",\n  "assets": { "directory": "./public", "binding": "ASSETS", },\n}\n`;
  writeFileSync(join(app, "wrangler.jsonc"), wranglerText);

  const r = run(l, ["build", "./app", "--out", "./release/app"]);
  expect(r.code).toBe(0);
  expect(r.err).not.toContain("has static assets");
  expect(readFileSync(join(l.dir, "release/app/public/index.html"), "utf8")).toBe("<h1>one</h1>");
  expect(readFileSync(join(l.dir, "release/app/public/css/site.css"), "utf8")).toBe("body{}");
  expect(readFileSync(join(l.dir, "release/app/public/img/icons/a b.txt"), "utf8")).toBe("icon");
  expect(readFileSync(join(l.dir, "release/app/public/_headers"), "utf8")).toContain("X-A: 1");
  expect(existsSync(join(l.dir, "release/app/public/.sproutd-assets-copy"))).toBe(true);
  for (const skipped of [".env", ".git", "css/.hidden", "link.html", "img/linked-css"]) {
    expect(existsSync(join(l.dir, "release/app/public", skipped))).toBe(false);
  }
  // Relative inside path needs no rewrite: the output wrangler file keeps its exact text.
  expect(readFileSync(join(l.dir, "release/app/wrangler.jsonc"), "utf8")).toBe(wranglerText);

  // A rebuild replaces the copy: a deleted asset does not linger, an edited one follows.
  rmSync(join(app, "public/css/site.css"));
  writeFileSync(join(app, "public/index.html"), "<h1>two</h1>");
  const again = run(l, ["build", "./app", "--out", "./release/app"]);
  expect(again.code).toBe(0);
  expect(again.err).not.toContain("has static assets");
  expect(existsSync(join(l.dir, "release/app/public/css/site.css"))).toBe(false);
  expect(readFileSync(join(l.dir, "release/app/public/index.html"), "utf8")).toBe("<h1>two</h1>");

  // A nested relative path (./dist/public) is copied to the same nested path under --out.
  mkdirSync(join(app, "dist/public"), { recursive: true });
  writeFileSync(join(app, "dist/public/index.html"), "<h1>nested</h1>");
  writeFileSync(join(app, "wrangler.jsonc"), `{ "name": "app", "main": "src/index.js", "assets": { "directory": "./dist/public" } }\n`);
  const nested = run(l, ["build", "./app", "--out", "./release/nested"]);
  expect(nested.code).toBe(0);
  expect(nested.err).not.toContain("has static assets");
  expect(readFileSync(join(l.dir, "release/nested/dist/public/index.html"), "utf8")).toBe("<h1>nested</h1>");
  expect(existsSync(join(l.dir, "release/nested/dist/public/.sproutd-assets-copy"))).toBe(true);
  expect(readFileSync(join(l.dir, "release/nested/wrangler.jsonc"), "utf8")).toContain(`"directory": "./dist/public"`);

  // An absolute assets.directory pointing inside the project is copied to its relative path and rewritten.
  writeFileSync(join(app, "wrangler.jsonc"), `{ "name": "app", "main": "src/index.js", "assets": { "directory": ${JSON.stringify(join(app, "public"))} } }\n`);
  const abs = run(l, ["build", "./app", "--out", "./release/abs"]);
  expect(abs.code).toBe(0);
  expect(abs.err).not.toContain("has static assets");
  expect(readFileSync(join(l.dir, "release/abs/public/index.html"), "utf8")).toBe("<h1>two</h1>");
  expect(readFileSync(join(l.dir, "release/abs/wrangler.jsonc"), "utf8")).toContain(`"directory": "./public"`);
});

test("build --out with an inside assets.directory refuses non-sproutd folders, handles --out inside the project, and leaves '.' or overlapping --out to the note", () => {
  const l = layout();
  const app = project(l.dir, "app");
  mkdirSync(join(app, "public"), { recursive: true });
  writeFileSync(join(app, "public/index.html"), "<h1>one</h1>");
  writeFileSync(join(app, "wrangler.jsonc"), `{ "name": "app", "main": "src/index.js", "assets": { "directory": "./public" } }\n`);

  // A pre-existing folder without the marker is refused and left untouched.
  mkdirSync(join(l.dir, "release/app/public"), { recursive: true });
  writeFileSync(join(l.dir, "release/app/public/keep.txt"), "mine");
  const refused = run(l, ["build", "./app", "--out", "./release/app"]);
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain("refusing to replace");
  expect(refused.err).toContain("not made by sproutd");
  expect(readFileSync(join(l.dir, "release/app/public/keep.txt"), "utf8")).toBe("mine");
  expect(existsSync(join(l.dir, "release/app/public/index.html"))).toBe(false);
  expect(readdirSync(join(l.dir, "release/app")).filter((f) => f.startsWith(".sproutd-assets-"))).toEqual([]);

  // --out inside the project (sibling of public): copies into app/dist/public and does not count as source on the next build.
  const insideOut = run(l, ["build", "./app", "--out", "./app/dist"]);
  expect(insideOut.code).toBe(0);
  expect(insideOut.err).not.toContain("has static assets");
  expect(readFileSync(join(app, "dist/public/index.html"), "utf8")).toBe("<h1>one</h1>");
  expect(existsSync(join(app, "dist/public/.sproutd-assets-copy"))).toBe(true);
  const compiledSoFar = compiles(l);
  const insideAgain = run(l, ["build", "./app", "--out", "./app/dist"]);
  expect(insideAgain.code).toBe(0);
  expect(compiles(l)).toBe(compiledSoFar);

  // --out equal to or inside assets.directory: overlapping, left to the note and never copied into itself.
  const overlap = run(l, ["build", "./app", "--out", "./app/public"]);
  expect(overlap.code).toBe(0);
  expect(overlap.err).toContain("has static assets");
  expect(existsSync(join(app, "public/public"))).toBe(false);

  // --out equal to the project itself: refused before anything is copied or written (no marker in source, no note).
  const sameApp = project(l.dir, "sameapp");
  mkdirSync(join(sameApp, "public"), { recursive: true });
  writeFileSync(join(sameApp, "public/index.html"), "<h1>same</h1>");
  writeFileSync(join(sameApp, "wrangler.jsonc"), `{ "name": "sameapp", "main": "src/index.js", "assets": { "directory": "./public" } }\n`);
  const sameOut = run(l, ["build", "./sameapp", "--out", "./sameapp"]);
  expect(sameOut.code).not.toBe(0);
  expect(sameOut.err).toContain("project folder itself");
  expect(sameOut.err).not.toContain("has static assets");
  expect(readFileSync(join(sameApp, "public/index.html"), "utf8")).toBe("<h1>same</h1>");
  expect(existsSync(join(sameApp, "public/.sproutd-assets-copy"))).toBe(false);

  // assets.directory set to "." (the project itself): left to the note so project sources are not copied.
  const selfApp = project(l.dir, "selfapp");
  writeFileSync(join(selfApp, "wrangler.jsonc"), `{ "name": "selfapp", "main": "src/index.js", "assets": { "directory": "." } }\n`);
  const selfOut = run(l, ["build", "./selfapp", "--out", "./release/selfapp"]);
  expect(selfOut.code).toBe(0);
  expect(selfOut.err).toContain("has static assets");
  expect(existsSync(join(l.dir, "release/selfapp/src"))).toBe(false);

  // A nested target whose parent under --out is a symlink is refused rather than writing through the link.
  const nestedApp = project(l.dir, "nestedapp");
  mkdirSync(join(nestedApp, "dist/public"), { recursive: true });
  writeFileSync(join(nestedApp, "dist/public/index.html"), "<h1>nested</h1>");
  writeFileSync(join(nestedApp, "wrangler.jsonc"), `{ "name": "nestedapp", "main": "src/index.js", "assets": { "directory": "./dist/public" } }\n`);
  mkdirSync(join(l.dir, "outside-target"), { recursive: true });
  mkdirSync(join(l.dir, "release/symparent"), { recursive: true });
  symlinkSync(join(l.dir, "outside-target"), join(l.dir, "release/symparent/dist"));
  const symRefused = run(l, ["build", "./nestedapp", "--out", "./release/symparent"]);
  expect(symRefused.code).not.toBe(0);
  expect(symRefused.err).toContain("refusing to replace");
  expect(existsSync(join(l.dir, "outside-target/public"))).toBe(false);
});
