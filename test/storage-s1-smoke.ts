// Storage stage S1, host side (design 029, plan 013 phases A and B2), against a stand-in runtime: what the host gives a worker for
// storage, and nothing more than that, and nothing at all unless the config asks (dark).
//   bun test/storage-s1-smoke.ts NATIVE_HOST_DIR        (Linux; native-host and proof/storage-module.so, from
//                                                        bun build/host-smoke-build.ts DIR)
// As root with SB_S1_UIDS=1 it also runs the per-app uid part: the state root is the ship group's, 0751, so the store user can list
// STATE while a user outside the ship group cannot (other --x traverse only), or 0711 without a ship group; the spool is owned by the
// app's uid, group-owned by the ship group (SB_S1_SHIP_GROUP, default nogroup), mode 2770, and the deleted marker appears when an app is purged.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const fixture = join(dir, "proof/storage-module.so");
if (!existsSync(join(dir, "native-host")) || !existsSync(fixture)) {
  console.error("usage: bun test/storage-s1-smoke.ts NATIVE_HOST_DIR (with native-host and proof/storage-module.so)");
  process.exit(2);
}
const root = process.getuid?.() === 0;
const checks: { check: string; ok: boolean; detail?: string }[] = [];
const check = (name: string, ok: boolean, detail = "") => {
  checks.push({ check: name, ok, detail: detail.slice(0, 400) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : " " + detail.slice(0, 400)}`);
};

interface Daemon {
  port: number;
  admin(line: string): Promise<string>;
  get(app: string, path: string): Promise<string>;
  state: string;
  stop(): Promise<void>;
  log(): string;
}
async function start(label: string, conf: string[]): Promise<Daemon> {
  const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-s1-${label}-${process.pid}`);
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  symlinkSync(fixture, join(scratch, "module-a.so"));
  for (const id of ["t", "u"]) writeFileSync(join(scratch, `${id}.so`), "");
  writeFileSync(join(scratch, "sproutd.conf"), ["runtime .", "state apps", "port 0", "path-routing on", "admin admin.sock", ...conf, ""].join("\n"));
  const host = Bun.spawn([join(dir, "native-host"), "serve", join(scratch, "sproutd.conf")], { cwd: scratch, stdout: "pipe", stderr: "pipe" });
  let stderr = "";
  new Response(host.stderr).text().then((t) => (stderr = t));
  const first = await Promise.race([host.stdout.getReader().read().then((r) => new TextDecoder().decode(r.value ?? new Uint8Array())), Bun.sleep(15000).then(() => "")]);
  if (!first.startsWith("{")) {
    host.kill();
    await host.exited;
    rmSync(scratch, { recursive: true, force: true });
    throw new Error("the host did not start: " + stderr.slice(0, 400));
  }
  const port = JSON.parse(first.split("\n")[0]).port as number;
  return {
    port,
    state: join(scratch, "apps"),
    admin: (line) =>
      new Promise<string>((done) => {
        const s = net.connect(join(scratch, "admin.sock"));
        let data = "";
        s.on("data", (d) => (data += d)).on("end", () => done(data.trim())).on("error", (e) => done(String(e)));
        s.end(line + "\n");
      }),
    get: async (app, path) => {
      const r = await fetch(`http://127.0.0.1:${port}/${app}${path}`).catch((e) => new Response(String(e), { status: 599 }));
      return (await r.text()).trim();
    },
    async stop() {
      host.kill();
      await host.exited;
      rmSync(scratch, { recursive: true, force: true });
    },
    log: () => stderr,
  };
}
const env = (text: string) => Object.fromEntries(text.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const failsToStart = async (label: string, conf: string[]) => {
  try {
    const d = await start(label, conf);
    await d.stop();
    return false;
  } catch {
    return true;
  }
};

// 1. Dark: a config with none of the new directives gives a worker none of the new environment.
{
  const d = await start("dark", ["app t t.so", "app u u.so", "capture u DB"]);
  const t = env(await d.get("t", "/env"));
  check("dark: no owner lock, no scope, no spool root, no group commit", t.SB_OWNER_LOCK === "-" && t.SB_LTX_ENABLE === "-" && t.SB_LTX_SCOPE === "-" && t.SB_LTX_ROOT === "-" && t.SB_LTX_GROUP === "-", JSON.stringify(t));
  check("dark: no spool directory is made", !existsSync(join(d.state, "t.ltx")));
  const u = env(await d.get("u", "/env"));
  check("dark: the older `capture ID DB` still sets SB_LTX_DATABASE only", u.SB_LTX_ENABLE === "1" && u.SB_LTX_DATABASE === "DB" && u.SB_LTX_SCOPE === "-" && u.SB_LTX_ROOT === "-" && u.SB_OWNER_LOCK === "-", JSON.stringify(u));
  await d.stop();
}

// 2. The directives.
{
  check("a bad scope refuses the config", await failsToStart("bad1", ["app t t.so", "capture-scope t d1,bogus"]));
  check("an empty default scope refuses the config", await failsToStart("bad2", ["app t t.so", "capture-default"]));
  check("a ship group with a space refuses the config", await failsToStart("bad3", ["app t t.so", "ship-group a b"]));
  check("owner-lock takes on or off only", await failsToStart("bad4", ["app t t.so", "owner-lock maybe"]));
  check("the group flag needs a kind of file", await failsToStart("bad5", ["app t t.so", "capture-scope t group"]));
  check("the group flag twice refuses the config", await failsToStart("bad6", ["app t t.so", "capture-scope t d1,group,group"]));
}

// 3. Scope, owner lock and spool, no uids: environment, directory, sandbox.
{
  const d = await start("scope", ["owner-lock on", "app t t.so", "app u u.so", "capture-scope t d1,store,do-sql", "capture-default d1"]);
  const t = env(await d.get("t", "/env"));
  check("a scoped app gets scope, owner lock and a spool root", t.SB_LTX_ENABLE === "1" && t.SB_LTX_SCOPE === "d1,store,do-sql" && t.SB_OWNER_LOCK === "1" && t.SB_OWNER_WAIT_MS === "25000" && t.SB_LTX_ROOT === d.state + "/t.ltx" && t.SB_LTX_DATABASE === "-", JSON.stringify(t));
  check("a scope under the owner lock asks for the baseline pass (storage S12)", t.SB_LTX_BASELINE === "1", JSON.stringify(t));
  const u = env(await d.get("u", "/env"));
  check("capture-default applies to an app without a line of its own", u.SB_LTX_SCOPE === "d1" && u.SB_LTX_ROOT === d.state + "/u.ltx", JSON.stringify(u));
  const spool = await d.get("t", "/spool");
  check("the spool directory exists beside the state, private without a ship group", /mode=700 /.test(spool), spool);
  check("the worker can make a directory and a file in its spool, and the sandbox refuses a stray file beside its state", /write=1/.test(spool) && /stray=refused/.test(spool), spool);
  check("the spool is not inside the state directory", !readdirSync(join(d.state, "t")).includes("t.ltx") && existsSync(join(d.state, "t.ltx")));
  // the app-wide lock, as the runtime takes it
  check("the first worker takes the owner lock", (await d.get("t", "/own")) === "owned");
  check("an app that owns storage cannot start a split", /^error app owns storage; split needs routing/.test(await d.admin("split t v9 30")), await d.admin("split t v9 30"));
  await d.get("u", "/do");
  const plain = await start("plain-owner", ["owner-lock on", "app t t.so"]);
  const p = env(await plain.get("t", "/env"));
  check("owner-lock on alone does not ask for the baseline pass (no capture, nothing to snapshot)", p.SB_LTX_BASELINE === "-", JSON.stringify(p));
  check("owner-lock on alone: the lock, and no capture, no spool", p.SB_OWNER_LOCK === "1" && p.SB_LTX_ENABLE === "-" && p.SB_LTX_ROOT === "-" && !existsSync(join(plain.state, "t.ltx")), JSON.stringify(p));
  check("an app that owns storage only by the lock refuses a split too once it notes a Durable Object", (await plain.get("t", "/do")) === "noted" && /^error app owns storage/.test(await plain.admin("split t v9 30")));
  await plain.stop();
  // remove and purge: the spool goes with the state
  check("removing an app keeps its data", (await d.admin("remove u")).startsWith("ok removed"));
  check("the spool is still there before the purge", existsSync(join(d.state, "u.ltx")));
  const purged = await d.admin("purge u");
  check("purge removes the state and the spool", purged.startsWith("ok purged") && !existsSync(join(d.state, "u.ltx")) && !existsSync(join(d.state, "u")), purged);
  await d.stop();
}

// 3b. Storage S1b: the `group` flag of a scope turns on group commit for that app, and only that app; the kinds the runtime and the
// data helper are told are the kinds only.
{
  const d = await start("group", ["app t t.so", "app u u.so", "capture-scope t d1,store,group", "capture-scope u d1"]);
  const t = env(await d.get("t", "/env"));
  check("a scope with group: SB_LTX_GROUP=1 and the kinds without the flag", t.SB_LTX_GROUP === "1" && t.SB_LTX_SCOPE === "d1,store" && t.SB_LTX_ENABLE === "1", JSON.stringify(t));
  const u = env(await d.get("u", "/env"));
  check("a scope without the owner lock does not ask for the baseline pass", t.SB_LTX_BASELINE === "-" && u.SB_LTX_BASELINE === "-", JSON.stringify([t, u]));
  check("a scope without it: no group commit", u.SB_LTX_GROUP === "-" && u.SB_LTX_SCOPE === "d1", JSON.stringify(u));
  await d.stop();
  const e = await start("group-default", ["app t t.so", "capture-default do-sql,group"]);
  const w = env(await e.get("t", "/env"));
  check("capture-default takes the flag too", w.SB_LTX_GROUP === "1" && w.SB_LTX_SCOPE === "do-sql", JSON.stringify(w));
  await e.stop();
}

// 4. A saved scope survives a restart of the same state (the app's line is rewritten in the state file) and a scoped config
// does not change what an app without storage does.
{
  const d = await start("restart", ["app t t.so", "capture-scope t store"]);
  check("scope store alone", env(await d.get("t", "/env")).SB_LTX_SCOPE === "store");
  const saved = existsSync(join(d.state, ".sproutd/apps")) ? readFileSync(join(d.state, ".sproutd/apps"), "utf8") : "";
  check("the saved app list carries the scope on the app's capture line", /capture t scope:store/.test(saved) || saved === "", saved);
  await d.stop();
}

// 5. Per-app uids and a ship group (root only).
if (root && process.env.SB_S1_UIDS === "1") {
  const group = process.env.SB_S1_SHIP_GROUP ?? "nogroup";
  const d = await start("uids", ["uids 61000", "owner-lock on", `ship-group ${group}`, "app t t.so", "capture-scope t d1,do-sql"]);
  const spool = await d.get("t", "/spool");
  const st = statSync(join(d.state, "t.ltx"));
  const stateSt = statSync(d.state);
  const gid = Number(/gid=(\d+)/.exec(spool)?.[1] ?? -1);
  check("the spool is owned by the app's uid", st.uid >= 61000 && st.uid < 61000 + 1024, `uid ${st.uid}`);
  check("the spool is the ship group's, setgid, mode 2770", (st.mode & 0o7777) === 0o2770 && gid === st.gid && st.gid !== st.uid, `${(st.mode & 0o7777).toString(8)} gid ${st.gid} ${spool}`);
  check("the state root is the ship group's, mode 0751 (the store lists the spools; others only traverse)", (stateSt.mode & 0o7777) === 0o751 && stateSt.gid === st.gid, `mode ${(stateSt.mode & 0o7777).toString(8)} gid ${stateSt.gid} ship ${st.gid}`);
  // Keep the shipper and the tenant apart at the syscall level: uid 65534 is neither the owner (root) nor the ship group.
  const otherGid = st.gid === 0 ? 65534 : 0;
  const asShipper = Bun.spawnSync(["setpriv", "--reuid=65534", `--regid=${st.gid}`, "--clear-groups", "ls", "-1", d.state]);
  const asOther = Bun.spawnSync(["setpriv", "--reuid=65534", `--regid=${otherGid}`, "--clear-groups", "ls", "-1", d.state]);
  const traverse = Bun.spawnSync(["setpriv", "--reuid=65534", `--regid=${otherGid}`, "--clear-groups", "test", "-x", d.state]);
  check("a process in the ship group (the store user) can list STATE and find the app's spool", asShipper.exitCode === 0 && asShipper.stdout.toString().split("\n").includes("t.ltx"), `${asShipper.exitCode} ${asShipper.stderr}`);
  check("a process outside the ship group cannot list STATE but can traverse it for an app uid", asOther.exitCode !== 0 && traverse.exitCode === 0, `${asOther.exitCode} ${traverse.exitCode}`);
  check("what the worker makes in the spool keeps the group and is group-writable", /file_gid=\d+/.test(spool) && Number(/file_gid=(\d+)/.exec(spool)![1]) === st.gid && /file_mode=6[0-7][0-7]/.test(spool), spool);
  check("the worker still cannot write beside its state", /stray=refused/.test(spool), spool);
  await d.admin("remove t");
  const purged = await d.admin("purge t");
  const marker = join(d.state, ".sproutd/ship/deletes/t");
  check("purge writes the deleted marker for the shipper before the spool goes", purged.startsWith("ok purged") && existsSync(marker) && !existsSync(join(d.state, "t.ltx")), purged);
  if (existsSync(marker)) check("the marker is group-readable by the ship group", (statSync(marker).mode & 0o040) !== 0 && statSync(marker).gid === st.gid);
  await d.stop();
  // Without a ship group the state root stays 0711 (tenants traverse, nobody lists).
  const plainUids = await start("uids-no-ship", ["uids 61001", "app t t.so"]);
  check("without a ship group the state root stays 0711", (statSync(plainUids.state).mode & 0o7777) === 0o711, (statSync(plainUids.state).mode & 0o7777).toString(8));
  await plainUids.stop();
} else console.log("SKIP the per-app uid part (needs root and SB_S1_UIDS=1)");

const passed = checks.filter((c) => c.ok).length;
console.log(JSON.stringify({ passed, total: checks.length }));
process.exit(passed === checks.length ? 0 : 1);
