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

Measured 2026-12-03 by running each app against both runtimes with the same request plan, then
comparing only the non-volatile response fields.

| Corpus | Result |
| --- | --- |
| Cloudflare's own Workers examples ("the 41 set") | **34 of 41 identical** (83%). Strictly 33 of 41 (80%) if the one random-output example is not counted. 4 differ, 3 could not be compared. |
| Same, with workerd's own local-mode quirks taken out of the denominator | 34 of 39 (87%) |
| All 48 docs examples (the 41 plus the 7 the 41 set excludes) | 38 of 48 (79%) |
| A second corpus of 26 real templates and Hono apps | **8 of 26 identical** (31%). 14 refused at build, 4 not comparable, 0 differed. |
| Same, with the not-comparable apps removed | 8 of 22 (36%) |

How it was measured:

- **Engines:** sproutd `3c09ca7` (origin/main, 2026-12-03) with generation `34f12baf`, built clean
  (`matchesExpected: true`); the CLI 0.73.0 (runtime 0.51.5, emit 0.1.2); workerd `1.20261201.1`
  (`2026-12-01`) as the reference; wrangler 4.170.0 to bundle the workerd side.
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

- 13 of the 34 passes on the 41 set only exercise one origin page: every response body is that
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
- Static-asset apps could not be compared: the harness ran the worker host without the
  asset-serving path (see "What was not measured").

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
| Service bindings, RPC | Yes, same machine | `env.PEER.fetch()` and RPC on a `WorkerEntrypoint` (from compatibility date 2026-11-18) between apps served by the same daemon. Not between hosts. RPC arguments cannot be functions or stubs, and service-binding bodies are buffered. Named entrypoints are not supported: a binding that names an `entrypoint` is refused at build (`named entrypoints are not supported yet`); only the default export is reachable. |
| Cron, queue consumers, alarms, `waitUntil` | Yes | The daemon runs `triggers.crons` at their UTC minutes (no overlap, no replay of missed minutes) and delivers queue messages and alarms when due, starting a reaped app for each. Apps with only `scheduled()` or `queue()` build. `ctx.waitUntil` keeps the app alive for the work, past an idle reap or a redeploy (the drain cap is 30 s). |
| Static assets | Partial | Served by default for the working parts: a plain `sproutd serve` (and `sproutd service install`) serves the files in `assets.directory` and nested files, a Worker with `env.ASSETS`, `binding`, `html_handling`, `not_found_handling` and `run_worker_first`. Still experimental, refused without `--experimental` with a message naming the file or field and the flag, and not applied when the flag is given: `_headers`, `_redirects` and `.assetsignore` (#62), `assets.base_path` and other `assets.*` fields; large static files over the app's 526,128-byte static-data budget (#23) are refused at build naming `assets.directory`. Assets are served by the daemon itself from the directory beside the wrangler file, before the worker, and they never wake the app. `directory`, `html_handling` (`auto-trailing-slash`, `force-trailing-slash`, `drop-trailing-slash` and `none`), `not_found_handling` and `run_worker_first` are honoured; any other `html_handling` value makes `sproutd serve` skip the app with a message. `env.ASSETS` reads the copy the build baked into the module. |
| Cache API | Partial | `caches.default` and `caches.open(name)` with `match`, `put`, `delete`. The cache key is the URL with a fixed `GET` prefix, so `cache.match()` of a POST returns the cached GET response where workerd misses, and `cache.put()` refuses anything but GET. `Vary` is ignored, only text bodies are stored, and there is no wrangler field for it. |
| HTMLRewriter | Partial | Implemented in JavaScript (lol-html is not used). It reads the whole body (buffered) and pseudo-classes such as `:nth-child` throw a `TypeError` when passed to `on()`, as any unsupported selector does. |
| Analytics Engine | Partial | `writeDataPoint()` is stored in the app's own state, and a sproutd extension `query()` reads it back. Cloudflare's SQL API over a hosted dataset does not exist. |
| Crypto | Yes | `crypto.randomUUID`, `crypto.getRandomValues` and `crypto.subtle`. From compatibility date 2026-11-06 `crypto.subtle` has workerd's surface: RSASSA-PKCS1-v1_5, RSA-PSS, RSA-OAEP, ECDSA (P-256, P-384, P-521), ECDH, Ed25519, X25519, AES-GCM, AES-CBC, AES-CTR, AES-KW, PBKDF2, HKDF, `generateKey`, `importKey`, `exportKey`, `deriveBits`, `deriveKey`, `wrapKey`, `unwrapKey` and `crypto.DigestStream`. Digests include SHA-1, SHA-256, SHA-384, SHA-512 and MD5 (MD5 is digest-only, as in workerd). Earlier dates keep digest, HMAC and PBKDF2 on SHA-256. `crypto.scryptVerify` is a sproutd extension for checking Node or Bun scrypt hashes. |
| `nodejs_compat` | Partial | See the next section. There is no flag: a compatibility date gates the Node surface. |
| Compatibility dates | Yes, with a floor | Each app's `compatibility_date` is compiled in and gates runtime behaviour. A Wrangler file whose date is missing or older than 2026-11-22 is built at that floor, because a Wrangler file always gets Workers handler behaviour; the build reports the substitution. A later date is kept. |
| WebAssembly | No | No engine. A wrangler file with `wasm_modules` is refused by the build (``wasm_modules: sproutd has no engine for `wasm_modules`: it is a Cloudflare product the daemon does not run``); `sproutd serve` accepts an app that is compiled already and names it, with a note under `--verbose`. The planned route is ahead-of-time `.wasm` to native code, linked in; not implemented. |
| `eval`, `new Function`, `node:vm` | No, by design | Ahead-of-time native code, so a string built at run time cannot be executed. Code that exists at build time is scanned like app code: an `eval`/`Function`/`vm` source that names the compiler or one of its intrinsics is refused with `SB_INPUT_REFUSED`, and so is an import of `node:ffi` (raw native access). The exact behaviour of an ordinary `eval("1+2")` is unverified. |
| `import()` | Yes for a literal specifier; partial for a computed one | A literal `import("./x.js")` is bundled with the app and works. A computed specifier compiles; at run time it resolves only `cloudflare:workers` and `cloudflare:sockets` (the runtime globals), and anything else rejects with `Module not found: <url>`, as workerd does for a module it was not given. A literal `import("node:fs")` outside a `try` is still refused at build. |
| Workflows, Tail Workers, Secrets Store, Containers, Browser Rendering, Hyperdrive, Vectorize, Workers AI, Email | No | The build refuses a wrangler file that declares one of these fields (`workflows`, `tail_consumers`, `secrets_store_secrets`, `containers`, `browser`, `hyperdrive`, `vectorize`, `ai`, `send_email`, and `python_modules` for Python Workers), and says ``<field>: sproutd has no engine for `<field>`: it is a Cloudflare product the daemon does not run``; `sproutd build` exits with 1 and writes no module, and `sproutd serve` prints the same refusal for a project it has to compile. `sproutd serve` accepts an app that is compiled already (a folder with `module.so` and `build.json`) when its wrangler file names one of them, and says once at start, with `--verbose`, that the field is declared and the daemon has no engine for it. This is Tail Workers, the product; sproutd's own `tail ID` command follows an app's logs and requests and is not affected. |
| Image resizing | No | `cf: { image: { ... } }` in a fetch asks Cloudflare's image service for a resize. There is no image service here, and none is planned: from compatibility date 2026-12-15, once the generation carrying it ships, such a fetch is refused with `TypeError: fetch: cf.image (Cloudflare Image Resizing) is not supported on Sproutboat` instead of returning the original image. The current release ignores the option and returns the original image. |
| Rate limiting | Yes, per app | `ratelimits` maps to a fixed-window counter kept in the app's own state, keyed by the binding and the `key` you pass. `await env.MY_LIMITER.limit({ key })` works (`limit()` returns the result directly, and `await` of a non-promise resolves at once). It is per app and per machine; there is no global limit across a network. |
| Per-flag compatibility overrides | No | Dates only. `nodejs_compat`, `nodejs_compat_v2`, `nodejs_als`, `nodejs_compat_populate_process_env`, `enable_nodejs_process_v2`, `no_nodejs_compat_v2` and `global_fetch_strictly_public` are accepted and do nothing; any other flag warns "is not supported (ignored)". |
| Static data over 1 MiB in one module | Refused at compile | The module ABI reserves a 1 MiB region for static data: `static data exceeds module ABI region`. It applies to data compiled into the module; binding data is not limited by it. |
| `require()` (CommonJS) | Partial | A literal `require("./x.js")` is bundled and works. A computed `require(name)` compiles, and the request that reaches it fails with a 500. |
| A CommonJS entry (`module.exports = { fetch }`) | No | The entry must be an ES module: an entry that only sets `module.exports` is refused at build for having no default export. Write `export default { fetch }`. |
| `XMLHttpRequest` | No | `XMLHttpRequest is not supported`. |
| `wrangler.toml` | Yes | Read like `wrangler.json` and `wrangler.jsonc`: the same fields, the same refusals, the same compatibility-date rule. When several config files exist the first of `wrangler.json`, `wrangler.jsonc`, `wrangler.toml` is the config and the others are not read (Wrangler's order; nothing is merged). The compile kit parses the TOML and writes it as JSON beside the module, so an edit to the TOML reaches the daemon through the compile `sproutd serve` runs at start and `--watch` runs on save; a daemon started on a project directly (without the `sproutd` front command) needs `sproutd build` first. A TOML date or time value is refused: write `compatibility_date = "2026-12-01"` in quotes. `main` still has to be in the file; an entry given only on the `wrangler` command line is not seen. |
| Unknown keys in a Wrangler file | Refused | A key the config reader does not know is refused at compile (the kit exits with status 2). `sproutd serve` skips such an app and logs one `unknown field` line for it; the other apps start. This is a known issue (Wrangler only warns); until it is fixed, remove the key. |
| `node:worker_threads`, `node:child_process`, `node:sqlite` | No | Not provided by design; an app has no threads and no child processes, and `node:sqlite` is not implemented yet. Use Queues, a Durable Object, D1 or the Durable Object's SQLite storage. |
| `cloudflare:node` (`httpServerHandler`, Node `http` servers) | No | The module does not exist here: the bundle cannot resolve it. |

---

## `nodejs_compat`

The `nodejs_compat` flag is accepted and ignored; a compatibility date gates the Node surface
(`nodejs_compat` is on the quiet list, so the build says nothing; a flag outside that list
warns "is not supported (ignored)"). What resolves depends on the date:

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
  `getCurves` return an empty array. `scrypt` needs a runtime generation with `__sbScrypt` and
  throws if it is missing.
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
`argv`, `nextTick`, `cwd()` returning `/`, no-op `stdout`/`stderr` writes and event methods.

What still does not work:

- A `node:` import the build cannot replace with one of the shims above or a bundled browser
  polyfill is refused with `Node, Bun, and Deno APIs are not supported`. That includes a static
  `node:` specifier that survives bundling, and a literal `import("node:fs")` outside a `try`.
- `cloudflare:node` does not exist (the bundle cannot resolve it). `node:worker_threads`,
  `node:child_process` and `node:sqlite` are not provided.
- A computed `require(name)` compiles but fails the request with a 500; a literal `require("./x.js")` is bundled.
- Whether some other built-in (`node:events`, `node:stream`, ...) is inlined by Bun's browser
  bundler and compiles under Porffor depends on the package that pulls it in. That is per-package
  behaviour, there is no documented module list, and it is unverified outside the shims above.

The "Runtime compatibility" page in the project docs lists the npm packages that were run
natively.

---

## Every known refusal reason

Grouped by cause. "Apps" is how many apps in the measured corpora sit behind it. Rows marked
"after the dynamic-import fix" are the follow-up study on that change, which this release carries;
the rest are at the released runtime 0.51.5 that produced the scores.

| Cause | The build's response (its own words where it refused) | Apps |
| --- | --- | --- |
| Dynamic `import()` with a non-literal specifier (runtime 0.51.5 only; this release compiles it, see above) | `dynamic import() is not supported: nothing can resolve it at build time` (it does not name the specifier) | 6: openauth, Remix, React Router twice, Astro, to-do-list-kv |
| Static data over the 1 MiB module region | `static data exceeds module ABI region` | 3: durable-chat, r2-explorer, x402-proxy |
| The shared runtime units do not match the generation | `abi_rejected`; changed: `commonGlobals`, `commonBases`, `commonUnits`, `initializer`, `staticRanges` | 3: vite-react, react-starter, commerce-llms-txt (all React 19 bundles) |
| An app declares a new global name | `abi_rejected` on the common globals table (e.g. `OPENAUTH_THEME`, or the `Performance*` and `process` names a `nodejs_compat` bundle brings) | 2, after the dynamic-import fix |
| A runtime global the generation does not install | `MessageChannel is not available in the shared generation` | 2: Remix and to-do-list-kv, after the dynamic-import fix |
| `cloudflare:node` missing | the bundle cannot resolve `cloudflare:node` (`httpServerHandler`) | 1: nodejs-http-server |
| The CLI bundler ignores `tsconfig`'s `jsxImportSource` | the bundle asks for `react/jsx-dev-runtime`; wrangler's esbuild bundles it | 1: hono-jsx-ssr, and any Hono JSX app |
| A feature used before its compatibility date | `cloudflare:sockets needs compatibility_date 2026-11-17 or later`; `WebSocket() needs compatibility_date 2026-11-01 or later` | 0 in the corpora; reachable only below the 2026-11-22 Wrangler floor |
| `wasm_modules` | not supported (the build refuses it) | 0 in the corpora (no app used WebAssembly) |
| `node:worker_threads`, `node:child_process`, `node:sqlite` | not provided | 0 in the corpora |
| Service-worker syntax (`addEventListener("fetch", ...)`) | `handler must default-export an object with fetch(request), scheduled() or queue(), or a WorkerEntrypoint class` | 0 in the corpora; module syntax only |

Two of the four FAILs in the 41 set are differences in sproutd's own behaviour. Neither is a build refusal:

- **Cache API method.** `cache.match()` of a POST returns the cached GET response on sproutd;
  workerd misses. 1 app: cache-api.
- **`Error.stack`.** The example returns `error.stack` in the body; workerd prints a V8 frame
  line, sproutd prints only `Name: message`. 1 app: debugging-logs. This is a difference by
  design (see "Porffor ahead-of-time limits").

The dynamic-import refusal was the top refusal in real templates. The fix in this release removes the
refusal, but does not by itself make the six apps pass: each then hits a later blocker. Remix and
to-do-list-kv need `MessageChannel` in the shared generation (an ABI change); openauth and
react-router-starter change the shared-globals ABI; react-router-hono-fullstack runs but differs in
`Function.prototype.toString()` (React Router inlines a function's source into the HTML) and in
React Suspense streaming flush order; Astro's server chunk fails at startup. Scorecard delta from
the fix alone: 0 apps newly identical, 6 of 6 past the dynamic-import refusal, 2 of 6 admitted by
the compiler.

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
`package.json` does not list `hono`, so it does not bundle for workerd either), and the
static-asset apps need the asset-serving path the harness did not run.

---

## Porffor ahead-of-time limits

- No `eval`, `new Function` or `node:vm` for code that exists only at run time.
- CPU-heavy code runs 2 to 6.5 times slower than V8.
- `Error.stack` holds the first line only, with no frames.
- `Function.prototype.toString()` returns `function name() { [native code] }` for every function,
  your own included. Libraries that read a function's source (some dependency injection and
  serialization libraries do) do not work.
- `new Date("2024-01-02")` (string parsing) is unreliable on the current compiler; use timestamps.
- `String.prototype.normalize()` returns the string unchanged, and month and day names in
  formatted dates are English whatever the locale.
- Infinite recursion has no `RangeError` to catch: the request ends with a 503 and the app is
  restarted.
- Compiler bugs exist and are patched downstream in the pinned Porffor series. Every app needs a
  compile of seconds to a minute, and up to about 1.2 GB of RAM for a release build.

---

## What was not measured

- **WebAssembly.** No app in either corpus used it, so it is untested. There is no
  engine for `wasm_modules`.
- **Static assets and `env.ASSETS` in the differential harness.** The assets path needs a daemon
  that serves them (plain serve for the working parts; the experimental forms need `--experimental`) and a built asset directory; the harness ran the worker host alone, so
  spa-shell, hono-serve-static and d1-starter-sessions-api are not compared.
- **Node module breadth.** Only the shims listed above are documented. Bun's browser bundler
  inlines other built-ins, and whether each compiles is per package (unverified).
- **`eval` of an ordinary string.** The documented rule is "do not run code from a string that
  exists only at run time"; the exact error for a plain literal `eval` was not checked.
- **The dynamic-import change, corpus-wide.** It is in this release and has its own direct test
  (six `Module not found` cases match workerd, status and body), but the six apps and the two
  corpora were not re-scored with it.
- **A hosted deploy.** The scores come from the CLI's build and sproutd's compile, not from a
  deploy through a hosted builder.

---

## Per-app scorecards

Measured 2026-12-03 with the released runtime. PASS, FAIL, REFUSED and NOT-MEASURED mean the same
as above. "(workerd also)" marks a difference that comes from workerd.

### Cloudflare's Workers examples (48; the 41 set is every row without "(not in the 41)")

| App | Result | Reason |
| --- | --- | --- |
| 103-early-hints | PASS | |
| ab-testing | PASS | random output: the only difference is the A/B cookie value (`Math.random`); both runtimes assign a group |
| accessing-the-cloudflare-object | FAIL (workerd also) | `request.cf.clientIp` differs (see above) |
| aggregate-requests | PASS | |
| alter-headers | PASS | |
| analytics-engine | FAIL (workerd also) | workerd wrangler mode refuses `analytics_engine_datasets` |
| auth-with-headers | PASS | |
| basic-auth (not in the 41) | PASS | |
| block-on-tls | PASS | |
| bulk-origin-proxy | PASS | |
| bulk-redirects | PASS | |
| cache-api | FAIL | Cache API matches by URL and ignores the request method |
| cache-post-request | PASS | |
| cache-tags | PASS | |
| cache-using-fetch | PASS | |
| conditional-response | PASS | |
| cors-header-proxy | PASS | |
| country-code-redirect | PASS | |
| cron-trigger (not in the 41) | NOT-MEASURED | scheduled-only Worker: no fetch handler; the cron itself is not driven |
| data-loss-prevention | PASS | |
| debugging-logs | FAIL | `Error.stack` has no frames |
| extract-cookie-value | PASS | |
| fetch-html | PASS | |
| fetch-json | PASS | |
| geolocation-app-weather | NOT-MEASURED | no origin / external API; both runtimes answer 500 |
| geolocation-custom-styling | PASS | |
| geolocation-hello-world | PASS | |
| hot-link-protection | PASS | |
| images-workers | PASS | |
| logging-headers | PASS | |
| modify-request-property | PASS | |
| modify-response | NOT-MEASURED | no origin / external API; both runtimes answer 500 |
| multiple-cron-triggers (not in the 41) | NOT-MEASURED | scheduled-only Worker |
| openai-sdk-streaming (not in the 41) | NOT-MEASURED | needs a live OpenAI call |
| post-json | PASS | |
| protect-against-timing-attacks | PASS | |
| read-post | PASS | |
| redirect | PASS | |
| respond-with-another-site | PASS | |
| return-html | PASS | |
| return-json | PASS | |
| rewrite-links | PASS | |
| security-headers | PASS | |
| signing-requests (not in the 41) | PASS | |
| spa-shell | NOT-MEASURED | static assets need the asset-serving path |
| streaming-json (not in the 41) | PASS | |
| turnstile-html-rewriter | PASS | |
| websockets (not in the 41) | PASS | |

### Second corpus (real templates and Hono apps)

| App | Result | Reason |
| --- | --- | --- |
| hono-starter-workers | PASS | |
| hono-starter-workers-vite | PASS | |
| hono-starter-honox | PASS | |
| hono-basic | PASS | |
| hono-blog-kv | PASS | |
| hono-durable-objects | PASS | |
| hono-env-vars-stripe | NOT-MEASURED | broken upstream (no `hono` in `package.json`) |
| hono-jsx-ssr | REFUSED | CLI bundler ignores tsconfig `jsxImportSource` |
| hono-serve-static | NOT-MEASURED | static assets need the asset-serving path |
| tpl-chanfana-openapi | PASS | |
| tpl-d1 | NOT-MEASURED | needs applied D1 migrations |
| tpl-d1-starter-sessions-api | NOT-MEASURED | static assets need the asset-serving path |
| tpl-to-do-list-kv | REFUSED | dynamic `import()` with a non-literal specifier |
| tpl-hello-world-do | PASS | |
| tpl-durable-chat | REFUSED | static data over the 1 MiB module region |
| tpl-r2-explorer | REFUSED | static data over the 1 MiB module region |
| tpl-openauth | REFUSED | dynamic `import()` with a non-literal specifier |
| tpl-x402-proxy | REFUSED | static data over the 1 MiB module region |
| tpl-nodejs-http-server | REFUSED | `cloudflare:node` missing |
| tpl-commerce-llms-txt | REFUSED | ABI mismatch of the shared runtime units |
| tpl-vite-react | REFUSED | ABI mismatch of the shared runtime units |
| tpl-react-starter | REFUSED | ABI mismatch of the shared runtime units |
| tpl-react-router-starter | REFUSED | dynamic `import()` with a non-literal specifier |
| tpl-react-router-hono-fullstack | REFUSED | dynamic `import()` with a non-literal specifier |
| tpl-remix-starter | REFUSED | dynamic `import()` with a non-literal specifier |
| tpl-astro-blog-starter | REFUSED | dynamic `import()` with a non-literal specifier |

After the dynamic-import fix (in this release), the six refusals in that last group change to the blockers
listed under "Every known refusal reason": still not PASS, for the reasons given there.

---

## Evidence

- The scores and per-app rows: the 2026-12-03 differential scorecard (the method is the one
  described above), sproutd `3c09ca7`, CLI 0.73.0, workerd `1.20261201.1`.
- Node shims and the bundler's gates: `sproutboat-cli` `src/node-shims.ts` (`NODE_SHIMS`,
  `SOCKET_NODE_SHIMS`), `src/bundle.ts` (`SOCKETS_DATE`, `PROCESS_GLOBAL_DATE`),
  `src/wrangler-config.ts` (`WORKERS_COMPAT_FLOOR`, `QUIET_FLAGS`), checked on 2026-12-06.
- Source checks and the compat gates: `@sproutboat/runtime` `src/source.ts`
  (`SOCKETS_DATE`, `GUARDED_GLOBALS_DATE`, `OUTBOUND_WEBSOCKET_DATE`) and
  `src/native-fetch-prelude.js` (Cache API, HTMLRewriter), checked on 2026-12-06.
- Static assets, services and the field table: sproutd `src/sproutd-wrangler.h`,
  `src/sproutd-serve.h` (`assets` served by default; the experimental forms refused without `--experimental`), checked on 2026-12-16.
- The 1 MiB static-data region: sproutd `build/a21/prepare-dynamic-template.ts`, the generation build.
- The dynamic-import change: `@sproutboat/runtime` changeset `dynamic-import-resolver.md` and
  `src/wrap.ts`; the direct test and the six apps' next blockers are from the 2026-12-03 follow-up
  study.
