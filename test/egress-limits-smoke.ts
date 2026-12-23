// Outbound connection rules (A3, design 039): NATIVE_HOST EGRESS_MODULE.so. Linux, cgroup v2, systemd --user, sudo for one `ip addr`.
//
// EGRESS_MODULE.so is test/fixtures/egress-module.c (build-native-host.ts writes it to proof/): a stand-in runtime that asks the frontend
// for connections exactly as the prelude does, so this checks the daemon's policy without a Porffor generation. Checked:
//   - port 25 is refused with a clear message, by name and by address, and every other port reaches the address rules;
//   - private, loopback, link-local, CGNAT and unique-local addresses stay refused;
//   - the host's own address (an address added to lo for the test) is refused on every port but 80 and 443, and `egress-allow` lifts it;
//   - an app opens at most 200 connections at once and 50 a second; another app is not slowed; the bucket refills;
//   - the counters in `stats`.
// The cap of six connections in setup is covered by test/egress-limit-test.cpp: a worker asks one question at a time, so it is not reachable here.
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { check, cleanup, finish, scratchDir, sleep, startDaemon } from "./smoke-host";

const [hostBin, module] = process.argv.slice(2);
if (!hostBin || !module) { console.error("usage: bun egress-limits-smoke.ts NATIVE_HOST EGRESS_MODULE.so"); process.exit(2); }
const OWN = "11.0.0.7";  // a public-looking address that only this host owns once it is on lo
const dir = scratchDir("egress", module);
let ownAdded = false;
let accepted = 0;
const listener = createServer((c) => { accepted++; c.destroy(); });
await new Promise<void>((r) => listener.listen(0, "0.0.0.0", r));
const listenPort = (listener.address() as { port: number }).port;
const daemons: { stop: () => Promise<void> }[] = [];
const began = Date.now();
try {
  ownAdded = Bun.spawnSync(["sudo", "-n", "ip", "addr", "add", `${OWN}/32`, "dev", "lo"]).exitCode === 0;
  if (!ownAdded) console.log("SKIP own-address cases: no sudo for `ip addr add`");
  const common = ["app e app.so", "host e e.localhost", "app f app.so", "host f f.localhost"];
  const a = await startDaemon(hostBin, dir, "strict", common); daemons.push(a);
  const ask = async (app: string, host: string, port: number) => (await a.get(`${app}.localhost`, `/ask?host=${host}&port=${port}`)).body;

  let text = await ask("e", "93.184.216.34", 25);
  check("port 25 by address is refused, and says SMTP and what to do", /port 25/.test(text) && /SMTP/.test(text) && /HTTP email API/.test(text), text);
  text = await ask("e", "localhost", 25);
  check("port 25 by name is refused before any lookup, as a port", /port 25/.test(text) && !/private or reserved/.test(text), text);
  for (const ip of ["127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "100.64.0.1", "169.254.169.254", "[::1]", "[fd00::1]", "[fe80::1]", "0.0.0.0", "224.0.0.1"]) {
    text = await ask("e", ip, 8080);
    check(`${ip} stays refused as private or reserved`, /private or reserved/.test(text), text);
  }
  check("loopback never connected (the listener saw nothing)", (text = await ask("e", "127.0.0.1", listenPort), accepted === 0 && /private or reserved/.test(text)), `${accepted} ${text}`);
  for (const port of [22, 465, 587, 2525, 5432, 6379, 27017, 65535]) {
    text = await ask("e", "10.0.0.1", port);
    check(`port ${port} is not refused as a port (the address rule answers)`, /private or reserved/.test(text) && !/SMTP/.test(text), text);
  }
  if (ownAdded) {
    text = await ask("e", OWN, listenPort);
    check("the host's own address is refused on an ordinary port", /address of this platform/.test(text) && /only ports 80 and 443/.test(text) && accepted === 0, `${accepted} ${text}`);
    for (const port of [22, 5432, 8080, 8443]) check(`own address refused on ${port}`, /address of this platform/.test(await ask("e", OWN, port)));
    for (const port of [80, 443]) {
      text = await ask("e", OWN, port);
      check(`own address is not refused on ${port} (it connects where something listens, else it fails to connect)`, (text === "ok" || /could not connect/.test(text)) && !/platform/.test(text), text);
    }
    check("own address on port 25 is refused as a port", /port 25/.test(await ask("e", OWN, 25)));
  }
  // The rate: every question costs a token, a refused one too, so a flood of cheap refusals is counted and stopped.
  const burst = await a.get("e.localhost", "/burst?host=10.0.0.1&port=80&n=320");
  const n = Object.fromEntries(burst.body.split(" ").map((p) => p.split("=")).map(([k, v]) => [k, Number(v)]));
  check("320 questions at once: about 200 pass the bucket, the rest are rate limited", n.ok === 0 && n.busy === 0 && n.rate >= 90 && n.rate <= 150 && n.other + n.rate === 320, burst.body);
  let message = "";
  for (let i = 0; i < 40 && !/too fast/.test(message); i++) message = await ask("e", "10.0.0.1", 80);
  check("a rate limited question gets a message that says what to do", /too fast/.test(message) && /at most 50 a second, bursts of 200/.test(message) && /Retry shortly/.test(message), message);
  const other = await a.get("f.localhost", "/burst?host=10.0.0.1&port=80&n=150");
  check("another app is not slowed by it", /rate=0 /.test(other.body), other.body);
  await sleep(5000);
  text = await ask("e", "10.0.0.1", 80);
  check("the bucket refills", /private or reserved/.test(text), text);
  const stats = JSON.parse((await a.admin("stats e")).replace(/^ok /, "")).apps[0];
  check("stats carry the egress counters: refused and rate limited, no bytes", stats.egress && stats.egress.rate >= 90 && stats.egress.refused >= 150 && Number.isInteger(stats.egress.conn) && !("bytes" in stats.egress), JSON.stringify(stats.egress));
  check("host alive", (await a.get("e.localhost", "/")).status === 200);
  // The host's log line for a refused connection: one a minute for each app and rule, however many refusals, naming the rule and what to change.
  await sleep(300);
  const lines = readFileSync(join(dir, "strict.stderr.log"), "utf8").split("\n").filter((l) => l.startsWith("egress: app e: outbound connection to "));
  const lineFor = (rule: string) => lines.filter((l) => l.includes(` refused by the ${rule} rule: `));
  const minutes = 1 + Math.floor((Date.now() - began) / 60000);
  const rules = ["private-address", "port-25", "rate", ...(ownAdded ? ["own-address"] : [])];
  check("the host logs at most one line a minute for each app and rule, however many refusals", rules.every((r) => lineFor(r).length >= 1 && lineFor(r).length <= minutes), rules.map((r) => `${r}=${lineFor(r).length}`).join(" "));
  check("the private-address line names the config line, not SB_EGRESS_ALLOW", lineFor("private-address")[0]?.includes("'egress-allow ") === true && !lines.some((l) => l.includes("SB_EGRESS_ALLOW")), lineFor("private-address")[0] ?? "");
  check("the port-25 and rate lines say what to change, and the destination is in the line", lineFor("port-25")[0]?.includes(":25 refused") === true && lineFor("port-25")[0]?.includes("'egress-allow ADDRESS'") === true && lineFor("rate")[0]?.includes("no config word") === true, [lineFor("port-25")[0], lineFor("rate")[0]]);
  if (ownAdded) check("the own-address line names egress-allow and egress-deny", lineFor("own-address")[0]?.includes("'egress-allow ADDRESS'") === true && lineFor("own-address")[0]?.includes("'egress-deny'") === true, lineFor("own-address")[0] ?? "");
  await a.stop();

  if (ownAdded) {
    const b = await startDaemon(hostBin, dir, "allow", [...common, `egress-allow ${OWN}`]); daemons.push(b);
    const bask = async (host: string, port: number) => (await b.get("e.localhost", `/ask?host=${host}&port=${port}`)).body;
    text = await bask(OWN, listenPort);
    await sleep(200);
    check("an address on egress-allow bypasses the own-address rule: it connects", text === "ok" && accepted === 1, `${accepted} ${text}`);
    check("and the port rule", !/SMTP/.test(await bask(OWN, 25)), "");
    check("but another address still gets the port rule under an allow list", /port 25/.test(await bask("93.184.216.34", 25)), "");
    const stats = JSON.parse((await b.admin("stats e")).replace(/^ok /, "")).apps[0];
    check("the connection is counted", stats.egress && stats.egress.conn === 1, JSON.stringify(stats.egress));
    await b.stop();
  }
  // The operator's extra list (config `egress-deny`): addresses and ranges that count as this platform's own (a NAT's public address, other hosts of
  // a fleet): refused on every port but 80 and 443. None of them is asked on 80 or 443 here (that would reach a real host).
  {
    const c = await startDaemon(hostBin, dir, "deny", [...common, "egress-deny 93.184.216.34,8.8.4.0/24"]); daemons.push(c);
    const cask = async (host: string, port: number) => (await c.get("e.localhost", `/ask?host=${host}&port=${port}`)).body;
    for (const [ip, port] of [["93.184.216.34", 8080], ["93.184.216.34", 22], ["8.8.4.4", 5432], ["8.8.4.200", 8443]] as const) {
      text = await cask(ip, port);
      check(`egress-deny: ${ip}:${port} is refused as an address of this platform`, /address of this platform/.test(text) && /only ports 80 and 443/.test(text), text);
    }
    check("egress-deny: port 25 is still refused as a port", /port 25/.test(await cask("8.8.4.4", 25)), "");
    const stats = JSON.parse((await c.admin("stats e")).replace(/^ok /, "")).apps[0];
    check("egress-deny: the refusals are counted", stats.egress && stats.egress.refused >= 5 && stats.egress.conn === 0, JSON.stringify(stats.egress));
    await c.stop();
  }
} finally {
  for (const d of daemons) await d.stop().catch(() => {});
  if (ownAdded) Bun.spawnSync(["sudo", "-n", "ip", "addr", "del", `${OWN}/32`, "dev", "lo"]);
  listener.close(); cleanup(dir);
}
finish();
