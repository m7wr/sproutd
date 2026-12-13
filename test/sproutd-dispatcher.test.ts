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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
const src = fs.readFileSync(path.join(dir, "src/index.js"), "utf8") + (fs.existsSync(extra) ? fs.readFileSync(extra, "utf8") : "");
fs.appendFileSync(process.env.KIT_LOG + ".env", (process.env.SPROUTD_LINK_OPT ?? "-") + "\\n");
fs.appendFileSync(process.env.KIT_LOG, w + "\\n");
fs.writeFileSync(process.env.KIT_LOG + ".cache", a.includes("--cache") ? a[a.indexOf("--cache") + 1] : "");
if (src.includes("BROKEN")) {
  console.error(JSON.stringify({ reason: "the app did not compile:\\nsrc/index.js:3:7: unexpected token", field: "compile" }));
  process.exit(2);
}
fs.mkdirSync(o, { recursive: true });
fs.writeFileSync(o + "/module.so", "module of " + src);
fs.writeFileSync(o + "/build.json", JSON.stringify({ wrangler: path.basename(w) }));
fs.copyFileSync(w, o + "/wrangler.jsonc");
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
  writeFileSync(join(ver, "daemon/bin/sproutd"), readFileSync(script));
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

  // An edit needs a compile, and so bun.
  const first = readFileSync(join(p, "src/index.js"), "utf8");
  writeFileSync(join(p, "src/index.js"), first + "\n// edited\n");
  const noBun = run(l, ["serve", "./visits"]);
  expect(noBun.code).toBe(1);
  expect(noBun.out).toBe("");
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
});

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
  expect(run(l, ["serve", "./visits"]).err).toMatch(COMPILED("visits"));
  expect(compiles(l)).toBe(2); // serve hashes without the exclusion: it sees dist as source (documented below)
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

test("SPROUTD_TARGET and SPROUTD_LINK_SPLIT_KB change the module, so they are in the hash", () => {
  const l = layout();
  project(l.dir, "visits");
  run(l, ["serve", "./visits"]);
  expect(run(l, ["serve", "./visits"]).err).toBe("");
  expect(run(l, ["serve", "./visits"], { SPROUTD_TARGET: "aarch64-linux-gnu.2.31" }).err).toMatch(COMPILED("visits"));
  expect(run(l, ["serve", "./visits"], { SPROUTD_LINK_SPLIT_KB: "0" }).err).toMatch(COMPILED("visits"));
  expect(compiles(l)).toBe(3);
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
