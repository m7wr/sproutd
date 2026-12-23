/**
 * `sproutd service install | uninstall | status` (scripts/sproutd). The front command runs from a fake install laid out as the
 * installer makes it (PREFIX/share/sproutd/VERSION/daemon/bin/sproutd, `current`, PREFIX/bin/sproutd) with a fake `uname`, `id`,
 * `systemctl` and `loginctl` and a /proc of its own (SPROUTD_PROC), so the tests run the same on macOS and Linux, with no root and
 * no systemd. /ready is answered by a server in this process, so the script is spawned asynchronously. The real systemd run is
 * test/sproutd-service-vm.sh.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../scripts/sproutd");
const root = realpathSync(mkdtempSync(join(tmpdir(), "sproutd-service-test-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const sh = (body: string) => `#!/bin/sh\n${body}\n`;
const unameShim = sh(`case "$1" in -s) echo \${FAKE_OS:-Linux};; -m) echo x86_64;; *) echo \${FAKE_OS:-Linux};; esac`);
const idShim = sh(`case "$1" in -u) echo \${FAKE_UID:-1000};; *) echo tester;; esac`);
/** A systemctl that keeps "active", "enabled" and the main pid as files, logs every call, and runs a daemon whose /proc/PID/exe is
 * the daemon `current` points at. FAKE_NO_USER_MANAGER makes `--user show-environment` fail. */
const systemctlShim = sh(`echo "$*" >> "$FAKE_STATE/calls"
[ "$1" = --user ] || exit 2
shift
case "$1" in
  show-environment) [ -z "\${FAKE_NO_USER_MANAGER:-}" ] || exit 1 ;;
  start|restart)
    touch "$FAKE_STATE/active"; echo 4242 > "$FAKE_STATE/mainpid"; mkdir -p "$FAKE_STATE/proc/4242"
    ln -sfn "$(cd -P "$FAKE_SHARE/current/daemon" && pwd)/native-host" "$FAKE_STATE/proc/4242/exe" ;;
  enable) touch "$FAKE_STATE/enabled" ;;
  disable) rm -f "$FAKE_STATE/active" "$FAKE_STATE/enabled"; echo 0 > "$FAKE_STATE/mainpid" ;;
  is-enabled) if [ -e "$FAKE_STATE/enabled" ]; then echo enabled; else echo disabled; exit 1; fi ;;
  is-active)
    if [ -e "$FAKE_STATE/active" ]; then [ "$2" = --quiet ] || echo active; else [ "$2" = --quiet ] || echo inactive; exit 3; fi ;;
  show) echo "MainPID=$(cat "$FAKE_STATE/mainpid" 2>/dev/null || echo 0)" ;;
esac
exit 0`);
/** A loginctl with linger as a file; enable-linger works only when FAKE_LINGER_ALLOWED is set. */
const loginctlShim = sh(`echo "loginctl $*" >> "$FAKE_STATE/calls"
case "$*" in
  *show-user*) echo "Linger=$(cat "$FAKE_STATE/linger" 2>/dev/null || echo no)" ;;
  *enable-linger*) [ -n "\${FAKE_LINGER_ALLOWED:-}" ] || exit 1; echo yes > "$FAKE_STATE/linger" ;;
esac
exit 0`);

/** A machine: an install laid out as the installer lays it out, fake systemd state, a /ready server. */
function machine(versions: string[] = ["2026.12.10.2"], parent = "") {
  const dir = realpathSync(mkdtempSync(join(root, "m-")));
  const base = parent ? join(dir, parent) : dir;
  const home = join(base, "home");
  const prefix = join(home, ".local");
  const share = join(prefix, "share/sproutd");
  const state = join(dir, "fake");
  const shim = join(dir, "shim");
  mkdirSync(state, { recursive: true });
  mkdirSync(shim);
  mkdirSync(join(prefix, "bin"), { recursive: true });
  for (const [n, b] of Object.entries({ uname: unameShim, id: idShim, systemctl: systemctlShim, loginctl: loginctlShim })) {
    writeFileSync(join(shim, n), b);
    chmodSync(join(shim, n), 0o755);
  }
  const addVersion = (v: string) => {
    mkdirSync(join(share, v, "daemon/bin"), { recursive: true });
    copyFileSync(script, join(share, v, "daemon/bin/sproutd"));
    chmodSync(join(share, v, "daemon/bin/sproutd"), 0o755);
    // as in a release: the daemon is native-host, and sproutd is a link to it
    writeFileSync(join(share, v, "daemon/native-host"), sh(`echo daemon ${v}`));
    chmodSync(join(share, v, "daemon/native-host"), 0o755);
    symlinkSync("native-host", join(share, v, "daemon/sproutd"));
  };
  const setCurrent = (v: string) => {
    Bun.spawnSync(["ln", "-sfn", join(share, v), join(share, "current")]);
    Bun.spawnSync(["ln", "-sfn", join(share, "current/daemon/bin/sproutd"), join(prefix, "bin/sproutd")]);
  };
  for (const v of versions) addVersion(v);
  setCurrent(versions[versions.length - 1]!);
  let ready = 200;
  const srv = Bun.serve({ port: 0, fetch: (req) => (new URL(req.url).pathname === "/ready" ? new Response("ok", { status: ready }) : new Response("no", { status: 404 })) });
  const listen = `127.0.0.1:${srv.port}`;
  const unit = join(home, ".config/systemd/user/sproutd.service");
  const run = async (args: string[], env: Record<string, string> = {}, entry = join(prefix, "bin/sproutd")) => {
    const p = Bun.spawn(["/bin/sh", entry, "service", ...args], {
      env: {
        HOME: home, TMPDIR: dir, PATH: `${shim}:${process.env.PATH}`, FAKE_STATE: state, FAKE_SHARE: share,
        SPROUTD_SYSTEMD_DIR: dir, SPROUTD_PROC: join(state, "proc"), ...env,
      },
      stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, code };
  };
  const calls = () => (existsSync(join(state, "calls")) ? readFileSync(join(state, "calls"), "utf8").split("\n").filter(Boolean) : []);
  /** The calls that start, stop or change something (not the questions). */
  const acts = (from = 0) => calls().slice(from).filter((l) => /^(--user (daemon-reload|enable|disable|start|restart|reset-failed)|loginctl .*enable-linger)/.test(l));
  return { dir, home, prefix, share, state, shim, unit, listen, port: srv.port, run, calls, acts, addVersion, setCurrent, setReady: (c: number) => { ready = c; }, stop: () => srv.stop(true) };
}

const unitText = (share: string, listen: string) => `[Unit]
Description=sproutd, the Workers-compatible runtime
Documentation=https://sproutboat.com/docs/get-started/sproutd
After=network.target

[Service]
Type=simple
ExecStart=${share}/current/daemon/bin/sproutd serve ${share}/apps --state ${share}/state --listen ${listen}
Restart=on-failure
RestartSec=2
KillMode=mixed
OOMPolicy=continue
TimeoutStopSec=20
SyslogIdentifier=sproutd

[Install]
WantedBy=default.target
`;

async function withMachine(fn: (m: ReturnType<typeof machine>) => Promise<void>, versions?: string[], parent?: string) {
  const m = machine(versions, parent);
  try { await fn(m); } finally { m.stop(); }
}

describe("refusals, before anything is created", () => {
  test("not Linux", async () => {
    await withMachine(async (m) => {
      const r = await m.run(["install"], { FAKE_OS: "Darwin" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("Linux only");
      expect(existsSync(join(m.home, ".config"))).toBe(false);
    });
  });

  test("a system without systemd", async () => {
    await withMachine(async (m) => {
      for (const sub of ["install", "uninstall", "status"]) {
        const r = await m.run([sub], { SPROUTD_SYSTEMD_DIR: "/nonexistent/systemd" });
        expect([sub, r.code]).toEqual([sub, 1]);
        expect(r.err).toContain("needs systemd");
      }
      expect(existsSync(join(m.home, ".config"))).toBe(false);
      expect(m.calls()).toEqual([]);
    });
  });

  test("a login with no systemd user manager says what to do", async () => {
    await withMachine(async (m) => {
      const r = await m.run(["install"], { FAKE_NO_USER_MANAGER: "1" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("no user manager");
      expect(r.err).toContain("sudo loginctl enable-linger");
      expect(existsSync(join(m.home, ".config"))).toBe(false);
    });
  });

  test("root", async () => {
    await withMachine(async (m) => {
      const r = await m.run(["install"], { FAKE_UID: "0" });
      expect(r.code).toBe(1);
      expect(r.err).toContain("not as root");
      expect(m.acts()).toEqual([]);
    });
  });

  test("a sproutd that the install script did not install (unpacked by hand, or run from a checkout)", async () => {
    await withMachine(async (m) => {
      const r = await m.run(["install"], {}, script);
      expect(r.code).toBe(1);
      expect(r.err).toContain("not installed by the install script");
      expect(r.err).toContain("install.sh");
      expect(existsSync(join(m.home, ".config"))).toBe(false);
    });
  });

  test("an install folder that is not safe in a unit file", async () => {
    await withMachine(async (m) => {
      const r = await m.run(["install"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain("may only have letters");
      expect(existsSync(m.unit)).toBe(false);
    }, undefined, "my sproutd");
  });

  test("bad options", async () => {
    await withMachine(async (m) => {
      for (const bad of ["host name:80", "127.0.0.1", "127.0.0.1:", ":x", "a;b:80", "$HOME:80", "127.0.0.1:80%n"]) {
        const r = await m.run(["install", "--listen", bad]);
        expect([bad, r.code]).toEqual([bad, 1]);
        expect(r.err).toContain("--listen takes [HOST:]PORT");
      }
      expect((await m.run(["install", "--listen"])).err).toContain("--listen needs");
      expect((await m.run(["install", "--bogus"])).err).toContain("unknown option --bogus");
      expect((await m.run(["uninstall", "--listen", "80"])).err).toContain("unknown option");
      expect((await m.run(["status", "--bogus"])).err).toContain("unknown option");
      expect((await m.run(["bogus"])).err).toContain("unknown command bogus");
      expect(m.acts()).toEqual([]);
      expect(existsSync(m.unit)).toBe(false);
    });
  });

  test("help prints the usage and does nothing", async () => {
    await withMachine(async (m) => {
      for (const args of [[], ["--help"], ["help"], ["install", "--help"], ["uninstall", "-h"], ["status", "--help"]]) {
        const r = await m.run(args);
        expect([args, r.code]).toEqual([args, 0]);
        expect(r.out).toContain("usage: sproutd service install");
      }
      expect(m.calls()).toEqual([]);
      expect(existsSync(join(m.home, ".config"))).toBe(false);
    });
  });
});

describe("sproutd service install", () => {
  test("a fresh install writes the unit, makes the folders, enables and starts it, and waits for /ready", async () => {
    await withMachine(async (m) => {
      const r = await m.run(["install", "--listen", m.listen], { FAKE_LINGER_ALLOWED: "1" });
      expect([r.code, r.err]).toEqual([0, ""]);
      expect(readFileSync(m.unit, "utf8")).toBe(unitText(m.share, m.listen));
      expect(statSync(join(m.share, "state")).mode & 0o777).toBe(0o700);
      expect(existsSync(join(m.share, "apps"))).toBe(true);
      expect(m.acts().filter((l) => l.startsWith("--user"))).toEqual(["--user daemon-reload", "--user enable sproutd.service", "--user start sproutd.service"]);
      expect(r.out).toContain(`sproutd 2026.12.10.2 is serving on ${m.listen}`);
      expect(r.out).toContain("Linger is on");
      expect(r.out).not.toContain("sudo");
      expect(r.out).toContain("Serve-only install"); // the fake install has no bun
    });
  });

  test("a bare port means loopback", async () => {
    await withMachine(async (m) => {
      const r = await m.run(["install", "--listen", String(m.port)]);
      expect(r.code).toBe(0);
      expect(readFileSync(m.unit, "utf8")).toContain(`--listen 127.0.0.1:${m.port}\n`);
    });
  });

  test("the compiler is mentioned when the install has one", async () => {
    await withMachine(async (m) => {
      mkdirSync(join(m.share, "2026.12.10.2/bun"), { recursive: true });
      writeFileSync(join(m.share, "2026.12.10.2/bun/bun"), sh("echo 1.4.5"));
      chmodSync(join(m.share, "2026.12.10.2/bun/bun"), 0o755);
      const r = await m.run(["install", "--listen", m.listen]);
      expect(r.out).toContain("The compiler is installed");
      expect(r.out).not.toContain("Serve-only");
    });
  });

  test("when linger cannot be turned on without sudo, it prints the one sudo line and never runs it", async () => {
    await withMachine(async (m) => {
      const r = await m.run(["install", "--listen", m.listen]);
      expect(r.code).toBe(0);
      expect(r.out).toContain("sudo loginctl enable-linger tester");
      expect(m.calls().some((l) => l.startsWith("sudo") || l.includes(" sudo"))).toBe(false);
      expect(m.calls().some((l) => l.includes("enable-linger"))).toBe(true); // it did try, as the user
    });
  });

  test("a second run changes nothing: same unit, no restart, no start", async () => {
    await withMachine(async (m) => {
      await m.run(["install", "--listen", m.listen]);
      const before = readFileSync(m.unit, "utf8");
      const n = m.calls().length;
      const r = await m.run(["install", "--listen", m.listen]);
      expect(r.code).toBe(0);
      expect(r.out).toContain("nothing changed");
      expect(readFileSync(m.unit, "utf8")).toBe(before);
      expect(m.acts(n).some((l) => /--user (re)?start/.test(l))).toBe(false);
    });
  });

  test("an upgrade (the installer ran again: a new version, current moved) restarts onto it, and keeps the apps, the state and the address", async () => {
    await withMachine(async (m) => {
      await m.run(["install", "--listen", m.listen]);
      writeFileSync(join(m.share, "apps/marker.txt"), "mine");
      writeFileSync(join(m.share, "state/admin.token"), "tok");
      const unitBefore = readFileSync(m.unit, "utf8");
      // what install.sh does for a new version: a new folder, current moved, the bin link kept
      m.addVersion("2026.12.11");
      m.setCurrent("2026.12.11");
      const n = m.calls().length;
      const r = await m.run(["install"]); // no --listen: the installed address stays
      expect(r.code).toBe(0);
      expect(r.out).toContain("restarting onto it");
      expect(r.out).toContain(`sproutd 2026.12.11 is serving on ${m.listen}`);
      expect(readFileSync(m.unit, "utf8")).toBe(unitBefore);
      expect(m.acts(n)).toContain("--user restart sproutd.service");
      expect(readFileSync(join(m.share, "apps/marker.txt"), "utf8")).toBe("mine");
      expect(readFileSync(join(m.share, "state/admin.token"), "utf8")).toBe("tok");
      // and now it is current: another run changes nothing
      const n2 = m.calls().length;
      const again = await m.run(["install"]);
      expect(again.out).toContain("nothing changed");
      expect(m.acts(n2).some((l) => /--user (re)?start/.test(l))).toBe(false);
    }, ["2026.12.10.2"]);
  });

  test("the same folder replaced under a running daemon (its exe is deleted) restarts too", async () => {
    await withMachine(async (m) => {
      await m.run(["install", "--listen", m.listen]);
      const exe = join(m.state, "proc/4242/exe");
      const target = Bun.spawnSync(["readlink", exe]).stdout.toString().trim();
      Bun.spawnSync(["ln", "-sfn", `${target} (deleted)`, exe]);
      const n = m.calls().length;
      const r = await m.run(["install"]);
      expect(r.code).toBe(0);
      expect(m.acts(n)).toContain("--user restart sproutd.service");
    });
  });

  test("a start that is still the front command compiling (the pid is not the daemon yet) is not restarted", async () => {
    await withMachine(async (m) => {
      await m.run(["install", "--listen", m.listen]);
      Bun.spawnSync(["ln", "-sfn", "/bin/sh", join(m.state, "proc/4242/exe")]);
      const n = m.calls().length;
      const r = await m.run(["install"]);
      expect(r.out).toContain("nothing changed");
      expect(m.acts(n).some((l) => /--user (re)?start/.test(l))).toBe(false);
    });
  });

  test("--listen changes the unit and restarts; a re-run without it keeps the new address", async () => {
    await withMachine(async (m) => {
      await m.run(["install", "--listen", m.listen]);
      // the new address is the fake server's under another host spelling, so /ready still answers
      const wide = `0.0.0.0:${m.port}`;
      const n = m.calls().length;
      const r = await m.run(["install", `--listen=${wide}`]);
      expect(r.code).toBe(0);
      expect(readFileSync(m.unit, "utf8")).toBe(unitText(m.share, wide));
      expect(m.acts(n)).toContain("--user restart sproutd.service");
      await m.run(["install"]);
      expect(readFileSync(m.unit, "utf8")).toBe(unitText(m.share, wide));
    });
  });

  test("a stopped service is started by a re-run", async () => {
    await withMachine(async (m) => {
      await m.run(["install", "--listen", m.listen]);
      rmSync(join(m.state, "active"));
      const n = m.calls().length;
      const r = await m.run(["install"]);
      expect(r.out).toContain("Starting sproutd");
      expect(m.acts(n)).toContain("--user start sproutd.service");
    });
  });

  test("it works through a path that is not the symlink in PREFIX/bin", async () => {
    await withMachine(async (m) => {
      const r = await m.run(["install", "--listen", m.listen], {}, join(m.share, "current/daemon/bin/sproutd"));
      expect([r.code, r.err]).toEqual([0, ""]);
      expect(readFileSync(m.unit, "utf8")).toBe(unitText(m.share, m.listen));
    });
  });
});

describe("sproutd service status", () => {
  test("no service installed: says so, exit 1, changes nothing", async () => {
    await withMachine(async (m) => {
      const r = await m.run(["status"]);
      expect(r.code).toBe(1);
      expect(r.out).toContain("No sproutd service is installed");
      expect(m.acts()).toEqual([]);
    });
  });

  test("a running service: the unit state, the address, the folders, linger and /ready; exit 0; read only", async () => {
    await withMachine(async (m) => {
      await m.run(["install", "--listen", m.listen], { FAKE_LINGER_ALLOWED: "1" });
      const n = m.calls().length;
      const r = await m.run(["status"]);
      expect([r.code, r.err]).toEqual([0, ""]);
      expect(r.out).toContain("active (enabled at login)");
      expect(r.out).toContain("2026.12.10.2 installed");
      expect(r.out).toContain(`listen    ${m.listen}`);
      expect(r.out).toContain("ready     yes");
      expect(r.out).toContain(`apps      ${m.share}/apps`);
      expect(r.out).toContain(`state     ${m.share}/state`);
      expect(r.out).toContain(`unit      ${m.unit}`);
      expect(r.out).toContain("linger    on");
      expect(m.acts(n)).toEqual([]);
    });
  });

  test("not ready, linger off and a stale daemon are shown, and exit 1; it does not turn linger on", async () => {
    await withMachine(async (m) => {
      await m.run(["install", "--listen", m.listen]);
      m.setReady(503);
      m.addVersion("2026.12.11");
      m.setCurrent("2026.12.11");
      const n = m.calls().length;
      const r = await m.run(["status"]);
      expect(r.code).toBe(1);
      expect(r.out).toContain("ready     no (/ready answered 503)");
      expect(r.out).toContain("linger    off");
      expect(r.out).toContain("sudo loginctl enable-linger tester");
      expect(r.out).toContain("older than that");
      expect(m.acts(n)).toEqual([]);
    }, ["2026.12.10.2"]);
  });

  test("a stopped service is inactive, exit 1", async () => {
    await withMachine(async (m) => {
      await m.run(["install", "--listen", m.listen]);
      rmSync(join(m.state, "active"));
      const r = await m.run(["status"]);
      expect(r.code).toBe(1);
      expect(r.out).toContain("inactive");
    });
  });
});

describe("sproutd service uninstall", () => {
  test("stops and removes the unit, keeps the apps, the state and the install, and is safe to repeat", async () => {
    await withMachine(async (m) => {
      await m.run(["install", "--listen", m.listen]);
      writeFileSync(join(m.share, "apps/keep.txt"), "x");
      writeFileSync(join(m.share, "state/admin.token"), "tok");
      const n = m.calls().length;
      const first = await m.run(["uninstall"]);
      expect(first.code).toBe(0);
      expect(first.out).toContain("Kept:");
      expect(existsSync(m.unit)).toBe(false);
      expect(existsSync(join(m.state, "active"))).toBe(false);
      expect(m.calls().slice(n)).toContain("--user disable --now sproutd.service");
      expect(m.calls().slice(n)).toContain("--user daemon-reload");
      expect(readFileSync(join(m.share, "apps/keep.txt"), "utf8")).toBe("x");
      expect(readFileSync(join(m.share, "state/admin.token"), "utf8")).toBe("tok");
      expect(existsSync(join(m.share, "current/daemon/bin/sproutd"))).toBe(true);
      const second = await m.run(["uninstall"]);
      expect(second.code).toBe(0);
      expect(second.out).toContain("No sproutd service is installed");
      // and install brings it back
      const back = await m.run(["install", "--listen", m.listen]);
      expect(back.code).toBe(0);
      expect(readFileSync(join(m.share, "apps/keep.txt"), "utf8")).toBe("x");
    });
  });
});

test("the front command's own commands are unchanged: `sproutd status` still goes to the daemon", async () => {
  await withMachine(async (m) => {
    writeFileSync(join(m.share, "2026.12.10.2/daemon/native-host"), sh(`echo "daemon $*"`));
    const p = Bun.spawnSync(["/bin/sh", join(m.prefix, "bin/sproutd"), "status", "--state", "x"]);
    expect(p.stdout.toString().trim()).toBe("daemon status --state x");
  });
});
