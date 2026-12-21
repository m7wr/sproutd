/**
 * scripts/install.sh, the installer that sproutboat.com serves at /sproutd/install.sh. These tests run it with no network and
 * no root: they cover the checks that happen before anything is downloaded. The download, checksum and unpack path was
 * run by hand against a release served from a local web server (tamper, --prefix and re-run cases included).
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../scripts/install.sh");

/** Run the installer with a fake `uname` (so the tests behave the same on macOS and Linux) and a clean HOME. */
function run(env: Record<string, string>, args: string[] = [], arch = "x86_64", tools: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sproutd-install-test-"));
  const shim = join(dir, "shim");
  mkdirSync(shim);
  writeFileSync(join(shim, "uname"), `#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo ${arch};; *) echo Linux;; esac\n`);
  chmodSync(join(shim, "uname"), 0o755);
  for (const [name, body] of Object.entries(tools)) {
    writeFileSync(join(shim, name), body);
    chmodSync(join(shim, name), 0o755);
  }
  const p = Bun.spawnSync(["/bin/sh", script, ...args], {
    // PATH_EXTRA (a test's own tools dir) replaces the system PATH, so a tool can be left out.
    // https_proxy points at a closed port, so a test that reaches the real GitHub by mistake fails at once instead of using the network.
    env: { HOME: join(dir, "home"), TMPDIR: dir, https_proxy: "http://127.0.0.1:9", ...env, PATH: `${shim}:${env.PATH_EXTRA ?? process.env.PATH}` },
    stderr: "pipe",
    stdout: "pipe",
  });
  return { code: p.exitCode, err: p.stderr.toString(), home: join(dir, "home") };
}

test("refuses a platform other than Linux x86-64 and arm64", () => {
  for (const arch of ["armv7l", "i686", "riscv64"]) {
    const r = run({}, [], arch);
    expect([arch, r.code]).toEqual([arch, 1]);
    expect(r.err).toContain("Linux x86-64 and arm64 only");
  }
});

test("refuses a version that is not YYYY.MM.DD or YYYY.MM.DD.N, before any URL is built", () => {
  for (const v of ["../../etc", "2026.12", "v2026.12.10", "abc", "2026.12.10.0", "2026.12.10.01", "2026.12.10.x", "2026.12.10.1x", "2026.12.10.1.2"]) {
    const r = run({ SPROUTD_VERSION: v });
    expect(r.code).toBe(1);
    expect(r.err).toContain("is not a sproutd version");
  }
});

test("accepts a release candidate (-rc.K) and goes on to the download", () => {
  for (const v of ["2026.12.10-rc.1", "2026.12.10.2-rc.12", "2026.12.10.1-rc.100"]) {
    const r = run({ SPROUTD_VERSION: v, SPROUTD_DOWNLOAD_BASE: "https://127.0.0.1:1/x" });
    expect(r.err).not.toContain("is not a sproutd version");
  }
});

test("refuses -rc.0, -rc.01, -rc, -RC.1, -rc.1.2, -beta.1 and a second suffix, before any URL is built", () => {
  for (const v of ["2026.12.10-rc.0", "2026.12.10-rc.01", "2026.12.10-rc", "2026.12.10-rc.", "2026.12.10-RC.1", "2026.12.10-rc.1.2", "2026.12.10-beta.1", "2026.12.10-rc.1-rc.2", "2026.12.10.0-rc.1", "-rc.1", "v2026.12.10-rc.1"]) {
    const r = run({ SPROUTD_VERSION: v });
    expect(r.code).toBe(1);
    expect(r.err).toContain("is not a sproutd version");
  }
});

test("refuses a plain http download URL unless the test hatch is set with a custom base", () => {
  const r = run({ SPROUTD_DOWNLOAD_BASE: "http://127.0.0.1:1/x" });
  expect(r.code).toBe(1);
  expect(r.err).toContain("https only");
  const f = run({ SPROUTD_DOWNLOAD_BASE: "ftp://example.com/x" });
  expect(f.code).toBe(1);
  expect(f.err).toContain("must start with https://");
});

test("refuses a relative --prefix and an unknown option", () => {
  expect(run({}, ["--prefix", "rel"]).err).toContain("absolute");
  expect(run({}, ["--bogus"]).err).toContain("unknown option");
});

test("a refused run creates nothing under HOME", () => {
  const r = run({ SPROUTD_VERSION: "nope" });
  expect(r.code).toBe(1);
  expect(Bun.spawnSync(["test", "-e", r.home]).exitCode).toBe(1);
});

test("refuses a musl system (Alpine) or one without the glibc loader, before anything is downloaded", () => {
  // A fake ldd that answers as musl's does; on a host without /lib64/ld-linux-x86-64.so.2 the loader check refuses first.
  const r = run({ SPROUTD_VERSION: "2026.12.10", SPROUTD_DOWNLOAD_BASE: "https://127.0.0.1:1/x" }, [], "x86_64", {
    ldd: "#!/bin/sh\necho 'musl libc (x86_64)' >&2\nexit 1\n",
  });
  expect(r.code).toBe(1);
  expect(r.err).toContain("needs glibc Linux x86-64");
  expect(r.err).toContain("NixOS without nix-ld");
  expect(r.err).not.toContain("could not download");
  expect(Bun.spawnSync(["test", "-e", r.home]).exitCode).toBe(1);
});

test("the same on arm64: musl or no glibc loader is refused naming arm64 and its loader", () => {
  const r = run({ SPROUTD_VERSION: "2026.12.10", SPROUTD_DOWNLOAD_BASE: "https://127.0.0.1:1/x" }, [], "aarch64", {
    ldd: "#!/bin/sh\necho 'musl libc (aarch64)' >&2\nexit 1\n",
  });
  expect(r.code).toBe(1);
  expect(r.err).toContain("needs glibc Linux arm64");
  expect(r.err).toContain("/lib/ld-linux-aarch64.so.1");
  expect(r.err).not.toContain("could not download");
});

test("accepts a later release of the same day (YYYY.MM.DD.N) and goes on to the download", () => {
  for (const v of ["2026.12.10.1", "2026.12.10.12", "2026.12.10.100", "2026.12.10.1000"]) {
    const r = run({ SPROUTD_VERSION: v, SPROUTD_DOWNLOAD_BASE: "https://127.0.0.1:1/x" });
    expect(r.err).not.toContain("is not a sproutd version");
  }
});

test("--no-bun is an option (serve-only), and a plain http Bun mirror is refused like the release one", () => {
  expect(run({}, ["--no-bun", "--help"]).code).toBe(0);
  const r = run({ SPROUTD_VERSION: "2026.12.10", SPROUTD_BUN_DOWNLOAD_BASE: "http://127.0.0.1:1/bun" });
  expect(r.code).toBe(1);
  expect(r.err).toContain("https only");
});

/** A PATH with only the tools the installer checks first (curl, tar, tr, sed) and the uname shim: no unzip, no busybox. */
function bareTools() {
  const dir = mkdtempSync(join(tmpdir(), "sproutd-install-bare-"));
  for (const t of ["curl", "tar", "tr", "sed"]) {
    const at = Bun.which(t);
    if (at) symlinkSync(at, join(dir, t));
  }
  return dir;
}

test("no unzip: one line with the distro's install command, before anything is downloaded or created", () => {
  const cases: [string, string][] = [
    ["ID=ubuntu\nID_LIKE=debian\n", "sudo apt install unzip"],
    ['ID="rocky"\nID_LIKE="rhel centos fedora"\n', "sudo dnf install unzip"],
    ["ID=arch\n", "sudo pacman -S unzip"],
    ['ID="opensuse-leap"\nID_LIKE="suse opensuse"\n', "sudo zypper install unzip"],
    ["ID=gentoo\n", "install unzip with your package manager"],
  ];
  for (const [osRelease, hint] of cases) {
    const dir = mkdtempSync(join(tmpdir(), "sproutd-install-os-"));
    writeFileSync(join(dir, "os-release"), osRelease);
    const r = run({ SPROUTD_OS_RELEASE: join(dir, "os-release"), PATH_EXTRA: bareTools() });
    expect([osRelease, r.code]).toEqual([osRelease, 1]);
    expect(r.err).toContain("unzip is required");
    expect(r.err).toContain(hint);
    expect(r.err).toContain("--no-bun");
    expect(r.err).not.toContain("Downloading");
    expect(Bun.spawnSync(["test", "-e", r.home]).exitCode).toBe(1);
  }
});

test("--no-bun does not need unzip", () => {
  const r = run({ PATH_EXTRA: bareTools() }, ["--no-bun"]);
  expect(r.err).not.toContain("unzip");
});

// ---------------------------------------------------------------------------------------------------------------------
// The service is no longer the installer's: `sproutd service install` is (test/sproutd-service.test.ts). The installer has no
// --service, --uninstall-service, --listen or --with-bun, and says where the service is.
// ---------------------------------------------------------------------------------------------------------------------
test("an arm64 machine (uname -m aarch64 or arm64) is not refused for its architecture", () => {
  for (const arch of ["aarch64", "arm64"]) {
    const r = run({ SPROUTD_VERSION: "2026.12.10", SPROUTD_DOWNLOAD_BASE: "https://127.0.0.1:1/x" }, [], arch);
    expect(r.err).not.toContain("only");
    expect(r.err).not.toContain("no ARM release");
  }
});

test("the service options are gone: --service, --uninstall-service, --listen and --with-bun are unknown options", () => {
  for (const args of [["--service"], ["--uninstall-service"], ["--listen", "8080"], ["--listen=8080"], ["--with-bun"]]) {
    const r = run({}, args);
    expect([args, r.code]).toEqual([args, 1]);
    expect(r.err).toContain("unknown option");
  }
});

test("--help names the options it has, and the service command", () => {
  const p = Bun.spawnSync(["/bin/sh", script, "--help"]);
  const text = p.stdout.toString() + p.stderr.toString();
  expect(p.exitCode).toBe(0);
  expect(text).toContain("usage: install.sh [--version X] [--prefix DIR] [--no-bun]");
  expect(text).toContain("sproutd service install");
  for (const gone of ["--service", "--uninstall-service", "--listen", "--with-bun"]) expect(text).not.toContain(gone);
});

test("the script has no service code left", () => {
  const text = readFileSync(script, "utf8");
  for (const gone of ["systemctl", "loginctl", "enable-linger", "sproutd.service", "SPROUTD_SYSTEMD_DIR", "--uninstall-service", "--with-bun", "listen_given"]) expect(text).not.toContain(gone);
  expect(text).toContain("sproutd service install");
});

// The install flow, with a fake release. Needs the glibc loader the installer insists on, so Linux only.
const flow = existsSync("/lib64/ld-linux-x86-64.so.2") ? describe : describe.skip;

/** Build a fake release for VERSION in DIR: the daemon tarball, the kit, their .sha256 files and the checksums file (the arm64 files with arch "arm64"). */
function fakeRelease(dir: string, version: string, arch: "x64" | "arm64" = "x64") {
  const sums: Record<string, { sha256: string }> = {};
  const pack = (name: string, files: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), "sproutd-fake-rel-"));
    const top = join(root, "pkg");
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(join(top, rel, ".."), { recursive: true });
      writeFileSync(join(top, rel), body);
      chmodSync(join(top, rel), 0o755);
    }
    Bun.spawnSync(["tar", "-czf", join(dir, name), "-C", root, "--transform", "s,^pkg,pkg,", "pkg"]);
    const sha = createHash("sha256").update(readFileSync(join(dir, name))).digest("hex");
    writeFileSync(join(dir, `${name}.sha256`), `${sha}  *${name}\n`);
    sums[name] = { sha256: sha };
  };
  mkdirSync(dir, { recursive: true });
  pack(`sproutd-${version}-linux-${arch}.tar.gz`, { sproutd: `#!/bin/sh\necho daemon ${version} ${arch}\n`, "bin/sproutd": `#!/bin/sh\necho front ${version} ${arch}\n` });
  pack(arch === "arm64" ? `sproutd-kit-${version}-linux-arm64.tar.gz` : `sproutd-kit-${version}.tar.gz`, { compile: "#!/bin/sh\n" });
  // One checksums file per release: a release with both architectures lists all four files (the second call adds to it).
  const sumsFile = join(dir, `sproutd-${version}-checksums.json`);
  const known = existsSync(sumsFile) ? (JSON.parse(readFileSync(sumsFile, "utf8")).files as typeof sums) : {};
  writeFileSync(sumsFile, JSON.stringify({ version, files: { ...known, ...sums } }));
}

// ---- Which release: the newest final one, asked of GitHub when the script runs (a fake GitHub on a local port) ----

type GhMode = {
  /** What https://github.com/sproutboat/sproutd/releases/latest answers: a version (302 to its tag page), "none" (302 to /releases), or an HTTP status. */
  web?: string | number;
  /** What the API's releases/latest answers: a version (200 with its tag_name), or an HTTP status. */
  api?: string | number;
};

/** A fake GitHub: the two lookups, plus the release files in ROOT under /sproutboat/sproutd/releases/download/v<version>/. */
function fakeGithub(root: string, mode: GhMode) {
  const hits: string[] = [];
  const srv = Bun.serve({
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/ready") return new Response("ok");
      hits.push(u.pathname);
      if (u.pathname === "/sproutboat/sproutd/releases/latest") {
        const w = mode.web;
        if (typeof w === "number") return new Response("x", { status: w });
        const to = w === "none" || w === undefined ? "/sproutboat/sproutd/releases" : `/sproutboat/sproutd/releases/tag/v${w}`;
        return new Response(null, { status: 302, headers: { location: `${u.origin}${to}` } });
      }
      if (u.pathname === "/repos/sproutboat/sproutd/releases/latest") {
        const a = mode.api;
        if (typeof a === "number") return new Response(JSON.stringify({ message: "x" }), { status: a });
        if (a === undefined) return new Response("{}", { status: 404 });
        return Response.json({ url: "x", tag_name: `v${a}`, name: `sproutd ${a}`, prerelease: false });
      }
      const m = u.pathname.match(/^\/sproutboat\/sproutd\/releases\/download\/v[^/]+\/(.+)$/);
      const f = m ? Bun.file(join(root, m[1]!)) : undefined;
      return f && f.size ? new Response(f) : new Response("no", { status: 404 });
    },
  });
  return { srv, hits, origin: `http://127.0.0.1:${srv.port}` };
}

/** Run the installer (serve-only, so no unzip and no Bun download) against a fake GitHub; the fake HOME is returned. */
async function installFrom(gh: { origin: string }, args: string[] = [], env: Record<string, string> = {}, dir = mkdtempSync(join(tmpdir(), "sproutd-install-gh-")), arch = "x86_64") {
  const shim = join(dir, "shim");
  mkdirSync(shim, { recursive: true });
  writeFileSync(join(shim, "uname"), `#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo ${arch};; *) echo Linux;; esac\n`);
  chmodSync(join(shim, "uname"), 0o755);
  const home = join(dir, "home");
  const p = Bun.spawn(["/bin/sh", script, "--no-bun", ...args], {
    env: { HOME: home, TMPDIR: dir, PATH: `${shim}:${process.env.PATH}`, SPROUTD_GITHUB_WEB: gh.origin, SPROUTD_GITHUB_API: gh.origin, SPROUTD_ALLOW_HTTP: "1", ...env },
    stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code, home, dir };
}

const current = (home: string) => Bun.spawnSync(["readlink", join(home, ".local/share/sproutd/current")]).stdout.toString().trim().split("/").pop();
// The steps after the lookup need the glibc loader the installer insists on, so those tests run on Linux only.
const onLinux = existsSync("/lib64/ld-linux-x86-64.so.2") ? test : test.skip;
// The same for arm64: the installer looks for the glibc loader of the machine's architecture, so these run on Linux arm64 (the arm64 CI leg).
const onArm64 = existsSync("/lib/ld-linux-aarch64.so.1") ? test : test.skip;

describe("which release: the latest final one, looked up when the script runs", () => {
  const withReleases = (versions: string[], mode: GhMode) => {
    const root = mkdtempSync(join(tmpdir(), "sproutd-gh-root-"));
    for (const v of versions) fakeRelease(join(root), v);
    return fakeGithub(root, mode);
  };

  test("no version baked in: the script names no release", () => {
    const text = readFileSync(script, "utf8");
    expect(text).not.toContain("DEFAULT_VERSION");
    expect(text).not.toMatch(/^[A-Z_]*VERSION=20\d\d\./m);
  });

  // --use-system-bun is an option of `sproutd serve` and `sproutd build`, not of this script (it dies on an unknown option), and the Bun version it needs is
  // scripts/sproutd's BUN_MIN, which sproutd names itself: the serve-only hint points at the right command and copies no version number.
  test("the serve-only hint names the sproutd command that takes --use-system-bun, and no Bun version", () => {
    const text = readFileSync(script, "utf8");
    const hint = text.split("\n").filter((l) => /^\s*say .*--use-system-bun/.test(l));
    expect(hint.length).toBeGreaterThan(0);
    expect(hint.join("\n")).toContain("sproutd serve --use-system-bun");
    expect(hint.join("\n")).not.toMatch(/BUN_VERSION|\d+\.\d+/);
  });

  onLinux("with no version it installs the newest final release the redirect names, and never calls the API", async () => {
    const gh = withReleases(["2026.12.10", "2026.12.10.2"], { web: "2026.12.10.2", api: 500 });
    try {
      const r = await installFrom(gh);
      expect([r.code, r.err]).toEqual([0, ""]);
      expect(r.out).toContain("Latest release: 2026.12.10.2");
      expect(current(r.home)).toBe("2026.12.10.2");
      expect(gh.hits[0]).toBe("/sproutboat/sproutd/releases/latest");
      expect(gh.hits.some((h) => h.startsWith("/repos/"))).toBe(false);
      expect(gh.hits.some((h) => h.endsWith("sproutd-2026.12.10.2-linux-x64.tar.gz"))).toBe(true);
    } finally { gh.srv.stop(true); }
  });

  onArm64("on arm64 it takes the arm64 files, and none of the x64 ones", async () => {
    const root = mkdtempSync(join(tmpdir(), "sproutd-gh-root-"));
    fakeRelease(root, "2026.12.11");
    fakeRelease(root, "2026.12.11", "arm64");
    const gh = fakeGithub(root, { web: "2026.12.11" });
    try {
      const r = await installFrom(gh, [], {}, undefined, "aarch64");
      expect([r.code, r.err]).toEqual([0, ""]);
      expect(current(r.home)).toBe("2026.12.11");
      expect(gh.hits.some((h) => h.endsWith("/sproutd-2026.12.11-linux-arm64.tar.gz"))).toBe(true);
      expect(gh.hits.some((h) => h.endsWith("/sproutd-kit-2026.12.11-linux-arm64.tar.gz"))).toBe(true);
      expect(gh.hits.some((h) => h.endsWith("-linux-x64.tar.gz") || h.endsWith("/sproutd-kit-2026.12.11.tar.gz"))).toBe(false);
      // uname -m says arm64 on some systems (macOS, some BSDs): the same files.
      const again = await installFrom(gh, ["--prefix", join(r.dir, "second")], {}, undefined, "arm64");
      expect([again.code, again.err]).toEqual([0, ""]);
    } finally { gh.srv.stop(true); }
  });

  onArm64("a release with no arm64 files is refused with a message that says so, and installs nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), "sproutd-gh-root-"));
    fakeRelease(root, "2026.12.10");
    const gh = fakeGithub(root, { web: "2026.12.10" });
    try {
      const r = await installFrom(gh, [], {}, undefined, "aarch64");
      expect(r.code).toBe(1);
      expect(r.err).toContain("has no Linux arm64 build");
      expect(r.err).toContain("sproutd-2026.12.10-linux-arm64.tar.gz");
      expect(existsSync(join(r.home, ".local/share/sproutd/current"))).toBe(false);
    } finally { gh.srv.stop(true); }
  });

  onLinux("--version, --version=, SPROUTD_VERSION and latest: a pin asks GitHub nothing; the flag wins over the variable", async () => {
    const gh = withReleases(["2026.12.10", "2026.12.10.2"], { web: "2026.12.10.2" });
    try {
      for (const [args, env] of [[["--version", "2026.12.10"], {}], [["--version=2026.12.10"], {}], [[], { SPROUTD_VERSION: "2026.12.10" }], [["--version", "2026.12.10"], { SPROUTD_VERSION: "2026.12.10.2" }]] as [string[], Record<string, string>][]) {
        gh.hits.length = 0;
        const r = await installFrom(gh, args, env);
        expect([r.code, r.err]).toEqual([0, ""]);
        expect(current(r.home)).toBe("2026.12.10");
        expect(r.out).not.toContain("Latest release");
        expect(gh.hits.some((h) => h.endsWith("/releases/latest"))).toBe(false);
      }
      for (const [args, env] of [[["--version", "latest"], {}], [[], { SPROUTD_VERSION: "latest" }]] as [string[], Record<string, string>][]) {
        const r = await installFrom(gh, args, env);
        expect(current(r.home)).toBe("2026.12.10.2");
      }
    } finally { gh.srv.stop(true); }
  });

  onLinux("when the release page gives no answer, the API's releases/latest is asked", async () => {
    const gh = withReleases(["2026.12.11"], { web: 500, api: "2026.12.11" });
    try {
      const r = await installFrom(gh);
      expect([r.code, r.err]).toEqual([0, ""]);
      expect(current(r.home)).toBe("2026.12.11");
      expect(gh.hits.filter((h) => h.startsWith("/repos/")).length).toBe(1);
    } finally { gh.srv.stop(true); }
  });

  onLinux("the resolved release is checked like a pinned one: a tampered download installs nothing", async () => {
    const root = mkdtempSync(join(tmpdir(), "sproutd-gh-root-"));
    fakeRelease(root, "2026.12.11");
    writeFileSync(join(root, "sproutd-kit-2026.12.11.tar.gz"), "tampered");
    const gh = fakeGithub(root, { web: "2026.12.11" });
    try {
      const r = await installFrom(gh);
      expect(r.code).toBe(1);
      expect(r.err).toContain("checksum mismatch");
      expect(existsSync(join(r.home, ".local/share/sproutd/current"))).toBe(false);
    } finally { gh.srv.stop(true); }
  });

  onLinux("the last message says how to run it as a service, with the full path when PREFIX/bin is not on PATH", async () => {
    const gh = withReleases(["2026.12.11"], { web: "2026.12.11" });
    try {
      const r = await installFrom(gh);
      expect([r.code, r.err]).toEqual([0, ""]);
      const bin = join(r.home, ".local/bin");
      expect(r.out).toContain("sproutd service install");
      expect(r.out).toContain(`${bin}/sproutd service install`); // the shim PATH has no ~/.local/bin
      const dir = mkdtempSync(join(tmpdir(), "sproutd-install-gh-"));
      const onPath = await installFrom(gh, [], { PATH: `${join(dir, "shim")}:${join(dir, "home/.local/bin")}:${process.env.PATH}` }, dir);
      expect(onPath.out).toContain("  sproutd service install");
      expect(onPath.out).not.toContain("/sproutd service install");
    } finally { gh.srv.stop(true); }
  });

  onLinux("a second run of an installed version downloads and replaces nothing (a running service keeps its files)", async () => {
    const gh = withReleases(["2026.12.11"], { web: "2026.12.11" });
    try {
      const first = await installFrom(gh);
      expect([first.code, first.err]).toEqual([0, ""]);
      const marker = join(first.home, ".local/share/sproutd/2026.12.11/daemon/marker");
      writeFileSync(marker, "in use");
      const hits = gh.hits.length;
      const again = await installFrom(gh, [], {}, first.dir);
      expect([again.code, again.err]).toEqual([0, ""]);
      expect(again.out).toContain("already installed");
      expect(readFileSync(marker, "utf8")).toBe("in use");
      expect(gh.hits.slice(hits).some((h) => h.includes("/releases/download/"))).toBe(false);
      expect(current(again.home)).toBe("2026.12.11");
    } finally { gh.srv.stop(true); }
  });

  test("GitHub unreachable: a clear message that names --version, and nothing is created", async () => {
    const r = await installFrom({ origin: "http://127.0.0.1:1" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("cannot reach GitHub");
    expect(r.err).toContain("--version X");
    expect(existsSync(r.home)).toBe(false);
  });

  test("rate-limited (the release page 429, the API 403): says so, and names --version", async () => {
    const gh = withReleases([], { web: 429, api: 403 });
    try {
      const r = await installFrom(gh);
      expect(r.code).toBe(1);
      expect(r.err).toContain("rate-limiting");
      expect(r.err).toContain("--version X");
      expect(existsSync(r.home)).toBe(false);
    } finally { gh.srv.stop(true); }
  });

  test("another HTTP error from the API is named, not swallowed", async () => {
    const gh = withReleases([], { web: 500, api: 502 });
    try {
      const r = await installFrom(gh);
      expect(r.code).toBe(1);
      expect(r.err).toContain("HTTP 502");
    } finally { gh.srv.stop(true); }
  });

  test("a repository with no release: says there is none", async () => {
    const gh = withReleases([], { web: "none" });
    try {
      const r = await installFrom(gh);
      expect(r.code).toBe(1);
      expect(r.err).toContain("no published release");
    } finally { gh.srv.stop(true); }
  });

  test("a latest that is a release candidate, by the page or by the API, is refused", async () => {
    for (const mode of [{ web: "2026.12.10-rc.1" }, { web: 500, api: "2026.12.10-rc.1" }] as GhMode[]) {
      const gh = withReleases([], mode);
      try {
        const r = await installFrom(gh);
        expect(r.code).toBe(1);
        expect(r.err).toContain("a release candidate");
      } finally { gh.srv.stop(true); }
    }
  });

  test("a latest tag that is not a sproutd version is refused before any URL is built", async () => {
    const gh = withReleases([], { web: "1.2.3" });
    try {
      const r = await installFrom(gh);
      expect(r.code).toBe(1);
      expect(r.err).toContain("not a sproutd version");
    } finally { gh.srv.stop(true); }
  });

  test("a mirror (SPROUTD_DOWNLOAD_BASE) cannot say what is latest: it needs a version, and nothing asks GitHub", async () => {
    const gh = withReleases([], { web: "2026.12.10.2" });
    try {
      const r = await installFrom(gh, [], { SPROUTD_DOWNLOAD_BASE: "http://127.0.0.1:1/x" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("cannot say which release");
      expect(r.err).toContain("--version X");
      expect(gh.hits).toEqual([]);
    } finally { gh.srv.stop(true); }
  });

  test("--version without a value is an error", async () => {
    const r = await installFrom({ origin: "http://127.0.0.1:1" }, ["--version"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("--version needs a version");
  });

  test("a plain http GitHub URL is refused without the test hatch", async () => {
    const r = await installFrom({ origin: "http://127.0.0.1:1" }, [], { SPROUTD_ALLOW_HTTP: "" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("plain http");
  });
});

// The website serves a byte-for-byte copy of this script (sproutboat/site, web/public/sproutd/install.sh). Its test pins the same hash.
// Change this script and this test fails until the hash below is the new one: that is the reminder to copy the script to the site.
test("the script's hash is the one the website's copy is pinned to", () => {
  const SITE_COPY_SHA256 = "cd9d51f0bd0bb0a35029ed9786bc6dd777d30ca11bce27b1cbb1cdbbd7502001";
  const got = createHash("sha256").update(readFileSync(script)).digest("hex");
  expect(
    got,
    "scripts/install.sh changed: copy it to sproutboat/site web/public/sproutd/install.sh, put the new hash in that repo's test/sproutd-installer.test.js, and put it here",
  ).toBe(SITE_COPY_SHA256);
});
