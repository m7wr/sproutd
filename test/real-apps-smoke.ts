#!/usr/bin/env bun
/**
 * The CLI examples' own checks (examples/checks.ts: what each example is expected to answer, shared by the
 * standalone smoke and the workerd run), run against every app in one sproutd host with --cgroup, each at
 * http://127.0.0.1:PORT/<slot>.
 *
 *   bun real-apps-smoke.ts CANDIDATE CHECKS_TS RESULT.json [--hosts|--serve]   (Linux, systemd --user)
 *
 * CHECKS_TS is examples/checks.ts of a sproutboat/cli checkout (it imports ../src and ../test/fixtures from there).
 * --hosts routes each app by hostname (app-SLOT.localhost, B12) instead of the
 * /SLOT path prefix, and gives each example its SECRETS entry as a secrets
 * file (B11), the way a standalone launch would.
 * --serve does the same through `native-host serve CONFIG` (B2): apps named after
 * their example, modules referenced in place, and /ID/ path routing left off.
 *
 * CANDIDATE is a pack-compatibility-proof.ts output built by build/a21/build-dynamic-apps.ts
 * and build-native-host.ts. A family with no entry in CHECKS (stress, workers-contract, the wv-* programs, alchemy-shape) is
 * listed as "(no smoke check)": it is admitted, packed and booted, never asked.
 */
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const serve = process.argv.includes("--serve");
const hosts = serve || process.argv.includes("--hosts");
const [candidate, checksPath, resultPath] = process.argv.slice(2).filter((a) => !a.startsWith("--")).map((p) => resolve(p));
const native = join(candidate, "native-host");
const families: string[] = JSON.parse(readFileSync(join(candidate, "manifest.json"), "utf8")).programs.map((r: { family: string }) => r.family);

// checks.ts is the CLI's own module with no side effects: CHECKS (name -> request list) and SECRETS (name -> env).
const { CHECKS, SECRETS } = (await import(checksPath)) as { CHECKS: Record<string, Check>; SECRETS: Map<string, Record<string, string>> };
type Check = (base: string, ok: (c: string, cond: boolean, detail?: unknown) => void, context: { fetch: typeof fetch; text: (url: string, init?: RequestInit) => Promise<string>; runtime: "standalone" }) => Promise<void>;
const context = { fetch, text: async (url: string, init?: RequestInit) => (await fetch(url, init)).text(), runtime: "standalone" as const };
const EXAMPLES: Record<string, Check> = { ...CHECKS };
// Apps outside examples/: checks that need no secrets or seeded data.
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-real-${process.pid}`);
mkdirSync(join(scratch, "state"), { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(native, name), join(scratch, name));
families.forEach((_, i) => {
  symlinkSync(join(native, `app-${i}.so`), join(scratch, `slot-${i}.so`));
  // the fork server (#126) refuses a named secrets file that is not a regular file: the layout names secrets-N.env for every slot
  if (!serve) writeFileSync(join(scratch, `secrets-${i}.env`), "", { mode: 0o600 });
});
// a family is the example's name, with the fixtures/ prefix the CLI gives some of them
const exampleName = (family: string) => [family, `fixtures/${family}`, family.replace(/^wv-/, "worker-")].find((n) => n in EXAMPLES) ?? family;
const appId = (slot: number) => (serve ? families[slot] : String(slot));
const hostOf = (slot: number) => `${serve ? families[slot] : `app-${slot}`}.localhost`;
if (serve) {
  const lines = [`runtime ${scratch}`, `state ${join(scratch, "apps")}`, "port 0", "cgroup on"];
  families.forEach((family, i) => {
    lines.push(`app ${family} ${join(native, `app-${i}.so`)}`, `host ${family} ${hostOf(i)}`);
    const env = SECRETS.get(exampleName(family));
    if (env) {
      writeFileSync(join(scratch, `${family}.env`), Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join(""), { mode: 0o600 });
      lines.push(`secrets ${family} ${family}.env`);
    }
  });
  writeFileSync(join(scratch, "sproutd.conf"), lines.join("\n") + "\n");
} else if (hosts) {
  writeFileSync(join(scratch, "routes"), families.map((_, i) => `app-${i}.localhost ${i}\n`).join(""));
  families.forEach((family, i) => {
    const env = SECRETS.get(exampleName(family));
    if (env) writeFileSync(join(scratch, `secrets-${i}.env`), Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join(""), { mode: 0o600 });
  });
}
const unit = `sb-real-${process.pid}`;
const host = Bun.spawn(
  ["systemd-run", "--user", "--scope", "--quiet", `--unit=${unit}`, "-p", "Delegate=yes", "-p", "MemoryMax=1536M", "-p", "MemorySwapMax=0", join(native, "native-host"), ...(serve ? ["serve", join(scratch, "sproutd.conf")] : [String(families.length), "0", scratch, "--dynamic-template", "--cgroup", ...(hosts ? [`--routes=${join(scratch, "routes")}`] : [])])],
  { cwd: join(scratch, "state"), stdout: "pipe", stderr: Bun.file(join(scratch, "stderr.log")) },
);
const rows: { slot: number; family: string; check: string; ok: boolean; detail?: unknown }[] = [];
try {
  const reader = host.stdout.getReader();
  const { port, sandbox } = JSON.parse(new TextDecoder().decode((await reader.read()).value).split("\n")[0]);
  for (const [slot, family] of families.entries()) {
    const name = exampleName(family);
    const check = EXAMPLES[name];
    if (!check) {
      // Generated density programs ride along unchecked; bench-distinct.ts measures them.
      if (!family.startsWith("mix")) rows.push({ slot, family, check: "(no smoke check)", ok: true });
      continue;
    }
    try {
      await check(hosts ? `http://${hostOf(slot)}:${port}` : `http://127.0.0.1:${port}/${slot}`, (c: string, cond: boolean, detail?: unknown) => rows.push({ slot, family, check: c, ok: cond, detail }), context);
    } catch (error) {
      rows.push({ slot, family, check: "(threw)", ok: false, detail: String(error) });
    }
  }
  if (serve) {
    // Path routing is off by default: an app is not reachable by id on a foreign host.
    const byPath = await fetch(`http://127.0.0.1:${port}/${appId(0)}/`);
    rows.push({ slot: 0, family: "(host)", check: "no /ID/ routing without path-routing on", ok: byPath.status === 404, detail: { status: byPath.status } });
  }
  const failed = rows.filter((r) => !r.ok);
  writeFileSync(resultPath, JSON.stringify({ sandbox, routing: serve ? "serve-config" : hosts ? "hostname" : "path", apps: families.length, checks: rows.length, failed: failed.length, rows, stderr: readFileSync(join(scratch, "stderr.log"), "utf8").slice(-4000) }, null, 2));
  for (const r of rows) console.log(`${r.ok ? "ok  " : "FAIL"} ${r.family}: ${r.check}${r.ok || r.detail === undefined ? "" : " " + JSON.stringify(r.detail)}`);
  console.log(`${rows.length - failed.length}/${rows.length} checks passed across ${families.length} apps (${sandbox})`);
} finally {
  host.kill(9);
  await host.exited;
  Bun.spawnSync(["systemctl", "--user", "stop", `${unit}.scope`]);
  rmSync(scratch, { recursive: true, force: true });
}
