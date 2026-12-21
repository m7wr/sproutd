#!/usr/bin/env bun
/**
 * Where a forked alpha 21 worker's private memory goes: N apps (one module under N names) on one host,
 * then /proc/PID/smaps per mapping for the first and last worker and the fork server at four points
 * (after the fork, after one request, after the quiet collection, after 20 more requests and a quiet
 * collection). Private_Dirty by mapping tells anon heap from relocated data from stack.
 *   bun test/a21-smaps-probe.ts RUNTIME_DIR APP.so [COUNT] [PORT] [--mapping-top N]
 * Prints a table per point, the deltas between points, and a JSON summary on the last line.
 */
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { request } from "node:http";
import { fileURLToPath } from "node:url";

const raw = process.argv.slice(2);
const SKIP = new Set(["--mapping-top", "--heap-pages", "--heap-meta"]);
const args = raw.filter((a, i) => !a.startsWith("--") && !(i > 0 && SKIP.has(raw[i - 1])));
const flagValue = (flag: string): string | undefined => {
  const i = raw.indexOf(flag);
  return i >= 0 ? raw[i + 1] : undefined;
};
const top = Number(flagValue("--mapping-top") ?? 14);
const heap_pages = flagValue("--heap-pages");
const heap_meta = flagValue("--heap-meta");
const dynamic = raw.includes("--dynamic");

const runtime = resolve(args[0]) + (dynamic ? "/native" : "");
const module = dynamic ? null : resolve(args[1]);
const count = args.length > (dynamic ? 1 : 2) ? Number(args[dynamic ? 1 : 2]) : 20;
let port = args.length > (dynamic ? 2 : 3) ? Number(args[dynamic ? 2 : 3]) : 18453;
const scratch = join(process.env.TMPDIR ?? "/tmp", `sb-a21s-${process.pid}`);
mkdirSync(join(scratch, "state"), { recursive: true });
for (const name of ["module-a.so", "libsprout-native.so"]) symlinkSync(join(runtime, name), join(scratch, name));
let command: string[];
if (dynamic) {
  for (let i = 0; i < count; i++) {
    symlinkSync(join(runtime, `app-${i}.so`), join(scratch, `slot-${i}.so`));
    writeFileSync(join(scratch, `secrets-${i}.env`), ""); // the fork server refuses a named secrets file that is not a regular file, and the dynamic layout names secrets-N.env for every slot
  }
  command = [join(runtime, "native-host"), String(count), "0", scratch, "--dynamic-template"];
} else {
  const lines = [`runtime ${scratch}`, "state apps", `port ${port}`];
  for (let i = 0; i < count; i++) lines.push(`app a${i} ${module}`, `host a${i} a${i}.localhost`);
  writeFileSync(join(scratch, "sproutd.conf"), lines.join("\n") + "\n");
  command = [join(runtime, "native-host"), "serve", join(scratch, "sproutd.conf")];
}
const proc = Bun.spawn(command, {
  cwd: join(scratch, "state"),
  stdout: "pipe",
  stderr: Bun.file(join(scratch, "stderr.log")),
  stdin: "ignore",
});

const KEYS = ["Rss", "Pss", "Shared_Clean", "Shared_Dirty", "Private_Clean", "Private_Dirty", "Anonymous", "Size"] as const;
type Key = (typeof KEYS)[number];
type Mapping = { range: string; perms: string; name: string } & Partial<Record<Key, number>>;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const readAll = (fd: number, n: number, position: number): Buffer => {
  const buf = Buffer.alloc(n);
  let got = 0;
  while (got < n) {
    const r = readSync(fd, buf, got, n - got, position + got);
    if (r <= 0) break;
    got += r;
  }
  return got === n ? buf : buf.subarray(0, got);
};

function get(app: string, path: string): Promise<{ status: number; body: Buffer }> {
  return new Promise((done, fail) => {
    const pathFinal = dynamic ? `/${app.slice(1)}${path}` : path;
    const headers: Record<string, string> = dynamic ? {} : { Host: `${app}.localhost` };
    const req = request({ host: "127.0.0.1", port, path: pathFinal, method: "GET", headers, timeout: 20000, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      res.on("error", fail);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", fail);
    req.end();
  });
}

function smaps(pid: number): Mapping[] {
  const rows: Mapping[] = [];
  let cur: Mapping | null = null;
  for (const line of readFileSync(`/proc/${pid}/smaps`, "utf8").split("\n")) {
    const first = line.split(/\s+/)[0];
    if (first && first.includes("-") && !line.startsWith("VmFlags") && !line.startsWith("THPeligible") && !first.includes(":")) {
      const parts = line.trim().split(/\s+/, 6);
      cur = { range: parts[0], perms: parts[1], name: parts.length > 5 ? parts[5].trim() : "[anon]" };
      rows.push(cur);
    } else if (cur !== null) {
      const i = line.indexOf(":");
      const k = i >= 0 ? line.slice(0, i) : line;
      if ((KEYS as readonly string[]).includes(k)) {
        const v = line.slice(i + 1).trim().split(/\s+/)[0];
        cur[k as Key] = parseInt(v, 10);
      }
    }
  }
  return rows;
}

function classify(row: Mapping): string {
  const n = row.name;
  if (n === "[heap]") return "brk heap";
  if (n.startsWith("[stack")) return "stack";
  if (n.startsWith("[anon")) return "anon mmap";
  if (n.startsWith("[")) return n;
  const base = n.split("/").pop() ?? n;
  return base + (row.perms.includes("x") ? " text" : row.perms.includes("w") ? " data" : " ro");
}

function tree(root: number): [number, number, number][] {
  const kids = new Map<number, number[]>(), pp = new Map<number, number>();
  for (const pidStr of readdirSync("/proc")) {
    if (!/^\d+$/.test(pidStr)) continue;
    let st: string;
    try { st = readFileSync(`/proc/${pidStr}/stat`, "utf8"); } catch { continue; }
    const pid = Number(pidStr);
    const ppid = Number(st.slice(st.lastIndexOf(")") + 2).split(/\s+/)[1]);
    const k = kids.get(ppid);
    if (k) k.push(pid);
    else kids.set(ppid, [pid]);
    pp.set(pid, ppid);
  }
  const out: [number, number, number][] = [];
  const todo = [root];
  while (todo.length) {
    const p = todo.pop()!;
    const ch = kids.get(p) ?? [];
    out.push([p, pp.get(p) ?? 0, ch.length]);
    todo.push(...ch);
  }
  return out;
}

function pagemap(pid: number, lo: number, hi: number): string {
  const n = Math.floor((hi - lo) / 4096);
  const fd = openSync(`/proc/${pid}/pagemap`, "r");
  try {
    const data = readAll(fd, n * 8, Math.floor(lo / 4096) * 8);
    let out = "";
    for (let i = 0; i + 8 <= data.length; i += 8) {
      const v = data.readBigUInt64LE(i);
      const present = (v >> 63n) & 1n;
      out += present && ((v >> 56n) & 1n) ? "p" : present ? "s" : ".";
    }
    return out;
  } finally {
    closeSync(fd);
  }
}

function big_anon(rows: Mapping[]): [Mapping | undefined, Mapping | undefined] {
  const anon = rows.filter((r) => r.name === "[anon]");
  const arena = anon.find((r) => r.range.startsWith("400000000-"));
  let side: Mapping | undefined = undefined;
  for (const r of anon) {
    if (r === arena) continue;
    if (!side || (r.Size ?? 0) > (side.Size ?? 0)) side = r;
  }
  return [arena, side];
}

type PageInfo = Record<string, number | string>;
function pages(label: string, pid: number, rows: Mapping[], template_pid: number | null): Record<string, PageInfo> {
  const out: Record<string, PageInfo> = {};
  const [arena, side] = big_anon(rows);
  for (const [name, r] of [["arena", arena], ["side", side]] as [string, Mapping | undefined][]) {
    if (!r) continue;
    const [lo, hi] = r.range.split("-").map((x) => parseInt(x, 16));
    const m = pagemap(pid, lo, hi);
    let top = m.length;
    if (template_pid) {
      try {
        const tm = pagemap(template_pid, lo, hi);
        let last = -1;
        for (let i = 0; i < tm.length; i++) if (tm[i] !== ".") last = i;
        top = last + 1;
      } catch { /* keep top */ }
    }
    const below = m.slice(0, top), above = m.slice(top);
    const count = (s: string, c: string): number => [...s].filter((x) => x === c).length;
    let buckets = "";
    for (let i = 0; i < below.length; i += 16) buckets += String(Math.min(count(below.slice(i, i + 16), "p"), 9));
    const res: PageInfo = {
      templateTopKiB: top * 4, privateBelowTopKiB: count(below, "p") * 4, sharedBelowTopKiB: count(below, "s") * 4,
      privateAboveTopKiB: count(above, "p") * 4, residentAboveTopKiB: (count(above, "p") + count(above, "s")) * 4,
      privateBelowTopBy64KiB: buckets,
    };
    out[name] = res;
    console.log(`   ${label} ${name}: template top ${res.templateTopKiB} KiB; private below top ${res.privateBelowTopKiB} KiB (shared ${res.sharedBelowTopKiB}), private above top ${res.privateAboveTopKiB} KiB of ${res.residentAboveTopKiB} resident`);
    console.log(`     private pages per 64 KiB bucket below the top (0-9): ${res.privateBelowTopBy64KiB}`);
  }
  return out;
}

type ClassTotals = Record<Key, number> & { n: number };
function by_class(rows: Mapping[]): Record<string, ClassTotals> {
  const out: Record<string, ClassTotals> = {};
  for (const r of rows) {
    const c = classify(r);
    const t = out[c] ?? (out[c] = Object.fromEntries([...KEYS.map((k) => [k, 0]), ["n", 0]]) as unknown as ClassTotals);
    t.n += 1;
    for (const k of KEYS) t[k] += r[k] ?? 0;
  }
  return out;
}
type Totals = Record<Key, number>;
const keyTotals = (rows: Mapping[]): Totals => {
  const tot = Object.fromEntries(KEYS.map((k) => [k, 0])) as unknown as Totals;
  for (const k of KEYS) for (const r of rows) tot[k] += r[k] ?? 0;
  return tot;
};
const padL = (s: string | number, n: number): string => String(s).padStart(n);

function show(label: string, pid: number, rows: Mapping[], prev: Mapping[] | null): [Totals, Record<string, number>] {
  const tot = keyTotals(rows);
  console.log(`== ${label} pid ${pid}: Rss ${tot.Rss} Anonymous ${tot.Anonymous} Private_Dirty ${tot.Private_Dirty} Private_Clean ${tot.Private_Clean} Shared_Dirty ${tot.Shared_Dirty} Shared_Clean ${tot.Shared_Clean} KiB`);
  const classes = by_class(rows);
  for (const [name, c] of Object.entries(classes).sort((a, b) => b[1].Private_Dirty - a[1].Private_Dirty)) {
    if (c.Private_Dirty || c.Anonymous || c.Rss > 256) {
      console.log(`   ${name.padEnd(34)} maps ${padL(c.n, 3)} size ${padL(c.Size, 8)} rss ${padL(c.Rss, 7)} anon ${padL(c.Anonymous, 7)} privdirty ${padL(c.Private_Dirty, 7)} shdirty ${padL(c.Shared_Dirty, 7)} privclean ${padL(c.Private_Clean, 6)} shclean ${padL(c.Shared_Clean, 7)}`);
    }
  }
  console.log("   top mappings by Private_Dirty:");
  for (const r of [...rows].sort((a, b) => (b.Private_Dirty ?? 0) - (a.Private_Dirty ?? 0)).slice(0, top)) {
    if (r.Private_Dirty) console.log(`     ${r.range.padEnd(28)} ${r.perms} size ${padL(r.Size ?? 0, 8)} privdirty ${padL(r.Private_Dirty ?? 0, 7)} shdirty ${padL(r.Shared_Dirty ?? 0, 7)} anon ${padL(r.Anonymous ?? 0, 7)}  ${r.name}`);
  }
  if (prev !== null) {
    const pc = by_class(prev);
    const deltas: [string, number][] = [];
    for (const [n, c] of Object.entries(classes)) {
      const d = c.Private_Dirty - (pc[n]?.Private_Dirty ?? 0);
      if (d) deltas.push([n, d]);
    }
    console.log(`   delta Private_Dirty vs previous point: {${deltas.map(([n, d]) => `'${n}': ${d}`).join(", ")}}`);
  }
  return [tot, Object.fromEntries(Object.entries(classes).map(([n, c]) => [n, c.Private_Dirty]))];
}

const readLine = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const buf = Buffer.from(value);
    const nl = buf.indexOf(10);
    if (nl >= 0) {
      chunks.push(buf.subarray(0, nl));
      reader.releaseLock();
      return Buffer.concat(chunks).toString("utf8");
    }
    chunks.push(buf);
  }
  reader.releaseLock();
  return Buffer.concat(chunks).toString("utf8");
};

const heapScript = join(dirname(fileURLToPath(import.meta.url)), "a21-heap-pages.ts");
const result: Record<string, unknown> = { count, points: {} as Record<string, unknown> };
try {
  const line = await readLine(proc.stdout as ReadableStream<Uint8Array>);
  result.host = line.trim();
  if (dynamic) port = (JSON.parse(line) as { port: number }).port;
  const PATH = dynamic ? "/proof?x=11" : "/runtime-math";
  await sleep(1000);
  const nodes = tree(proc.pid);
  const workers = nodes.filter((n) => n[2] === 0 && n[0] !== proc.pid).map((n) => n[0]).sort((a, b) => a - b);
  const server = nodes.filter((n) => n[2] > 0 && n[0] !== proc.pid).map((n) => n[0]);
  const first = workers[0], last = workers[workers.length - 1];
  console.log(`host ${proc.pid} fork-server [${server.join(", ")}] workers ${workers.length} (first ${first}, last ${last})`);
  const snaps: Record<string, { first: Mapping[]; last: Mapping[]; server: Mapping[] }> = {};
  const points = result.points as Record<string, unknown>;
  const point = async (name: string): Promise<void> => {
    snaps[name] = { first: smaps(first), last: smaps(last), server: server.length ? smaps(server[0]) : [] };
    const names = Object.keys(snaps);
    const prevname = names.length > 1 ? names[names.length - 2] : null;
    const res: Record<string, unknown> = {};
    for (const who of ["first", "last", "server"] as const) {
      const pid = who === "first" ? first : who === "last" ? last : server.length ? server[0] : 0;
      if (!pid) continue;
      const [tot, classes] = show(
        who !== "server" ? `${name} ${who} worker` : `${name} fork-server`,
        pid, snaps[name][who], prevname ? snaps[prevname][who] : null,
      );
      const whoRes: Record<string, unknown> = { totals: tot, privateDirtyByClass: classes };
      res[who] = whoRes;
      if (who !== "server" && server.length) whoRes.pages = pages(`${name} ${who}`, pid, snaps[name][who], server[0]);
    }
    if (heap_pages && server.length) {
      const argv = [process.execPath, heapScript, heap_pages, String(first), String(server[0])];
      if (heap_meta) argv.push(heap_meta);
      const hp = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
      const text = hp.stdout.toString() + hp.stderr.toString();
      console.log("   -- heap pages (first worker against the template) --");
      console.log(text.trimEnd().split("\n").map((l) => "   " + l).join("\n"));
    }
    const allw = workers.map((w) => smaps(w).reduce((s, r) => s + (r.Private_Dirty ?? 0), 0));
    const sorted = [...allw].sort((a, b) => a - b);
    const summary = { min: sorted[0], median: sorted[Math.floor(sorted.length / 2)], max: sorted[sorted.length - 1] };
    res.allWorkersPrivateDirtyKiB = summary;
    console.log(`   all workers Private_Dirty KiB: {'min': ${summary.min}, 'median': ${summary.median}, 'max': ${summary.max}}`);
    points[name] = res;
  };
  const assert200 = (i: number, s: number, b: Buffer): void => {
    if (s !== 200) throw new Error(`assert ${i} ${s} ${JSON.stringify(b.subarray(0, 80).toString("utf8"))}`);
  };
  await point("T0 after fork, no request");
  for (let i = 0; i < count; i++) {
    const { status, body } = await get(`a${i}`, PATH);
    assert200(i, status, body);
  }
  await point("T1 after one request");
  await sleep(5000);
  await point("T2 after the quiet collection");
  for (let i = 0; i < count; i++) {
    for (let j = 0; j < 20; j++) await get(`a${i}`, PATH);
  }
  await sleep(5000);
  await point("T3 after 20 more requests and a quiet collection");
} finally {
  proc.kill("SIGTERM");
  const exited = await Promise.race([proc.exited.then(() => true), sleep(5000).then(() => false)]);
  if (!exited) proc.kill("SIGKILL");
}
console.log(JSON.stringify(result));
