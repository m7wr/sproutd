// B19 differential: WebSockets and streamed request bodies, against workerd or sproutd.
//   bun test/ws-diff.ts run PORT HOST OUT.json     run every case against test/fixtures/ws-app served
//                                                  at 127.0.0.1:PORT with Host HOST; answers to OUT.json
//   bun test/ws-diff.ts compare REF.json GOT.json  a line per case, then a JSON summary
//
// Cases marked `design` differ from workerd on purpose (docs/websockets.md); they are reported
// apart and do not count as failures. The rest must give the same answer in both.
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { uploadChunked } from "./http-chunked.ts";
import { WS, Refused, type Message } from "./wsclient.ts";
import { jsonEqual } from "./json-equal.ts";

// slowClient: workerd buffers everything for a client that does not read; sproutd drops one
//   that is 8 MiB behind. plainChat: workerd refuses I/O on another request's socket in a plain
//   Worker (500); sproutd allows it. bodyIgnored: workerd resets a connection whose body the
//   handler ignored; sproutd reads and discards it.
const DESIGN = new Set(["slowClient", "plainChat", "bodyIgnored"]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tuple = (m: Message) => m.kind === "binary" ? ["binary", Array.from(m.bytes)] : m.kind === "text" ? ["text", m.text] : ["close", [m.code, m.reason]];

const run = async (port: number, host: string): Promise<Record<string, unknown>> => {
  const cases: Record<string, unknown> = {};
  const ws = (path: string, opts: { protocols?: string[]; timeout?: number } = {}) => WS.connect(port, path, { host, ...opts });
  const httpReq = (method: string, path: string, o: { body?: Uint8Array | string; headers?: Record<string, string> } = {}) => new Promise<{ status: number; body: Buffer }>((done) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, agent: false, timeout: 120000, headers: { Host: host, ...(o.headers ?? {}) } }, (r) => {
      const chunks: Buffer[] = [];
      r.on("data", (d) => chunks.push(Buffer.from(d)));
      r.on("end", () => done({ status: r.statusCode ?? 0, body: Buffer.concat(chunks) }));
    });
    req.on("error", (e) => done({ status: 0, body: Buffer.from(String(e)) }));
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.end(o.body);
  });
  const closes = async () => { await sleep(300); return JSON.parse((await httpReq("GET", "/closes")).body.toString("utf8")); };
  const add = async (name: string, fn: () => Promise<unknown>) => {
    try { cases[name] = await fn(); }
    catch (e) { cases[name] = `THROWS ${(e as Error).name ?? "Error"}: ${String((e as Error).message ?? e)}`; }
    console.log(name, String(JSON.stringify(cases[name])).slice(0, 160));
  };
  await closes();

  await add("echoText", async () => {
    const w = await ws("/echo"); w.send("hi"); const a = await w.recv(); w.send("héllo wörld ✓"); const b = await w.recv(); await w.close(); return [tuple(a), tuple(b)];
  });
  await add("echoBinary", async () => {
    const w = await ws("/echo"); w.send(new Uint8Array([0, 1, 2, 255])); const m = await w.recv(); await w.close(); return tuple(m);
  });
  await add("blobDefault", async () => {
    const w = await ws("/blob"); w.send(new Uint8Array([1, 2, 3])); const m = await w.recv(); await w.close(); return tuple(m);
  });
  await add("echoEmpty", async () => {
    const w = await ws("/echo"); w.send(""); w.send(new Uint8Array(0)); const a = await w.recv(); const b = await w.recv(); await w.close();
    return [tuple(a), [b.kind, b.kind === "binary" ? b.bytes.length : 0]];
  });
  await add("manyInOrder", async () => {
    const w = await ws("/echo");
    for (let i = 0; i < 200; i++) w.send(String(i));
    const got: string[] = [];
    for (let i = 0; i < 200; i++) { const m = await w.recv(); got.push(m.kind === "text" ? m.text : ""); }
    await w.close();
    return JSON.stringify(got) === JSON.stringify(Array.from({ length: 200 }, (_, i) => "echo:" + i));
  });
  await add("sentBeforeResponse", async () => {
    const w = await ws("/hello"); const m = await w.recv(); await w.close(); return tuple(m);
  });
  await add("handshake", async () => {
    const w = await ws("/echo"); const h = w.headers; await w.close();
    return [w.status, String(h.upgrade ?? "").toLowerCase(), String(h.connection ?? "").toLowerCase(), "sec-websocket-accept" in h];
  });
  await add("subprotocol", async () => {
    const w = await ws("/protocol", { protocols: ["chat.v2", "other"] }); const p = w.headers["sec-websocket-protocol"] ?? null;
    w.send("x"); const m = await w.recv(); await w.close(); return [p, tuple(m)];
  });
  await add("noUpgrade", async () => { const r = await httpReq("GET", "/echo"); return [r.status, r.body.toString("utf8")]; });
  await add("chatBroadcast", async () => {
    const a = await ws("/chat?room=r1&name=a"); const a1 = await a.recv();
    const b = await ws("/chat?room=r1&name=b"); const a2 = await a.recv(); const b1 = await b.recv();
    const c = await ws("/chat?room=r1&name=c"); const a3 = await a.recv(), b2 = await b.recv(), c1 = await c.recv();
    a.send("hey"); const got = [await a.recv(), await b.recv(), await c.recv()].map(tuple);
    await c.close(1000, "bye"); const afterLeave = [(await a.recv()), (await b.recv())].map(tuple);
    await a.close(); await b.close();
    return { joins: [a1, a2, b1, a3, b2, c1].map(tuple), broadcast: got, afterLeave };
  });
  await add("chatBinary", async () => {
    const a = await ws("/chat?room=r2&name=a"); await a.recv(); a.send(new Uint8Array(10)); const m = await a.recv(); await a.close(); return tuple(m);
  });
  await add("chatRoomsApart", async () => {
    const a = await ws("/chat?room=x&name=a"); await a.recv(); const b = await ws("/chat?room=y&name=b"); await b.recv();
    a.send("only x"); const m = await a.recv(); b.send("only y"); const n = await b.recv(); await a.close(); await b.close(); return [tuple(m), tuple(n)];
  });
  await add("chatCloseLogged", async () => {
    await closes(); const a = await ws("/chat?room=r3&name=a"); await a.recv(); await a.close(4003, "gone"); return closes();
  });
  await add("plainChat", async () => {
    try {
      const a = await ws("/plain-chat"); const first = await a.recv(); const b = await ws("/plain-chat");
      const got = [first, await a.recv(), await b.recv()].map(tuple); await a.close(); await b.close(); return got;
    } catch (e) { if (e instanceof Refused) return ["refused", e.status]; throw e; }
  });
  await add("serverClose", async () => {
    await closes(); const w = await ws("/close?code=4001&reason=bye"); w.send("close"); const m = await w.recv(); await w.close(); return [tuple(m), await closes()];
  });
  await add("serverCloseNoCode", async () => {
    await closes(); const w = await ws("/close?code=1000"); w.send("close"); const m = await w.recv(); await w.close(); return [tuple(m), await closes()];
  });
  await add("clientClose", async () => { await closes(); const w = await ws("/echo"); const answer = await w.close(4002, "later"); return [answer, await closes()]; });
  await add("clientCloseNoCode", async () => { await closes(); const w = await ws("/echo"); const answer = await w.close(null); return [answer, await closes()]; });
  await add("clientDrop", async () => { await closes(); const w = await ws("/echo"); w.send("x"); await w.recv(); w.drop(); return closes(); });
  await add("large2MiB", async () => {
    const w = await ws("/size"); w.send("a".repeat(5 << 19)); const a = await w.recv(); w.send(new Uint8Array(5 << 20)); const b = await w.recv(); await w.close();
    return [tuple(a), tuple(b)];
  });
  await add("largeEcho", async () => {
    const payload = Buffer.alloc(256 * (3 << 12));
    for (let i = 0; i < payload.length; i++) payload[i] = i % 256;  // 3 MiB, crosses the 2 MiB IPC frame
    const w = await ws("/echo"); w.send(payload); const m = await w.recv(); await w.close();
    // As the Python case: the length of what came back (bytes, text or the close tuple), and whether it is the payload.
    const data = m.kind === "binary" ? m.bytes : m.kind === "text" ? m.text : [m.code, m.reason];
    return [m.kind, data.length, m.kind === "binary" && Buffer.from(m.bytes).equals(payload)];
  });
  await add("at32MiB", async () => {
    const w = await ws("/size"); w.send(new Uint8Array(32 << 20)); const m = await w.recv(); await w.close(); return tuple(m);
  });
  await add("over32MiB", async () => {
    const w = await ws("/size");
    let m: unknown;
    try {
      w.send(new Uint8Array((32 << 20) + 1)); const got = await w.recv();
      m = got.kind === "close" ? ["close", got.code] : tuple(got);  // the code; the reason text is the server's own
    } catch { m = "connection closed"; }
    try { w.closeSocket(); } catch {}
    return m;
  });
  await add("slowClient", async () => {
    // The app sends 64 MiB to a client that does not read for 5 s, then reads.
    await closes();
    const w = await ws("/flood?n=64&size=1048576", { timeout: 30 }); w.send("go"); await sleep(5000);
    let n = 0, last: unknown = null;
    try {
      for (;;) {
        const m = await w.recv();
        if (m.kind === "close" || (m.kind === "text" && m.text === "done")) { last = m.kind === "text" ? m.text : tuple(m); break; }
        n++;
      }
    } catch { last = "dropped"; }
    try { w.closeSocket(); } catch {}
    return [n, last, await closes()];
  });
  await add("bodyText", async () => {
    const r = await httpReq("POST", "/text", { body: Buffer.from("héllo wörld ✓") }); return [r.status, JSON.parse(r.body.toString("utf8"))];
  });
  await add("bodyStreamed100MiB", async () => {
    const total = 100 << 20;
    let want = 0;
    for (let at = 0; at < total; at += 65536) for (let i = 0; i < 65536; i += 4096) want = (want + (at + i) % 251) % 65521;
    const out = await uploadChunked(port, host, "/count", total, (at, chunk) => { for (let i = 0; i < chunk.length; i += 4096) chunk[i] = (at + i) % 251; });
    const parsed = JSON.parse(out.body);
    return [out.status, parsed.bytes, parsed.sum === want];
  });
  await add("bodyEcho5MiB", async () => {
    const payload = Buffer.alloc(256 * (5 << 12));
    for (let i = 0; i < payload.length; i++) payload[i] = i % 256;
    const r = await httpReq("POST", "/echo-body", { body: payload }); return [r.status, r.body.length, r.body.equals(payload)];
  });
  await add("bodyIgnored", async () => {
    let first: unknown;
    try { const r = await httpReq("POST", "/ignore", { body: Buffer.alloc(4 << 20) }); first = [r.status, r.body.toString("utf8")]; }
    catch { first = ["reset"]; }
    const r2 = await httpReq("POST", "/text", { body: Buffer.from("after") });
    return [first, r2.status, JSON.parse(r2.body.toString("utf8"))];
  });
  return cases;
};

const compare = (refFile: string, gotFile: string) => {
  const ref = JSON.parse(readFileSync(refFile, "utf8")) as Record<string, unknown>;
  const got = JSON.parse(readFileSync(gotFile, "utf8")) as Record<string, unknown>;
  const rows: { case: string; status: string; reference: unknown; sproutd: unknown }[] = [];
  for (const [k, want] of Object.entries(ref)) {
    const have = k in got ? got[k] : "(missing)";
    const status = jsonEqual(have, want) ? "pass" : DESIGN.has(k) ? "design" : "fail";
    rows.push({ case: k, status, reference: want, sproutd: have });
    if (status !== "pass") console.log(`${status.toUpperCase().padEnd(6)} ${k}\n       ref: ${JSON.stringify(want).slice(0, 300)}\n       got: ${JSON.stringify(have).slice(0, 300)}`);
  }
  const summary = { cases: rows.length, pass: rows.filter((r) => r.status === "pass").length,
    design: rows.filter((r) => r.status === "design").length, fail: rows.filter((r) => r.status === "fail").length };
  console.log(JSON.stringify(summary));
  return { summary, rows };
};

const argv = process.argv.slice(2);
if (argv[0] === "run") {
  const out = await run(Number(argv[1]), argv[2]!);
  writeFileSync(argv[3]!, JSON.stringify(out, null, 1));
} else {
  const { summary, rows } = compare(argv[1]!, argv[2]!);
  if (argv[3]) writeFileSync(argv[3], JSON.stringify({ ...summary, rows }, null, 1));
}
// As the Python script: no exit status of its own.
process.exit(0);
