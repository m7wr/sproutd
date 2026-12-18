// sproutd alpha 21 anchor (hand-written part; build/a21/anchor-generated.js is the generated part).
// Never called. It references every builtin, runtime global, node:* export and web API member the
// shared template must contain, so the common ABI stops depending on what an app happens to use
// (porffor-alpha21-gates.md section 2: the inv8 anchor). Appended to the worker prelude by
// build/a21/prepare-dynamic-template.ts; every app compiles against the same text.
globalThis.__sbBuiltinAnchor = async () => {
  JSON.stringify(JSON.parse("[1]"));
  JSON.parse("[1]", (key, value) => value);
  JSON.stringify({ a: 1 }, null, 2);
  Array.from(new Set([1])).sort((a, b) => a - b);
  const m = new Map([[1, 2]]); m.get(1); m.set(2, 3); m.has(1); m.delete(1); [...m.entries()]; new WeakMap();
  const s = new Set([1]); s.add(2); s.has(1); [...s.values()];
  const bytes = new Uint8Array([1, 2, 3, 4]), view = new DataView(bytes.buffer);
  view.setUint16(0, 1, true); view.getUint32(0);
  " a-b ".trim().toLowerCase().toUpperCase().replace(/a/g, "b").replaceAll("a", "b").split("-").reverse().join(":");
  "abc".slice(1).substring(1).indexOf("b"); "abc".startsWith("a"); "abc".endsWith("c"); "abc".includes("b"); "a".padStart(3).padEnd(4).repeat(2); "abc".charCodeAt(0); "abc".at(0); "abc".match(/b/); [..."abc".matchAll(/b/g)];
  [1, 2].map(x => x).filter(x => x).reduce((a, b) => a + b, 0); [1].concat([2]).slice(1).splice(0, 1); [1].find(x => x); [1].findIndex(x => x); [1].some(x => x); [1].every(x => x); [1].includes(1); [1].indexOf(1); [[1]].flat(); [1].flatMap(x => [x]); [1].forEach(x => x); Array.isArray([]); [1].push(2); [1].pop(); [1].shift(); [1].unshift(0); Object.entries({}); Object.keys({}); Object.values({}); Object.assign({}, {}); Object.fromEntries([]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("a"));
  Array.from(new Uint8Array(digest)).map((v) => v.toString(16).padStart(2, "0")).join("");
  crypto.randomUUID(); crypto.getRandomValues(new Uint8Array(4));
  // web platform
  const h = new Headers({ a: "b" }); h.set("x", "y"); h.get("x"); h.has("x"); h.append("a", "c"); h.delete("x"); [...h.entries()]; h.forEach(() => {});
  const u = new URL("http://a/b?c=d#e"); u.pathname; u.searchParams.get("c"); u.search; u.host; u.origin; u.href; u.toString(); u.hostname; u.protocol;
  const q = new URLSearchParams("a=b"); q.get("a"); q.set("a", "c"); q.append("a", "d"); q.has("a"); q.delete("a"); q.toString(); [...q];
  const rq = new Request("http://a/", { method: "POST", headers: h, body: "x" }); rq.method; rq.url; rq.headers; await rq.text(); await rq.json(); await rq.arrayBuffer(); rq.clone();
  const rs = new Response("x", { status: 200, headers: h }); rs.status; rs.ok; rs.headers; await rs.text(); await rs.json(); await rs.arrayBuffer(); rs.clone(); Response.json({}); Response.redirect("http://a/", 302); new Response(null, { status: 204 }); new Response(JSON.stringify({}), { headers: { "content-type": "a" } });
  new Blob(["a"]); new TextDecoder().decode(new TextEncoder().encode("a")); btoa("a"); atob("YQ==");
  structuredClone({ a: 1 });
  encodeURIComponent("a"); decodeURIComponent("a"); encodeURI("a"); decodeURI("a");
  // language runtime
  await Promise.all([1]); await Promise.allSettled([1]); await Promise.race([1]); await Promise.any([1]); Promise.resolve(1).then(x => x).catch(x => x).finally(() => {}); Promise.reject(1).catch(() => {}); new Promise(r => r(1));
  new RegExp("a", "g").exec("a"); /a/.test("a"); new Error("x"); new TypeError("x"); new RangeError("x");
  Math.floor(Math.random()); Math.max(1, 2); Math.min(1, 2); Math.round(1.5); Math.abs(-1); Number("1"); parseInt("1"); parseFloat("1"); String(1); Boolean(1); (1).toFixed(2); (1).toString(16); Number.isInteger(1); isNaN(1);
  new Date().toISOString(); Date.now(); new Date().getTime(); Date.parse("2020-01-01"); new Date(0).toUTCString();
  Symbol("x"); Symbol.iterator; Symbol.asyncIterator;
  // A program that writes a builtin member (`Symbol.asyncDispose ??= ...`, Kysely does) compiles every read of it in the shared units as a member read: the template writes the well-known symbols itself.
  Symbol.dispose ??= Symbol.for("Symbol.dispose"); Symbol.asyncDispose ??= Symbol.for("Symbol.asyncDispose");
};
// The whole Intl surface, so a program that names any of it adds nothing to the shared units.
globalThis.__sbIntlAnchor = () => {
  const date = new Date(0);
  return [
    new Intl.NumberFormat("en").format(1), new Intl.DateTimeFormat("en").format(date), new Intl.Collator("en").compare("a", "b"),
    new Intl.PluralRules("en").select(1), new Intl.RelativeTimeFormat("en").format(-1, "day"), new Intl.ListFormat("en").format(["a", "b"]),
    new Intl.DisplayNames(["en"], { type: "region" }).of("US"), [...new Intl.Segmenter("en").segment("a")], new Intl.Locale("en-US").language,
    Intl.getCanonicalLocales("en"), Intl.supportedValuesOf("calendar"), new Intl.NumberFormat("en").formatToParts(1), new Intl.DateTimeFormat("en").formatToParts(date),
    new Intl.DateTimeFormat("en").resolvedOptions(), new Intl.NumberFormat("en").resolvedOptions(),
    // Intl read as a value (a feature test: `typeof Intl === "undefined"` in postal-mime, so r2-explorer) builds the whole global object.
    typeof Intl, globalThis.Intl, "Intl" in globalThis, Intl, typeof Temporal, Temporal,
    // The locale-aware String, Number, Date and Array methods call into the same Intl code: a program that calls toLocaleLowerCase() must not add it to the shared units.
    "A".toLocaleLowerCase(), "a".toLocaleUpperCase(), "A".toLocaleLowerCase("tr"), "a".toLocaleUpperCase("tr"), "a".localeCompare("b", "en", { numeric: true, sensitivity: "base" }),
    (1).toLocaleString("en", { style: "currency", currency: "USD" }), (1n).toLocaleString("en"), [1, 2].toLocaleString("en"),
    date.toLocaleString("en", { timeZone: "UTC" }), date.toLocaleDateString("en", { weekday: "long", year: "numeric", month: "long", day: "numeric" }), date.toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit" }),
    [...new Intl.Segmenter("en", { granularity: "word" }).segment("a b")], new Intl.DisplayNames(["en"], { type: "language" }).of("fr"), new Intl.DisplayNames(["en"], { type: "currency" }).of("USD"),
  ];
};
globalThis.__sbLanguageAnchor = async () => {
  function* generator() { yield 1; }
  async function* asyncGenerator() { yield 1; }
  class Fields { #value = 1; static base = 1; get value() { return this.#value + Fields.base; } set value(v) { this.#value = v; } }
  class Sub extends Fields { constructor() { super(); } }
  const results = [...generator(), new Fields().value, new Sub()];
  for await (const v of asyncGenerator()) results.push(v);
  const { a, ...rest } = { a: 1, b: 2 };
  const [, second, , fourth] = [1, 2, 3, 4];
  const [first] = generator();
  function* delegate() { yield* generator(); }
  async function* asyncDelegate(source) { yield* source; }
  results.push(asyncDelegate, { get accessor() { return 1; }, set accessor(v) {} });
  const gen = generator(); try { gen.throw(new Error("x")); } catch {}
  const agen = asyncGenerator(); agen[Symbol.asyncIterator](); try { await agen.throw(new Error("x")); } catch {}
  const list = [1, 2, 3], key = "b", object = { b: 1 };
  delete list[0]; delete object[key]; delete object.b;
  results.push(0 in list, key in object);
  list.length = 1; object[key] = 2; object[key + "c"] ??= 3;
  results.push(Array.of(1), Uint8Array.of(1), [...delegate()], a, rest, second, fourth, first);
  return results;
};
globalThis.__sbUntypedAnchor = (value, key, count) => {
  const [, second, ...others] = value;
  const { [key]: picked, ...rest } = value;
  delete value[key]; delete value[0];
  const results = [key in value, 0 in value, second, others, picked, rest];
  value.length = count; value[key] = count; value[key] += 1;
  for (const item of value) { results.push(item); break; }
  results.push(Array.of(value), new Array(count), value(), value.call(key, count), new value(count));
  console.log(...value); console.error(...value); console.warn(...value); console.info(...value); console.debug(...value);
  results.push(typeof Proxy !== "undefined" ? new Proxy(value, { get: (target, name) => target[name] }) : value);
  return results;
};
globalThis.__sbRegExpAnchor = (text) => [
  /\p{Script=Latin}/u.test(text), /\p{Script_Extensions=Latin}/u.test(text), /\p{L}\p{N}/u.test(text),
  /\p{RGI_Emoji}/v.test(text), /a/iu.test(text),
];
globalThis.__sbRegExpNames = [
  "source", "lastIndex", "flags", "global", "ignoreCase", "multiline", "dotAll", "unicode", "sticky",
  "hasIndices", "unicodeSets", "toString", "exec", "compile", "test",
];
globalThis.__sbEncodingAnchor = (bytes, text) => {
  const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }), loose = new TextDecoder();
  // Both fields of the result: the compiler keeps only the properties some program reads, so an app that reads `written` (effect's protobuf writer does) would change the shared encoding unit.
  const into = new TextEncoder().encodeInto(text, bytes);
  return [
    strict.decode(bytes), loose.decode(bytes, { stream: true }), loose.decode(), loose.encoding, strict.fatal, strict.ignoreBOM,
    new TextEncoder().encode(text), into, into.read, into.written, btoa(text), atob(text),
    encodeURIComponent(text), decodeURIComponent(text), encodeURI(text), decodeURI(text),
  ];
};
globalThis.__sbStringAppendAnchor = (piece) => {
  let built = "";
  built += piece;
  built += piece;
  return built;
};
// v3 additions: node/web globals installed by the runtime globals prelude (sources.js `globals`), fixed order.
// NOT included on purpose: setTimeout/setInterval/setImmediate/clear* (timers -> loop; see notes).
globalThis.__sbGlobalsAnchor = () => [
  process, Buffer, global, queueMicrotask, structuredClone, TextEncoder, TextDecoder, Event, EventTarget, CustomEvent, MessageEvent,
  AbortController, AbortSignal, URL, URLSearchParams, Headers, Request, Response, FormData, Blob, File, atob, btoa, crypto,
  CryptoKey, DOMException, performance, PerformanceObserver, PerformanceEntry, PerformanceMark, Error.captureStackTrace, ReadableStream, ReadableStreamDefaultReader,
  MessageChannel,
  WritableStream, WritableStreamDefaultWriter, TransformStream, CompressionStream, setTimeout, setInterval, setImmediate, clearTimeout, clearInterval, clearImmediate,
];
// loose equality / typeof on unknown values, iterator protocol on unknown values, module namespace objects
import * as __sbNs from './anchor-ns.js';
globalThis.__sbNamespace = Object.keys(__sbNs);
// Methods called on a receiver whose type is not known (a request URL, a header value, a parsed field): the call goes through the shared dispatch, which pulls in what each method needs.
globalThis.__sbUntypedLocaleAnchor = (value, other) => [
  value.toLocaleLowerCase(), value.toLocaleUpperCase("tr"), value.localeCompare(other, "en", { numeric: true }), value.toLocaleString("en"),
  value.toLocaleDateString("en"), value.toLocaleTimeString("en"), value.normalize("NFC"),
];
globalThis.__sbUntypedAnchor2 = (value, other) => {
  const r = [value == other, value != other, typeof value, typeof other === "object", value === other];
  function* d(s) { yield* s; }
  for (const v of d(value)) r.push(v);
  r.push([...value], Array.from(value), Object.freeze(value), Object.isFrozen(value), Object.getOwnPropertyDescriptors(value));
  r.push(new Proxy(value, {}), typeof new Proxy(value, {}));
  return r;
};
// Namespace-import the node:* modules an app can reach, so runtime-unit tree shaking is pinned. Not node:crypto, node:url
// and node:zlib: they link OpenSSL, ada and zlib/brotli/zstd, which the worker does not carry (the prelude owns crypto.subtle
// over BearSSL, URL and CompressionStream); sproutd apps arrive bundled by the CLI and reference none of them.
import * as __n_buffer from 'node:buffer';
import * as __n_events from 'node:events';
import * as __n_stream from 'node:stream';
import * as __n_util from 'node:util';
import * as __n_path from 'node:path';
import * as __n_sd from 'node:string_decoder';
import * as __n_qs from 'node:querystring';
import * as __n_assert from 'node:assert';
import * as __n_perf from 'node:perf_hooks';
import * as __n_v8 from 'node:v8';
import * as __n_ah from 'node:async_hooks';
import * as __n_dc from 'node:diagnostics_channel';
globalThis.__sbNodeModules = [__n_buffer, __n_events, __n_stream, __n_util, __n_path, __n_sd, __n_qs, __n_assert, __n_perf, __n_v8, __n_ah, __n_dc];
// v5 additions (hand written): web API members and builtin subclassing.
globalThis.__sbSubclassAnchor = () => [
  class extends Set {}, class extends Map {}, class extends Array {}, class extends Error {}, class extends TypeError {}, class extends RangeError {},
  class extends Promise {}, class extends Uint8Array {}, class extends Object {}, class extends Function {}, class extends String {}, class extends Number {},
  class extends Boolean {}, class extends Date {}, class extends RegExp {}, class extends WeakMap {}, class extends WeakSet {}, class extends ArrayBuffer {},
  class extends DataView {}, class extends Float64Array {}, class extends EventTarget {}, class extends Event {}, class extends Response {}, class extends Request {},
  class extends Headers {}, class extends URL {}, class extends Blob {}, class extends ReadableStream {}, class extends TransformStream {}, class extends AbortController {},
  class extends Uint8Array { constructor(...a) { super(...a); } }, class extends Error { constructor(m, o) { super(m, o); this.name = "X"; } },
];
// The compiler resolves a global identifier through ANY function or class of that name in the program (codegen.js funcIndex), so a
// bundle that declares one named like a builtin changes how every unit reads that builtin, and the ABI check then fails on the
// common code. Effect's Node stream polyfill (every Alchemy Worker) declares `class AggregateError`: declare it here too, so the
// template and such an app compile the same way. Never called.
globalThis.__sbShadowAnchor = () => {
  class AggregateError extends Error { constructor(errors, message) { super(message); this.errors = errors; } }
  return AggregateError;
};
// The same name collision for `X.length`: when a function of the program is named X, the compiler types `X.length` as a number
// in every unit, including node:internal/encoding's `bytes.length`. An Alchemy bundle has a getter named `bytes` (`get bytes()`), which registers as one.
globalThis.__sbShadowAnchor2 = () => {
  function bytes() {}
  return bytes;
};
globalThis.__sbWebAnchor = async (rq, rs, bl, fd, rd) => {
  rq.formData(); rq.blob(); rq.bytes(); rq.body; rq.bodyUsed; rq.signal; rq.redirect; rq.mode; rq.credentials; rq.cache; rq.referrer; rq.integrity; rq.duplex; rq.keepalive;
  rs.formData(); rs.blob(); rs.bytes(); rs.body; rs.bodyUsed; rs.redirected; rs.statusText; rs.type; rs.url; Response.error();
  bl.stream(); bl.slice(0, 1); bl.size; bl.type; bl.text(); bl.arrayBuffer(); bl.bytes();
  fd.append("a", "b"); fd.get("a"); fd.getAll("a"); fd.has("a"); fd.set("a", "b"); fd.delete("a"); [...fd.entries()]; [...fd.keys()]; [...fd.values()]; fd.forEach(() => {});
  rd.getReader().read(); rd.cancel(); rd.tee(); rd.pipeTo(new WritableStream()); rd.pipeThrough(new TransformStream()); new ReadableStream({ pull() {}, cancel() {}, start() {} });
  new WritableStream({ write() {}, close() {}, abort() {} }).getWriter().write(1);
  new TransformStream({ transform() {}, flush() {} }); new CompressionStream("gzip"); new DecompressionStream("gzip");
  AbortSignal.timeout(1); AbortSignal.abort(); AbortSignal.any([]); new AbortController().abort();
  const s = crypto.subtle;
  s.importKey("raw", new Uint8Array(1), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); s.exportKey("raw", null); s.sign("HMAC", null, new Uint8Array(1)); s.verify("HMAC", null, new Uint8Array(1), new Uint8Array(1));
  s.encrypt({ name: "AES-GCM" }, null, new Uint8Array(1)); s.decrypt({ name: "AES-GCM" }, null, new Uint8Array(1)); s.deriveBits({ name: "PBKDF2" }, null, 1); s.deriveKey({ name: "PBKDF2" }, null, { name: "AES-GCM" }, false, ["encrypt"]);
  s.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]); s.wrapKey("raw", null, null, "AES-KW"); s.unwrapKey("raw", new Uint8Array(1), null, "AES-KW", "AES-GCM", false, ["encrypt"]); s.digest("SHA-1", new Uint8Array(1));
  crypto.getRandomValues(new Uint8Array(1)); crypto.randomUUID();
  new Intl.DateTimeFormat("en").format(new Date(0)); new Intl.NumberFormat("en").format(1);
  performance.now(); performance.mark("a"); performance.measure("a"); performance.timeOrigin;
  new DOMException("a", "AbortError"); new CustomEvent("a", { detail: 1 }); new MessageEvent("a", { data: 1 });
  new EventTarget().addEventListener("a", () => {}); new EventTarget().removeEventListener("a", () => {}); new EventTarget().dispatchEvent(new Event("a"));
  // Cloudflare Workers parity for what Effect-based apps (Alchemy) reach: the Event methods a handler calls, and the Node stream <-> web stream bridge.
  { const ev = new Event("a"); ev.preventDefault(); ev.stopPropagation(); ev.stopImmediatePropagation(); }
  __n_stream.Readable.fromWeb(__n_stream.Readable.toWeb(new __n_stream.Readable({ read() {} })));
  // Property names an Effect-based app reads (each adds a string to its unit's table, which the ABI compares).
  [process.stdin, process.config, __n_stream.Readable.ReadableState, __n_stream.Writable.WritableState, __n_util.promisify.custom, __n_util.inspect.custom];
  { const ee = new __n_events.EventEmitter(); ee.prependOnceListener("a", () => {}); ee.removeAllListeners("a"); ee.rawListeners("a"); ee.eventNames(); }
  { const rb = new __n_stream.Readable({ read() {} }); [rb.readable, rb.readableDidRead, rb.readableAborted, rb.readableHighWaterMark, rb.readableFlowing, rb.readableLength, rb.readableObjectMode, rb.readableEncoding, rb.readableEnded, rb.errored, rb.closed, rb.destroyed]; }
  URL.canParse("a"); URL.createObjectURL(bl); URL.revokeObjectURL("a"); new URL("http://a").searchParams.sort(); new URLSearchParams().size; new URL("http://a").toJSON();
  new Headers().getSetCookie(); Headers.prototype.keys.call(new Headers());
  Buffer.from("a").toString("base64"); Buffer.alloc(1); Buffer.concat([]); Buffer.byteLength("a"); Buffer.isBuffer(1); Buffer.poolSize;
  process.env.A; process.argv; process.version; process.versions; process.platform; process.cwd(); process.nextTick(() => {}); process.hrtime(); process.hrtime.bigint(); process.memoryUsage(); process.exit; process.on("a", () => {}); process.emitWarning("a"); process.stdout; process.stderr;
  process.chdir("/");
  const im = setImmediate(() => {}, 1); im.hasRef(); clearImmediate(im);
};
// inv8 additions: call (not read) crypto/zlib exports above; Temporal, more Intl, Buffer compare, util.inspect, CompressionStream deflate-raw.
globalThis.__sbExtraAnchor = () => {
  String(Temporal.Now.instant());
  new Intl.PluralRules("en").select(1); new Intl.Collator().compare("a", "b"); new Intl.ListFormat("en").format(["a", "b"]);
  Buffer.compare(Buffer.alloc(1), Buffer.alloc(1)); Buffer.alloc(1).equals(Buffer.alloc(1));
  __n_util.inspect({ a: 1 });
  new CompressionStream("deflate-raw"); new DecompressionStream("deflate-raw");
};
