# Compatibility with Cloudflare Workers

The public table of which Cloudflare Workers features run on sproutd in open mode.

sproutd compiles Workers-style JavaScript ahead of time with a patched Porffor and runs each app
as its own native process. That model changes which parts of the Workers API are supported, and
how. This file is a scorecard. The numbers below come from a differential
measurement, and every "not supported" row names the reason an app is refused or behaves
differently. Anything not checked against the source or a measurement is marked "unverified".

"Open mode" is the daemon as it ships in this repo: one process per app, rlimits only, no per-app
uid, cgroup, Landlock or seccomp. `sproutd serve` is not a sandbox: apps run as your user, so serve only
code you trust. Compatibility does not depend on the sandbox.

[PARITY.md](PARITY.md) is the companion scorecard: the same gaps, tracked against the project's
own work items.

---

## The scores

Measured 2026-12-17 by running each app against both runtimes with the same request plan, then
comparing only the non-volatile response fields.

| Corpus | Result |
| --- | --- |
| Cloudflare's own Workers examples ("the 41 set") | **35 of 41 identical** (85%). Strictly 34 of 41 (83%) if the one random-output example is not counted. 5 differ, 1 could not be compared. |
| Same, with workerd's own local-mode quirks taken out of the denominator | 35 of 39 (90%) |
| All 48 docs examples (the 41 plus the 7 the 41 set excludes) | 39 of 48 (81%). 5 differ, 4 could not be compared. |
| A second corpus of 26 real templates and Hono apps | **8 of 26 identical** (31%). 14 refused at build or compile, 4 not comparable, 0 differed. |
| Same, with the not-comparable apps removed | 8 of 22 (36%) |

How it was measured:

- **Engines:** sproutd `573b3dc` (origin/main, 2026-12-17) with generation `95408437`, built clean
  (`matchesExpected: true`; open native-host `112f6387`); the CLI 0.77.1 (runtime 0.52.2,
  toolchain 0.33.0, dev 0.1.7); workerd `1.20261201.1` (`2026-12-01`) as the reference;
  wrangler 4.170.0 to bundle the workerd side.
- **Corpus:** the 48 docs handlers fetched from cloudflare-docs at the pinned commit
  `d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd`; the second corpus at cloudflare/templates
  `9674298`, honojs/starter `c59d199` and honojs/examples `3b0b628`. The `websockets` docs
  example (not in the 41 set) pins `hono` to `4.13.27`, the 4.x line; `hono` 5.0.3, the current
  latest, no longer exports `hono/cloudflare-workers`, which the example and workerd's bundler
  both need.
- **Differential run:** each app's own workerd build and its own sproutd build run the
  same request plan (six requests per docs handler, three to eleven per second-corpus app), with
  Host `example.com` so a pass-through Worker reaches the same real origin on both. The plan runs
  twice against workerd, and a field that differs between those runs (a date, a random id) is not
  compared. Compared: status, `content-type`, `location`, `cache-control`, `set-cookie`, and a
  body hash.
- **Verdicts:** PASS (every compared field equal on every request), FAIL (compiled and ran, at
  least one request differs), REFUSED (the build or compile said no, in its own words),
  NOT-MEASURED (no usable comparison, with the reason).
- **The workerd side ran the project's own compatibility date and flags** (the docs handlers at
  2026-11-20 with `nodejs_compat`). sproutd built a Wrangler app at its declared date or the
  2026-11-22 floor, whichever is later (see "Compatibility dates"), so a project with an older date
  ran newer behaviour on sproutd than on workerd. The two sides ran with different settings; the code is the same.

Limits of these numbers:

- 13 of the 35 passes on the 41 set only exercise one origin page: every response body is that
  origin's HTML. They check that headers, cookies and redirects behave and that nothing crashes;
  they do not test a transform on rich input. The 41 set checks that apps build and route; it is
  a shallow check.
- Single trial, one host, one workerd version. The random A/B example shows the harness catches
  nondeterminism only when two reference runs differ, so a random output can slip in either
  direction.
- Response headers other than the six compared are recorded but not failed; none differed in any
  passing app of the 41 set.
- The 41 set is the easy set: Hono starters and small examples pass. Full templates mostly do not
  even build. The project's own 95% target for a second corpus is not close; 8 of 26 is the
  measured number today.
- The run used `sproutboat build --emit-only` and sproutd's own compile, not a deploy through a
  hosted service. Differences between that path and a hosted builder are unmeasured (unverified).
- Static-asset apps: spa-shell exercises the compiled app's asset binding with the example's own
  config and was compared (it fails on default `cache-control`); hono-serve-static and
  d1-starter-sessions-api need the daemon's asset-serving path, which this harness does not run
  (see "What was not measured").

---

## What runs in open mode

| Area | Status | What to know |
| --- | --- | --- |
| `fetch`, `Request`/`Response`/`Headers`, `URL`, encoding, `FormData` | Yes | The W2 Web API conformance run, recorded in [PARITY.md](PARITY.md), scored 206 of 208 cases against workerd. The 2 are workerd-side (no local cache service, Node-style timer handles). |
| Streams | Partial | Response bodies stream, chunk by chunk, so SSE and long responses work. Request bodies stream too, from compatibility date 2026-10-27, up to 100 MiB: a larger `Content-Length` gets a 413 before the handler runs. Tested on v2026.12.10 with 512 KiB, 2 MiB, 20 MiB and 100 MiB bodies, read with `arrayBuffer()` and with `request.body.getReader()`. `HTMLRewriter` and service-binding responses are still read whole ([#3](https://github.com/sproutboat/sproutd/issues/3)). |
| KV, D1, R2 | Yes | Per app, data private to each app under its state directory. Scored against miniflare: D1 111 of 116 on the widened suite and 57 of 64 before it, KV 49 of 50, R2 48 of 48 at the default 32 MiB limit (multipart included: a 5 MiB part completes every run, 6 MiB 4 of 5 at the cap, 6.5 MiB and up are OOM-killed on generation 8764ffd9, 2026-12-07). No shared (account-wide) resources. |
| Durable Objects (SQLite storage) | Yes | 255 of 261 on the extended standalone suite (104 of 105 on the earlier one), RPC 18 of 18. `new_sqlite_classes` migrations, `storage.sql`, alarms, hibernating WebSockets. |
| Queues | Yes | Producer and consumer, including retries, delays and dead-letter queues: 105 of 112 on the wider suite (41 of 46 before it). The remaining cases follow Cloudflare's docs where miniflare differs, or are listed in [`docs/bindings.md`](docs/bindings.md). |
| WebSockets | Yes | `WebSocketPair`, `accept`, `send`, `close` and the 101 response from compatibility date 2026-10-30. From 2026-11-01 also outbound `new WebSocket(url)`, `fetch` upgrades, and hibernation (the app is reaped while a Durable Object's sockets stay open). Inbound messages are capped at 32 MiB, as on Cloudflare. |
| Inbound UDP / `connect()` handler (Spectrum Worker origin) | No | The build accepts a default export with `fetch`, `scheduled`, `queue` or a `WorkerEntrypoint`; `connect()` is not implemented on any transport. Cloudflare's Worker-origin Spectrum UDP (public beta 2026-12-16) needs a `connect()` handler and `udp_ingress` (or compatibility date 2026-12-16+), and a Spectrum UDP application with a Worker origin: one UDP and one TCP Worker-origin application per Pro/Business zone on a single port (Enterprise requires Spectrum Enterprise); packets from one client IP and source port form one flow, one `socket.readable` chunk is one datagram (payloads under 1,200 bytes; fragmented UDP is dropped), there is no outbound UDP or edge TLS, and a UDP `Socket` cannot cross RPC. Not supported here. |
| Service bindings, RPC | Yes, same machine | `env.PEER.fetch()` and RPC on a `WorkerEntrypoint` (from compatibility date 2026-11-18) between apps served by the same daemon. Not between hosts. The `services` field is partly served: `sproutd serve` refuses an app that declares it unless it runs with `--experimental`, and `sproutd service install` runs without that flag. RPC arguments cannot be functions or stubs, and service-binding bodies are buffered. Named entrypoints are not supported: only the default export is reachable. `sproutd serve` refuses a binding that names an `entrypoint` (or sets `props`) when it reads the wrangler file (`named entrypoints are not supported yet`); the compile kit does not check it, so `sproutd build` accepts one. |
| Cron, queue consumers, alarms, `waitUntil` | Yes | The daemon runs `triggers.crons` at their UTC minutes (no overlap, no replay of missed minutes) and delivers queue messages and alarms when due, starting a reaped app for each. Apps with only `scheduled()` or `queue()` build. `ctx.waitUntil` keeps the app alive for the work, past an idle reap or a redeploy (the drain cap is 30 s). |
| Static assets | Partial | Served by default for the working parts: a plain `sproutd serve` (and `sproutd service install`) serves the files in `assets.directory` and nested files, a Worker with `env.ASSETS`, `binding`, `html_handling`, `not_found_handling` and `run_worker_first`. Still experimental, refused without `--experimental` with a message naming the file or field and the flag, and not applied when the flag is given: `_headers`, `_redirects` and `.assetsignore` (#62), `assets.base_path` and other `assets.*` fields; assets the worker reads (`assets.binding` or `run_worker_first`) that do not fit in the 526,128-byte static-data budget (#23) are refused at build. Files in `assets.directory` that the worker does not read are served from the directory and are not limited by it ([table](docs/operations.md)). Assets are served by the daemon itself from the directory beside the wrangler file, before the worker, and they never wake the app. `directory`, `html_handling` (`auto-trailing-slash`, `force-trailing-slash`, `drop-trailing-slash` and `none`), `not_found_handling` and `run_worker_first` are honoured; any other `html_handling` value makes `sproutd serve` skip the app with a message. `env.ASSETS` reads the copy the build baked into the module. |
| Cache API | Partial | `caches.default` and `caches.open(name)` with `match`, `put`, `delete`. The cache key is the URL with a fixed `GET` prefix, so `cache.match()` of a POST returns the cached GET response where workerd misses, and `cache.put()` refuses anything but GET. `Vary` is ignored, only text bodies are stored, and there is no wrangler field for it. |
| HTMLRewriter | Partial | Implemented in JavaScript (lol-html is not used). It reads the whole body (buffered) and pseudo-classes such as `:nth-child` throw a `TypeError` when passed to `on()`, as any unsupported selector does. |
| Analytics Engine | Partial | `writeDataPoint()` is stored in the app's own state, and a sproutd extension `query()` reads it back. Cloudflare's SQL API over a hosted dataset does not exist. The `analytics_engine_datasets` field is partly served: `sproutd serve` refuses an app that declares it unless it runs with `--experimental`. |
| Crypto | Yes | `crypto.randomUUID`, `crypto.getRandomValues` and `crypto.subtle`. From compatibility date 2026-11-06 `crypto.subtle` has workerd's surface: RSASSA-PKCS1-v1_5, RSA-PSS, RSA-OAEP, ECDSA (P-256, P-384, P-521), ECDH, Ed25519, X25519, AES-GCM, AES-CBC, AES-CTR, AES-KW, PBKDF2, HKDF, `generateKey`, `importKey`, `exportKey`, `deriveBits`, `deriveKey`, `wrapKey`, `unwrapKey` and `crypto.DigestStream`. Digests include SHA-1, SHA-256, SHA-384, SHA-512 and MD5 (MD5 is digest-only, as in workerd). Earlier dates have a small subset: `digest` (SHA-1, SHA-256, SHA-384, SHA-512 and MD5), HMAC keys over a raw key (import, export, generate, `sign` and `verify` with SHA-1, SHA-256, SHA-384 or SHA-512) and `timingSafeEqual`. PBKDF2, HKDF and the other operations need 2026-11-06. `crypto.scryptVerify` is a sproutd extension for checking Node or Bun scrypt hashes. |
| `nodejs_compat` | Partial | See the next section. There is no flag: a compatibility date gates the Node surface. |
| Compatibility dates | Yes, with a floor | Each app's `compatibility_date` is compiled in and gates runtime behaviour. A Wrangler file whose date is missing or older than 2026-11-22 is built at that floor, because a Wrangler file always gets Workers handler behaviour; the build reports the substitution. A later date is kept. |
| WebAssembly | No | No engine. A wrangler file with `wasm_modules` is refused by the build (``wasm_modules: sproutd has no engine for `wasm_modules`: it is a Cloudflare product the daemon does not run``); `sproutd serve` accepts an app that is compiled already and names it, with a note under `--verbose`. The planned route is ahead-of-time `.wasm` to native code, linked in; not implemented. |
| `eval`, `new Function`, `node:vm` | No, by design | Ahead-of-time native code, so a string built at run time cannot be executed. Code that exists at build time is scanned like app code: an `eval`/`Function`/`vm` source that names the compiler or one of its intrinsics is refused with `SB_INPUT_REFUSED`, and so is an import of `node:ffi` (raw native access). The exact behaviour of an ordinary `eval("1+2")` is unverified. |
| `import()` | Yes for a literal specifier; partial for a computed one | A literal `import("./x.js")` is bundled with the app and works. A computed specifier compiles; at run time it resolves only `cloudflare:workers` and `cloudflare:sockets` (the runtime globals), and anything else rejects with `Module not found: <url>`, as workerd does for a module it was not given. A literal `import("node:fs")` outside a `try` is still refused at build. |
| Workflows, Tail Workers, Secrets Store, Containers, Browser Rendering, Hyperdrive, Workers VPC, Vectorize, Workers AI, Email | No | The build refuses a wrangler file that declares one of these fields (`workflows`, `tail_consumers`, `secrets_store_secrets`, `containers`, `browser`, `hyperdrive`, `vpc_services`, `vpc_networks`, `vectorize`, `ai`, `send_email`, and `python_modules` for Python Workers), and says ``<field>: sproutd has no engine for `<field>`: it is a Cloudflare product the daemon does not run``; `sproutd build` exits with 1 and writes no module, and `sproutd serve` prints the same refusal for a project it has to compile. `sproutd serve` accepts an app that is compiled already (a folder with `module.so` and `build.json`) when its wrangler file names one of them, and says once at start, with `--verbose`, that the field is declared and the daemon has no engine for it; the binding is then undefined in the app, so `env.NAME.fetch(...)` throws `TypeError: Cannot get property of null`, which does not name the field (checked for `vpc_services`, `vpc_networks` and `hyperdrive` on 2026.12.18). The field table of `sproutd serve -h` marks these fields `U` (accepted) for that compiled-app case only; a project that has to be compiled is refused. To reach a private database or service from a self-hosted box, use `fetch()` or `cloudflare:sockets` `connect()` to its address: [Reaching private services](docs/exposing.md#reaching-private-services). This is Tail Workers, the product; sproutd's own `tail ID` command follows an app's logs and requests and is not affected. |
| Image resizing | No | `cf: { image: { ... } }` in a fetch asks Cloudflare's image service for a resize. There is no image service here, and none is planned: from compatibility date 2026-12-15 such a fetch is refused with `TypeError: fetch: cf.image (Cloudflare Image Resizing) is not supported on Sproutboat` instead of returning the original image. Earlier dates ignore the option and return the original image. |
| Rate limiting | Yes, per app | `ratelimits` maps to a fixed-window counter kept in the app's own state, keyed by the binding and the `key` you pass. `await env.MY_LIMITER.limit({ key })` works (`limit()` returns the result directly, and `await` of a non-promise resolves at once). It is per app and per machine; there is no global limit across a network. |
| Per-flag compatibility overrides | No | Dates only. `nodejs_compat`, `nodejs_compat_v2`, `nodejs_als`, `nodejs_compat_populate_process_env`, `enable_nodejs_process_v2`, `no_nodejs_compat_v2` and `global_fetch_strictly_public` are accepted and do nothing. The `sproutboat` CLI's build warns "is not supported (ignored)" for any other flag; the compile kit that `sproutd build` and `sproutd serve` run does not read `compatibility_flags` and says nothing about any flag. |
| Static data over 1 MiB in one module | Refused at compile | The module ABI reserves a 1 MiB region for static data: `static data exceeds module ABI region`. It applies to data compiled into the module; binding data is not limited by it. |
| `require()` (CommonJS) | Partial | A literal `require("./x.js")` is bundled and works. A computed `require(name)` compiles, and the request that reaches it fails with a 500. |
| A CommonJS entry (`module.exports = { fetch }`) | No | The entry must be an ES module: an entry that only sets `module.exports` is refused at build for having no default export. Write `export default { fetch }`. |
| `XMLHttpRequest` | No | `XMLHttpRequest is not supported`. |
| `wrangler.toml` | Yes | Read like `wrangler.json` and `wrangler.jsonc`: the same fields, the same refusals, the same compatibility-date rule. When several config files exist the first of `wrangler.json`, `wrangler.jsonc`, `wrangler.toml` is the config and the others are not read (Wrangler's order; nothing is merged). The compile kit parses the TOML and writes it as JSON beside the module, so an edit to the TOML reaches the daemon through the compile `sproutd serve` runs at start and `--watch` runs on save; a daemon started on a project directly (without the `sproutd` front command) needs `sproutd build` first. A TOML date or time value is refused: write `compatibility_date = "2026-12-01"` in quotes. `main` still has to be in the file; an entry given only on the `wrangler` command line is not seen. |
| Unknown keys in a Wrangler file | Refused | A key the config reader does not know is refused at compile (the kit exits with status 2). For an app that is already compiled, `sproutd serve` skips it and logs one `unknown field` line for it, and the other apps start; when `sproutd serve` has to compile the project, it exits 1 before it starts the daemon. This is a known issue (Wrangler only warns); until it is fixed, remove the key. |
| `node:worker_threads`, `node:child_process`, `node:sqlite` | No | Not provided by design; an app has no threads and no child processes, and `node:sqlite` is not implemented yet. Use Queues, a Durable Object, D1 or the Durable Object's SQLite storage. |
| `cloudflare:node` (`httpServerHandler`, Node `http` servers) | No | The module does not exist here: the bundler refuses the import (`cloudflare:node is not available in a compiled handler`). |

---

## `nodejs_compat`

The `nodejs_compat` flag is accepted and ignored; a compatibility date gates the Node surface
(`nodejs_compat` is on the `sproutboat` CLI's quiet list, so its build says nothing; a flag outside that list
warns "is not supported (ignored)". The compile kit that `sproutd build` and `sproutd serve` run does not read
`compatibility_flags`). What resolves depends on the date:

**At any compatibility date** (CLI shims that replace Bun's browser polyfills):

- `node:path`: the POSIX implementation, full module (`resolve`, `normalize`, `join`, `relative`,
  `dirname`, `basename`, `extname`, `parse`, `format`, `isAbsolute`, `sep`, `delimiter`). `posix`
  and `win32` both point at it: there is no Windows path semantics. `resolve()` uses a fixed
  virtual root, because a compiled handler has no filesystem or cwd.
- `node:url`: `URL`, `URLSearchParams`, `format`, `parse`, `resolve`. The WHATWG classes are
  re-exported from the runtime; the legacy `parse`/`format`/`resolve` are hand-written over them
  and do not cover Node's edge cases for relative or protocol-less input.
- `node:querystring`: `parse`, `stringify`, `escape`, `unescape`, `encode`, `decode`.
- `node:async_hooks`: `AsyncLocalStorage`, backed by the patched compiler's async context
  (`run`, `getStore`, `exit` and the static `snapshot`). `bind` is not provided; `enterWith` and
  `disable` throw.

**From compatibility date 2026-11-17** (the sockets date), for the Node code path a database driver
carries beside its Workers one:

- `node:crypto` and bare `crypto`: `webcrypto` (so `crypto.subtle`), `randomBytes`, `randomUUID`,
  `timingSafeEqual`, `scrypt`/`scryptSync`. Only the names that exist in that shim resolve;
  `createCipheriv` and the other Node cipher helpers are not exported, so a named import of one
  fails to bundle and a property read is undefined. `createHash` and `createHmac` throw "this
  crypto function is not available; use crypto.subtle", and `getCiphers`, `getHashes` and
  `getCurves` return an empty array. `scrypt` and `scryptSync` need a runtime generation with `__sbScrypt`; if it is missing, `scryptSync` throws
  and `scrypt` passes the same error to its callback.
- `node:net`, `node:tls`, `node:dns`: the connect entry points (`net.connect` and
  `net.createConnection`, `tls.connect`, `dns.lookup`) and `new net.Socket()` throw "the net module
  is not available in a compiled handler; use cloudflare:sockets (connect())" (likewise for tls and
  dns). `net.isIP` works. A driver that takes its Node path therefore says why.
- `node:fs`: `readFileSync`, `statSync` and `createReadStream` throw the same way; `existsSync`
  returns `false`.
- `node:util/types`: `isDate`, `isTypedArray`, `isUint8Array`, `isArrayBuffer`, `isPromise`,
  `isRegExp`.

**From compatibility date 2026-11-23** the handler's own code also gets the free globals
`process`, `Buffer` and `global`, and `process.env` holds the app's text vars and secrets. Before
that date only dependency code (`node_modules`) gets them, so a database driver builds. The
`process` stub is small: `process.env`, `platform`, `arch`, `version`, `versions`,
`argv`, `nextTick`, `cwd()` returning `/`, no-op `stdout`/`stderr` writes and event methods. That is the stub the bundler
binds. The runtime also defines its own `globalThis.process` at every compatibility date: it starts in `/bundle`, writes
`stdout` and `stderr` to the app's log, and has `hrtime`, `uptime`, `chdir` and `emitWarning`; `process.exit()` throws.

What still does not work:

- A `node:` import the build cannot replace with one of the shims above or a bundled browser
  polyfill is refused with `Node, Bun, and Deno APIs are not supported`. That includes a static
  `node:` specifier that survives bundling, and a literal `import("node:fs")` outside a `try`.
- `cloudflare:node` does not exist: the bundler refuses the import with `cloudflare:node is not available in a compiled
  handler; a handler can import cloudflare:workers and cloudflare:sockets`. `node:worker_threads`,
  `node:child_process` and `node:sqlite` are not provided.
- A computed `require(name)` compiles but fails the request with a 500; a literal `require("./x.js")` is bundled.
- Whether some other built-in (`node:events`, `node:stream`, ...) is inlined by Bun's browser
  bundler and compiles under Porffor depends on the package that pulls it in. That is per-package
  behaviour, there is no documented module list, and it is unverified outside the shims above.

The "Runtime compatibility" page in the project docs lists the npm packages that were run
natively.

### `createHash` and `createHmac` with WebCrypto

`crypto.subtle` is available in a handler, and it gives the same bytes as `createHash` and `createHmac` for SHA-256. Both calls are async, and the result is an `ArrayBuffer` that you turn into hex yourself:

```js
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

// createHash("sha256").update(data).digest("hex")
const sha256 = async (data) => hex(await crypto.subtle.digest("SHA-256", enc.encode(data)));

// createHmac("sha256", key).update(data).digest("hex")
async function hmacSha256(key, data) {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}
```

Checked on a boat VM with sproutd 2026.12.18 (`sproutd serve`, an app compiled with `nodejs_compat`) against `openssl dgst -sha256` and `openssl dgst -sha256 -hmac`: the key `key` and the message `The quick brown fox jumps over the lazy dog` gave `f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8` for the HMAC and `d7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592` for the digest, and a 2,500-character message with a 56-character key, and an empty message, matched too. Only SHA-256 was checked, and this page promises nothing new about `node:crypto`.

---

## Every known refusal reason

Grouped by cause. "Apps" is how many apps in the measured corpora sit behind it.

| Cause | The build's response (its own words where it refused) | Apps |
| --- | --- | --- |
| A runtime global the generation does not install | `MessageChannel is not available in the shared generation`; `PerformanceMark is not available in the shared generation`; `PerformanceEntry is not available in the shared generation` | 6: to-do-list-kv, remix-starter (MessageChannel); react-router-starter (PerformanceMark); commerce-llms-txt, vite-react, react-starter (PerformanceEntry) |
| Static data over the 1 MiB module region | `static data exceeds module ABI region` | 5: durable-chat, r2-explorer, x402-proxy, react-router-hono-fullstack, astro-blog-starter |
| The shared runtime units do not match the generation | `abi_rejected`; changed: `commonUnits`, `initializer` for hono-jsx-ssr; `commonGlobals`, `commonBases`, `commonUnits`, `initializer`, `staticRanges` for openauth | 2: hono-jsx-ssr, openauth |
| `cloudflare:node` missing | the bundler refuses the import: `cloudflare:node is not available in a compiled handler; a handler can import cloudflare:workers and cloudflare:sockets` (the template imports `httpServerHandler`) | 1: nodejs-http-server |
| A feature used before its compatibility date | `cloudflare:sockets needs compatibility_date 2026-11-17 or later`; `WebSocket() needs compatibility_date 2026-11-01 or later (earlier dates have WebSocketPair only)` | 0 in the corpora; reachable only below the 2026-11-22 Wrangler floor |
| `wasm_modules` | ``wasm_modules: sproutd has no engine for `wasm_modules`: it is a Cloudflare product the daemon does not run`` (the compile kit refuses it) | 0 in the corpora (no app used WebAssembly) |
| `node:worker_threads`, `node:child_process`, `node:sqlite` | not provided | 0 in the corpora |
| Service-worker syntax (`addEventListener("fetch", ...)`) | `sproutd serve`'s compile kit: `the app is not a Worker the runtime can compile: handler must default-export an object with a fetch(request), scheduled() or queue() method, or a WorkerEntrypoint class`; the CLI's source check: `handler must default-export an object with fetch(request), scheduled() or queue(), or a WorkerEntrypoint class` | 0 in the corpora; module syntax only |

Dynamic `import()` with a non-literal specifier is no longer refused by this CLI: it was the
top refusal in the 2026-12-03 scorecard (6 real-template apps), and in this run all 6 compile
past that step and reach one of the causes above. Scorecard delta: 0 apps newly identical, 6 of
6 past the dynamic-import refusal. Three more templates (commerce-llms-txt, vite-react,
react-starter) moved from a shared-unit ABI rejection to the missing `PerformanceEntry` global.

Three of the five FAILs in the 41 set are differences in sproutd's own behaviour. None is a build refusal:

- **Cache API method.** `cache.match()` of a POST returns the cached GET response (200) on
  sproutd; workerd misses and reaches the origin (405). 1 app: cache-api (3 of 6 requests match).
- **`Error.stack`.** The example returns `error.stack` in the body; workerd prints a V8 frame
  line, sproutd prints only `Name: message`. 1 app: debugging-logs (2 of 6 match). This is a
  difference by design (see "Porffor ahead-of-time limits").
- **Static-asset binding cache-control.** With the example's own `run_worker_first` and
  `not_found_handling` config, sproutd serves the same 200 HTML body but omits workerd's default
  `cache-control: public, max-age=0, must-revalidate`. 1 app: spa-shell (0 of 6 match).

Differences that come from workerd and do not count against parity:

- `analytics_engine_datasets`: workerd's wrangler mode refuses the field and answers 500; sproutd
  answers the page.
- `request.cf.clientIp` in workerd local mode is `127.0.0.1:<port>`; sproutd gives the bare
  address, as Cloudflare does.
- workerd local has no `request.cf` geo data, so the geolocation example fails the same way on
  both.

Not comparable because of how it was measured, so these are not product gaps: cron-only Workers have no HTTP
behaviour to compare (the cron itself is not driven by the harness), the OpenAI example needs a
live key, the D1 template needs applied migrations, the Stripe example is broken upstream (its
`package.json` does not list `hono`, so it does not bundle for workerd either), and two
static-asset templates (hono-serve-static, d1-starter-sessions-api) need the daemon's
asset-serving path, which this harness did not run.

---

## Porffor ahead-of-time limits

- No `eval`, `new Function` or `node:vm` for code that exists only at run time.
- CPU-heavy code runs 2 to 6.5 times slower than V8.
- `Error.stack` holds the first line only, with no frames.
- `Function.prototype.toString()` returns a `[native code]` stub instead of a function's source, your own
  functions included (Porffor keeps no function source). Libraries that read a function's source (some dependency injection and
  serialization libraries do) do not work.
- `new Date("2024-01-02")` (string parsing) is unreliable on the current compiler; use timestamps.
- `String.prototype.normalize()` returns the string unchanged, and month and day names in
  formatted dates are English whatever the locale.
- Infinite recursion has no `RangeError` to catch: the worker dies on its stack guard page. With app copies off
  (the default), the request and the other requests in flight on that worker end with a 503, and the app restarts on
  its next request after the back-off.
- Compiler bugs exist and are patched downstream in the pinned Porffor series. Every app needs a
  compile of seconds to a minute, and up to about 1.2 GB of RAM for a release build.

---

## What was not measured

- **WebAssembly.** No app in either corpus used it, so it is untested. There is no
  engine for `wasm_modules`.
- **The daemon's static-asset serving layer.** The harness ran the worker host alone. spa-shell
  exercises `env.ASSETS` inside the compiled module with the example's own config;
  hono-serve-static and d1-starter-sessions-api depend on the daemon's asset-serving path, which
  was not configured, so they are not compared.
- **Node module breadth.** Only the shims listed above are documented. Bun's browser bundler
  inlines other built-ins, and whether each compiles is per package (unverified).
- **`eval` of an ordinary string.** The rule is that ahead-of-time native code has no interpreter, so a string that
  exists only at run time cannot be run; the exact error for a plain literal `eval` was not checked.
- **A hosted deploy.** The scores come from the CLI's build and sproutd's compile, not from a
  deploy through a hosted builder.

---

## Per-app scorecards

Measured 2026-12-17 on sproutd `573b3dc` (generation `95408437`), CLI 0.77.1. PASS, FAIL, REFUSED
and NOT-MEASURED mean the same as above. "(workerd also)" marks a difference that comes from workerd.

### Cloudflare's Workers examples (48; the 41 set is every row without "(not in the 41)")

| App | Result | Reason |
| --- | --- | --- |
| 103-early-hints | PASS |  |
| ab-testing | PASS | random output: the only difference is the A/B cookie value (`Math.random`); both runtimes assign a group |
| accessing-the-cloudflare-object | FAIL (workerd also) | `request.cf.clientIp` differs (see above) |
| aggregate-requests | PASS |  |
| alter-headers | PASS |  |
| analytics-engine | FAIL (workerd also) | workerd wrangler mode refuses `analytics_engine_datasets` |
| auth-with-headers | PASS |  |
| basic-auth (not in the 41) | PASS |  |
| block-on-tls | PASS |  |
| bulk-origin-proxy | PASS |  |
| bulk-redirects | PASS |  |
| cache-api | FAIL | Cache API matches by URL and ignores the request method |
| cache-post-request | PASS |  |
| cache-tags | PASS |  |
| cache-using-fetch | PASS |  |
| conditional-response | PASS |  |
| cors-header-proxy | PASS |  |
| country-code-redirect | PASS |  |
| cron-trigger (not in the 41) | NOT-MEASURED | scheduled-only Worker: no fetch handler; the cron itself is not driven |
| data-loss-prevention | PASS |  |
| debugging-logs | FAIL | `Error.stack` has no frames |
| extract-cookie-value | PASS |  |
| fetch-html | PASS |  |
| fetch-json | PASS |  |
| geolocation-app-weather | NOT-MEASURED | no origin / external API; both runtimes answer 500 |
| geolocation-custom-styling | PASS |  |
| geolocation-hello-world | PASS |  |
| hot-link-protection | PASS |  |
| images-workers | PASS |  |
| logging-headers | PASS |  |
| modify-request-property | PASS |  |
| modify-response | PASS |  |
| multiple-cron-triggers (not in the 41) | NOT-MEASURED | scheduled-only Worker |
| openai-sdk-streaming (not in the 41) | NOT-MEASURED | needs a live OpenAI call |
| post-json | PASS |  |
| protect-against-timing-attacks | PASS |  |
| read-post | PASS |  |
| redirect | PASS |  |
| respond-with-another-site | PASS |  |
| return-html | PASS |  |
| return-json | PASS |  |
| rewrite-links | PASS |  |
| security-headers | PASS |  |
| signing-requests (not in the 41) | PASS |  |
| spa-shell | FAIL | assets response lacks workerd's default `cache-control: public, max-age=0, must-revalidate` |
| streaming-json (not in the 41) | PASS |  |
| turnstile-html-rewriter | PASS |  |
| websockets (not in the 41) | PASS |  |

### Second corpus (real templates and Hono apps)

| App | Result | Reason |
| --- | --- | --- |
| hono-starter-workers | PASS |  |
| hono-starter-workers-vite | PASS |  |
| hono-starter-honox | PASS |  |
| hono-basic | PASS |  |
| hono-blog-kv | PASS |  |
| hono-durable-objects | PASS |  |
| hono-env-vars-stripe | NOT-MEASURED | broken upstream (no `hono` in `package.json`) |
| hono-jsx-ssr | REFUSED | ABI mismatch of shared runtime units (`commonUnits`, `initializer`) |
| hono-serve-static | NOT-MEASURED | static assets need the asset-serving path (not run by this harness) |
| tpl-chanfana-openapi | PASS |  |
| tpl-d1 | NOT-MEASURED | needs applied D1 migrations |
| tpl-d1-starter-sessions-api | NOT-MEASURED | static assets need the asset-serving path (not run by this harness) |
| tpl-to-do-list-kv | REFUSED | `MessageChannel` is not available in the shared generation |
| tpl-hello-world-do | PASS |  |
| tpl-durable-chat | REFUSED | static data over the 1 MiB module region |
| tpl-r2-explorer | REFUSED | static data over the 1 MiB module region |
| tpl-openauth | REFUSED | ABI mismatch of shared runtime units (`commonGlobals`, `commonBases`, `commonUnits`, `initializer`, `staticRanges`) |
| tpl-x402-proxy | REFUSED | static data over the 1 MiB module region |
| tpl-nodejs-http-server | REFUSED | `cloudflare:node` missing |
| tpl-commerce-llms-txt | REFUSED | `PerformanceEntry` is not available in the shared generation |
| tpl-vite-react | REFUSED | `PerformanceEntry` is not available in the shared generation |
| tpl-react-starter | REFUSED | `PerformanceEntry` is not available in the shared generation |
| tpl-react-router-starter | REFUSED | `PerformanceMark` is not available in the shared generation |
| tpl-react-router-hono-fullstack | REFUSED | static data over the 1 MiB module region |
| tpl-remix-starter | REFUSED | `MessageChannel` is not available in the shared generation |
| tpl-astro-blog-starter | REFUSED | static data over the 1 MiB module region |

The 2026-12-03 scorecard was 34 of 41 and 8 of 26. On this run `modify-response` becomes comparable
and passes (the harness now uses a JSON origin), `spa-shell` becomes comparable with the example's
own assets config and fails on default `cache-control`, and the second corpus's 8 passes are the
same 8 apps; its 14 refusals are the same 14 apps: 6 moved from dynamic `import()` to the later blockers above, and 8 were already refused for other causes on 2026-12-03.

---

## Evidence

- The scores and per-app rows: the 2026-12-17 differential scorecard (the method is the one
  described above), sproutd `573b3dc`, generation `95408437` (`matchesExpected: true`; open
  native-host `112f6387`), CLI 0.77.1 (runtime 0.52.2, toolchain 0.33.0), workerd `1.20261201.1`,
  wrangler 4.170.0.
- Node shims and the bundler's gates: `sproutboat-cli` `src/node-shims.ts` (`NODE_SHIMS`,
  `SOCKET_NODE_SHIMS`), `src/bundle.ts` (`SOCKETS_DATE`, `PROCESS_GLOBAL_DATE`),
  `src/wrangler-config.ts` (`WORKERS_COMPAT_FLOOR`, `QUIET_FLAGS`), checked on 2026-12-06.
- Source checks and the compat gates: `@sproutboat/runtime` `src/source.ts`
  (`SOCKETS_DATE`, `GUARDED_GLOBALS_DATE`, `OUTBOUND_WEBSOCKET_DATE`) and
  `src/native-fetch-prelude.js` (Cache API, HTMLRewriter), checked on 2026-12-06.
- Static assets, services and the field table: sproutd `src/sproutd-wrangler.h`,
  `src/sproutd-serve.h` (`assets` served by default; the experimental forms refused without `--experimental`), checked on 2026-12-16.
- The 1 MiB static-data region: sproutd `build/a21/prepare-dynamic-template.ts`, the generation build.
- The dynamic-import change: `@sproutboat/runtime` `src/wrap.ts` (`__sbDynamicImport`, merged in packages #334 and
  released in #335; its changeset `dynamic-import-resolver.md` was consumed by that release); the six apps' next
  blockers are from the 2026-12-17 differential run.
