// Per-app trigger and edge tokens (A12, design 039): NATIVE_HOST TRIGGER_MODULE.so. Linux, cgroup v2, systemd --user.
//
// TRIGGER_MODULE.so is test/fixtures/trigger-module.c: a stand-in runtime that reads SB_BROKER_TOKEN and SB_EDGE_TOKEN from its own environment
// as the real runtime does and answers whether a pair it is shown is its own. Checked: two apps hold different pairs (and none is shared
// across six); an app's pair is stable across its reaped and respawned workers and across a redeploy; an app removed and deployed again gets a
// new pair; a worker refuses another app's pair and accepts its own. Tokens are compared in memory and never printed. The frontend's use of the
// right token (triggers carry the app's own, a service call the callee's) is checked by trigger-smoke.ts, b22-smoke.ts and the service smoke.
import { check, cleanup, finish, scratchDir, sleep, startDaemon } from "./smoke-host";

const [hostBin, module] = process.argv.slice(2);
if (!hostBin || !module) { console.error("usage: bun token-isolation-smoke.ts NATIVE_HOST TRIGGER_MODULE.so"); process.exit(2); }
const dir = scratchDir("tokens", module);
const ids = ["t1", "t2", "t3", "t4", "t5", "t6"];
let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
try {
  daemon = await startDaemon(hostBin, dir, "tok", ["reap-ms 1000", ...ids.flatMap((id) => [`app ${id} app.so`, `host ${id} ${id}.localhost`])]);
  const d = daemon;
  const pair = async (id: string) => { const r = (await d.get(`${id}.localhost`, "/tokens")).body.split(" "); return { b: r[0], e: r[1] }; };
  const hex32 = (s: string) => /^[0-9a-f]{32}$/.test(s);
  const pairs = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await pair(id)])));
  check("every app has a broker token and an edge token of 128 random bits", ids.every((id) => hex32(pairs[id].b) && hex32(pairs[id].e)), "");
  check("no two of the twelve tokens are equal", new Set(ids.flatMap((id) => [pairs[id].b, pairs[id].e])).size === 12, "");
  const verdict = async (id: string, p: { b: string; e: string }) => (await d.get(`${id}.localhost`, `/check?b=${p.b}&e=${p.e}`)).body;
  check("a worker accepts its own pair", (await verdict("t1", pairs.t1)) === "b=yes e=yes", "");
  check("a worker refuses another app's broker token and edge token", (await verdict("t2", pairs.t1)) === "b=no e=no", "");
  check("every app refuses every other app's pair", (await Promise.all(ids.flatMap((a) => ids.filter((b) => b !== a).map(async (b) => (await verdict(a, pairs[b])) === "b=no e=no")))).every(Boolean), "");
  await sleep(2800);  // all reaped
  check("an app's worker was reaped", / asleep /.test(await d.admin("list")), await d.admin("list"));
  const again = await pair("t1");
  check("its respawned worker holds the same pair (the frontend sends that app's tokens)", again.b === pairs.t1.b && again.e === pairs.t1.e, "");
  check("a redeploy keeps the pair", (await d.admin(`deploy t1 ${dir}/app.so`)).startsWith("ok replaced") && JSON.stringify(await pair("t1")) === JSON.stringify(pairs.t1), "");
  check("the app removed leaves", (await d.admin("remove t2")).startsWith("ok removed"), "");
  check("the same id deployed again is a new slot with a new pair", (await d.admin(`deploy t2 ${dir}/app.so`)).startsWith("ok") && await (async () => { await d.admin("host t2 t2.localhost"); const p = await pair("t2"); return hex32(p.b) && p.b !== pairs.t2.b && p.e !== pairs.t2.e && (await verdict("t2", pairs.t2)) === "b=no e=no"; })(), "");
  const extra = await d.admin(`deploy t7 ${dir}/app.so`); await d.admin("host t7 t7.localhost");
  const p7 = await pair("t7");
  check("an app deployed while running has its own pair too", extra.startsWith("ok") && hex32(p7.b) && ids.every((id) => p7.b !== pairs[id].b && p7.e !== pairs[id].e), extra);
  check("host alive", (await d.get("t1.localhost", "/")).status === 200);
} finally {
  await daemon?.stop().catch(() => {});
  cleanup(dir);
}
finish();
