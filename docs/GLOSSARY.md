# Glossary

Short words, letter-plus-number codes and numbered study references that appear in this
repository's comments, tests and docs, explained for someone who has not read the private
planning notes.

Three conventions are mixed in the source and they are all overloaded, so a bare code is
never enough: read the surrounding comment. The families are:

- **`design NNN` / `plan NNN`**: a numbered study (a "design" or a "plan"). The number is
  the document number. These documents are not in this repository; the summaries below are
  reconstructed from the code and docs that cite them.
- **`review NNN`**: a numbered independent or internal review, plus a short finding code
  (`B2`, `M3`, `N1`, `F1`, …). Also private; the meaning is reconstructed from
  `src/gate-client.h`, `test/gate-client-test.cpp` and the comments that cite it.
- **a letter plus a number** (`A3`, `B19`, `C6`, `P3`, `S5`, `Q13`, …): an item in the
  private roadmap or issue tracker. The letter names a loose topic only; the same
  letter is reused by different numberings (see [The `S` codes](#the-s-codes), the worst
  case).
- **issue and pull request numbers (`#N`) and commit ids dated before this repository**: they refer to this project's private
  predecessor repository. They do not resolve here: this repository's own numbers start again.

Where a meaning is not recoverable this file says **unknown**. The
file was checked against `src/`, `build/`, `docs/`, `test/` and `PARITY.md`; occurrences in
the benchmark and prototype archives (not in this repository) are
not treated as authority.

`ponytail:` is a separate, deliberate marker of a known simplification; see
[Known simplifications](#known-simplifications-ponytail).

---

## Architecture and runtime

- **app / worker**: one tenant program (a Cloudflare-Workers-style JavaScript module
  compiled ahead of time to native code) and the process that runs it. "App" usually means
  the deployed thing (id, hostname, versions, limits, storage); "worker" means the running
  process forked for it. One app can have more than one worker (see **copies** and
  **split**).

- **frontend / fork server / worker**: the three process kinds of the daemon.
  - The **frontend** is the single-threaded process every tenant request passes through. It
    owns routing, queues and budgets and has no privileges.
  - The **fork server** is the only process holding the set-uid/set-gid/chown capabilities.
    It forks workers from a pre-loaded runtime and trusts nothing the frontend sends beyond a
    validated app id.
  - The **worker** is one per app (or per copy): the app's compiled module loaded into the
    runtime, sandboxed. See `AGENTS.md` and `README.md`.

- **frame**: one length-prefixed message on the IPC socket between the frontend and a
  worker (or the fork server). Frames carry requests, replies, stream chunks, WebSocket
  messages, credit and the runtime's notes. `MAX_FRAME` is 2 MiB (`src/native-host.cpp`).
  A "streamed body" is therefore a sequence of frames.

- **generation**: one frozen, content-addressed build of the whole runtime: the daemon
  (`native-host`), the shared runtime (`libsprout-native.so`), the template apps
  (`module-a.so`, `module-b.so`) and their pinned inputs. A generation is identified by a
  hash (for example `34f12baf`) and has no semantic version, and its digests are pinned in
  `inputs/expected.json`. `build/build.ts` builds one; `--host-only` relinks only the host
  over an existing generation.

- **ABI**: the interface between a compiled module and the runtime host: the C structs in
  `src/native-host-abi.h` (`SproutHostV1`, `SproutModuleV1`, `SproutTemplateV1`, plus the
  `SPROUT_FEATURE_*` capability bits), and, in practice, the generation the module was built
  against. Every stored version carries the ABI it was built for; a daemon activates the
  versions tagged for its ABI (`docs/operations.md` section 4). `abi_rejected` is also an
  admission verdict (see **admission**). Do not confuse it with **Landlock ABI**, the kernel
  feature level the isolation uses.

- **prelude**: the shared JavaScript runtime every app is compiled against:
  `inputs/shared-prelude.js` (generated, about 25,000 lines) plus the generated preamble,
  web classes and dispatch shim composed in `build/a21/base.ts`. It provides the Workers
  globals and bindings (fetch, KV, D1, R2, Durable Objects, Queues, …). Do not review it
  line by line; its origin is in `inputs/PROVENANCE.md`. "Prelude tier" is also a
  requalification tier (see **requal**).

- **template / dynamic template / fork template / pack-exec / directory**: the pre-loaded
  runtime the fork server holds, so forking a worker is cheap: the runtime's memory is
  shared and the app pays only for what it changes. `--dynamic-template` is the production
  mode used by `serve`. `--fork-template` (fork before app initialization), `--pack-exec`
  (same image, initialize after exec) and `--directory` (module per numbered directory) are
  **benchmark modes of the same binary**; their harnesses are kept with the private
  benchmark records.

- **slot**: one entry of the fixed-size app table (`MAX_APPS`). Every app has a slot index;
  the fork server's control channel and the per-slot token pair are keyed by it. A slot can
  be empty (an app removed before a restart leaves a free slot).

- **egress**: an app's outbound network traffic. A worker never opens its own sockets: the
  frontend resolves the name, refuses private and host addresses (and port 25), connects,
  and passes the open socket to the worker (`A3`, `src/egress-limit.h`,
  `inputs/egress-policy.h`). A service binding is the same handoff between two apps.

- **admission**: two related checks:
  1. **Host admission**: the frontend refusing a request or a background delivery when the
     app is over its queue, suspended, or its storage shard is not served (`MAX_QUEUED`,
     `storage_refuses`).
  2. **Build admission**: compiling an app against the frozen generation and checking it
     does not change shared runtime code. Verdicts: `admitted`, `abi_rejected` (it
     recompiles shared units differently, and the checker names them), `compile_failed`.
     The checker is `build/admission-check.ts`; its cache is keyed by the **admissionKey**
     in `~/.cache/sproutd/admission/KEY`.

- **requal / requalify**: the qualification run (outside this repository) that decides whether
  a new generation is promoted. Tiers, by what changed: **host** (only `src/`: relink the
  host), **narrow** (a runtime patch: smokes, probes, b10/b10-real and a corpus sample, plus
  the app-code identity check), **prelude** (the prelude or the CLI wrapper: narrow plus
  the full corpus, A5 and the parity gate), **porffor** (a Porffor upgrade: everything).
  Every count is compared with `test/requal-expected.json`.

- **A5**: the requal step that builds the Cloudflare example apps with the CLI as an
  outside user would, then admits them. Reported as admitted/refused, for example
  `A5 49/3`.

- **probes / b10 / b10-real**: tiny programs used to watch which apps a new Porffor admits.
  **analysis-probes** target one compiler analysis each; **globals-probes** are one program
  per runtime global. `b10` is a synthetic corpus of small programs
  (`test/corpus/b10-specs.json`); `b10-real` is the real-app corpus
  (`test/corpus/b10-real-specs.json`). A triple such as `6/3/0` is admitted /
  rejected-by-ABI / compile-failed.

- **gate**: a check that holds something until it is durable or proven. The **storage
  gate** (design 029, storage `S3`) holds a worker's replies, WebSocket messages and
  outbound calls until the store confirms the commits are durable on two replicas (or in an
  R2 bundle). The **parity gate** (plan 004, `test/parity-gate.ts`) compares the runtime
  against workerd. A **promotion gate** is a benchmark number requal must not regress.

- **store / shard / read lease**: the separate storage host process (moved out of this
  repository) that replicates an app's D1/DO/store writes. An app belongs to a **shard**
  (by account, design 051 `Q13`; `src/shard.h`). The store tells the host which shards it
  currently leads with a lease line (`S shard 1 <deadline_ms>`, storage `S4`/`S5`); a host
  that does not serve the shard refuses gated requests and internal deliveries (`S11`).

- **capture / LTX / spool / baseline pass / marker**: the optional storage capture. The
  runtime writes committed D1 changes as LTX files into a **spool** (`STATE/ID.ltx`), which
  the storage host ships elsewhere. The **baseline pass** (`S12`, design 059) snapshots the
  databases that existed before capture started; when the store confirms it, the host writes
  a **marker** (`.capture-baseline`) so a reseed can tell a captured database from an
  untouched one. **Owner lock** is the per-app lock that keeps one worker at a time on an
  app that owns storage (`owner-lock on`).

- **copies**: several workers for one busy app (design 048), configured in
  `CONFIG.d/NAME.copies`. An older generation does not read that file, which is what makes
  the feature rollback-safe.

- **split / gradual deploy / canary**: `split ID VID PERCENT` routes a percentage of an
  app's requests to a stored version, as a second worker of the same app. A client sending
  `Cloudflare-Workers-Version-Key` always gets the same version for the same key.

- **deploy / version / rollback / blue-green**: a deploy stores a new version and swaps it
  in without dropping a request: the new worker loads beside the old one and takes over
  between requests; a failed load keeps the old one. `rollback` returns to an earlier stored
  version. Version ids are the first 16 hex digits of the module's SHA-256 (`P3`).

- **drain / handover**: on SIGTERM the daemon **drains**: in-flight requests, streams and
  `waitUntil` work finish, up to `drain-ms`, then the process exits (`D-4`). A **generation
  swap** starts the new daemon with `--handover-required`; it inherits the listening sockets
  from the old one and the old one drains and exits (plan 002/002b).

- **stage** (two unrelated meanings): (1) `native-host stage /STATE ID /MODULE ABI
  [/SECRETS|-]`: store a module as a version tagged for a *future* ABI without a running
  daemon, so a generation swap drops no request (plan 002). (2) "Stage A/B", "stage 1b",
  "stage 2" are project or design phases (for example stage 1b of design 048, stage 2 of
  storage routing); the context says which.

- **secrets**: an app's environment. A directory can carry `secrets.env` (the daemon's
  `NAME=VALUE` format); `serve` merges it with `.dev.vars` and the app's vars into one 0600
  file, which the daemon reads for the worker (`B11`).

- **sandbox / provider / isolation / pin**: the per-worker isolation sits behind
  `src/sandbox-provider.h`, a C ABI table of hooks (version 1). Two providers exist: the hardened one (outside this repository, compiled in by a build
  that has its header: per-app uid, Landlock, seccomp, cgroup,
  disk quota) and the open one (`src/sandbox-open.h`: rlimits only, reported as
  `shared-uid`). The **isolation pin** (`isolation full`, design 041) makes a host that
  cannot provide every layer refuse to start.

- **assets**: static files served by the frontend from an app's assets directory, bypassing
  the worker, with their own path rules (`src/assets-serve.h`).

- **stats / stats epoch**: per-app counters exposed on the admin socket (plan 019). The
  `stats_epoch` and `stats_rev` values keep a caller's `stats * SINCE` from believing the
  new daemon's counters are the old one's after a restart.

- **compatibility date**: the date in an app's `wrangler.jsonc` that selects runtime
  behaviour. It is compiled into the module (for example `2026-10-27` for streamed request
  bodies, `2026-10-30` for WebSockets). `B20`.

- **trigger / background work**: `scheduled()` (cron), `queue()` consumers, Durable Object
  alarms and `waitUntil`. The daemon starts a reaped app to deliver them. `B22`.

- **hibernation**: a Durable Object's WebSocket sockets keep the app addressable while the
  worker is reaped; a message or close wakes it (plan 018, `docs/websockets.md`).

---

## Numbered studies

These documents are not part of this repository. The summary is what the citing code and
docs say about them.

| Reference | What it is, as the code cites it | Where it is cited |
|---|---|---|
| **design 02** | A worker serving several requests at once: interleaved requests must not leak into each other, and the collector does not run after every reply | `src/a21/native-host-bridge.c`, the qualification run |
| **design 11** | Put the prelude in the host and compile only the app's own units, instead of packing the whole runtime into every app | the archived alpha 23 notes |
| **design 023** | "Deploy without dropping requests": what one app's redeploy does to the requests around it (queueing, the drain window, a failed version) | `docs/operations.md`, `test/deploy-drain-smoke.ts` |
| **design 029** | Storage replication and capture: the acknowledgement gate, the read lease, the spool, and the host side of each | `src/native-host.cpp`, `docs/bindings.md`, `test/storage-s*-smoke.ts` |
| **design 030** | CPU limits: `cpu.max` per worker cgroup, the host's `cpu.weight`, the rolling budget | `src/native-host.cpp`, `test/cpu-limits-smoke.ts`, the hardened provider (outside this repository) |
| **design 039** | Outbound connection rules (A3): every port but 25, never the host's own addresses, a connection rate limit (no byte count) | `src/egress-limit.h`, `src/native-host.cpp` |
| **design 041** | The isolation pin: what the host gives its workers, probed at start, and `isolation full` refusing a host that lacks a layer | `src/isolation.h`, `docs/operations.md` |
| **design 048** | Copies of a busy app: several workers for one app, with a nested cgroup layout and a primary/extra distinction | `src/app-copies.h`, `src/sandbox-provider.h` |
| **design 051** | Sharding: the shard key is the account, and apps are not the shard key (`Q13`, decided 2026-11-30) | `src/shard.h`, `test/shard-test.cpp` |
| **design 059** | The storage gate protocol 2: `V 2`, then `S shard 1 <deadline_ms>`, and the `S12` baseline pass | `src/gate-client.h`, `src/native-host.cpp` |
| **plan 001** | The memory model: hand the collector a share of the app's `memory.max` and keep the nursery under it | `src/a21/native-host-bridge.c`, `src/native-host.cpp` |
| **plan 002 / 002b** | The generation swap: stage the next ABI, start by handover, no 503 (002b is the hosted side) | `src/native-host.cpp`, `docs/operations.md`, `test/genswap-smoke.ts` |
| **plan 004** | The runtime parity gate: the conformance apps built as modules and as standalone executables, then compared | the qualification run, `test/parity-gate.ts` |
| **plan 013 / 013a** | Storage stage 1: what the host gives a worker for storage (spool, owner lock, group commit) | the hardened provider (outside this repository), `src/native-host.cpp` |
| **plan 016** | A trigger pool (not built) | `docs/bindings.md` |
| **plan 018** | Durable Object eviction and hibernation, with gate profiles `E1`–`E10` | `docs/websockets.md`, `test/do-evict-soak.ts`, `test/do-ab.ts` |
| **plan 019** | Per-app counters (`stats`) | `src/app-stats.h`, `docs/operations.md` |
| **plan 022** | "The hop": bundling frontend/worker frames, fewer clock syscalls, and the long-term split of the host | `src/native-host.cpp` |

---

## Reviews and their finding codes

A review is named by a number and its findings by a short code; the codes are local to that
review and collide with the roadmap letters (for example `B2`). They appear mainly in
`src/gate-client.h`, `test/gate-client-test.cpp` and the storage docs.

| Reference | What it is |
|---|---|
| **review 029** | An early review of the storage gate; `N3` of it is cited for the baseline pass's marker rules |
| **review 089** | A review of the storage gate's `S12` baseline pass ("the gate of S12") |
| **review 091** | A review of storage capture; findings `F1`, `F4`, `F5` are cited |
| **review 093** | A later review of storage capture; findings `N1`–`N3`, `R1` and its own `S6` finding are cited |
| **the independent review of 2026-11-17** | A review of the host's side of the store gate; findings `B2`, `M3`, `M7` |

| Code | Meaning |
|---|---|
| **B2** (review 2026-11-17) | A worker's commit counter restarts at 0 in every process, so a late store answer for a dead worker could release the next worker's frames. The host now numbers positions itself (`GateClient::base`) |
| **M3** (review 2026-11-17) | The host never aged a lease: a store that stopped talking while its socket stayed open left the host serving forever. The lease now ages from the moment `S` was heard |
| **M7** (review 2026-11-17) | After an `F` the host did not ask again, so a read-mostly app could hold every later frame for the 30 s sweep. It now re-asks with backoff |
| **N1** (review 093) | A gated reply may leave at once only while the lease is *served*; a down store connection no longer counts as "not known to be gone" |
| **N2** (review 093) | The baseline pass runs inside a request and is budgeted against that request's CPU limit (`SB_CPU_LIMIT_MS`) |
| **N3** (review 093 / review 029) | Baseline marker rules: a stale marker is removed, and a reseed only removes live files of an app that has a current marker |
| **R1** (review 093) | A marker counts only when it names the epoch of the host's `capture.conf` |
| **F1** (review 091) | Only the store's confirmation proves baselines are in the log; position 0 means "nothing to confirm", not "nothing is confirmed" |
| **F4** (review 091) | The generation manifest's `capture-baseline-1` capability is derived from the artifact's exported symbol, not from grepping the host |
| **F5** (review 091) | A runtime below the capture floor is refused with its own exit status (123) and a log line that names the cause |
| **M2** (alpha 21 port) | Milestone 2: the flat layout where the runtime has the app compiled in (no shared template) |
| **M5** (review 093) | A live database no worker has opened since capture started is left alone by a reseed |

`W1`/`W2` in `test/gate-client-test.cpp` are not codes: they label two worker generations in
the test. `S6` in review 093 is *that review's* sixth finding (gate failure numbering),
unrelated to storage stage `S6` or deploy scenario `S6`.

---

## Roadmap letter codes

The meaning below is what the comments and docs that use the code say. The tracker is
private; a few codes are only ever a pointer, and are marked so.

| Code | Meaning | Where it appears |
|---|---|---|
| **A3** | Outbound connection rules: every port but 25, never the host's own addresses, a connection rate limit (no byte count) (design 039) | `src/egress-limit.h`, `src/native-host.cpp` |
| **A4** | Per-app private preallocation instead of shared page cache | the hardened provider (outside this repository), `build/sync-prelude.ts` |
| **A5** | Cloudflare-examples admission tier (see above) | the qualification run, `PARITY.md` |
| **A7** | Density target: keep at least 2× workerd's apps per GiB | `PARITY.md` |
| **A12** | One per-app trigger/edge token pair, made per slot, never one pair per daemon | `src/native-host.cpp`, `docs/operations.md`, `test/fork-server-test.cpp` |
| **B2** (roadmap) | The admin socket: deploy, replace, remove and route apps live; also the first storage-gate review finding above | `test/admin-smoke.py` |
| **B3** | Bindings on the async path (one of the B3–B5 bindings items in issue #1); a comment also cites B3 for delivering secrets over the IPC socket | `docs/bindings.md`, `PARITY.md`, `src/native-host.cpp` |
| **B4** | Storage bindings: D1, KV, R2 | `docs/bindings.md`, `PARITY.md` |
| **B5** | Service bindings and RPC between apps on one host | `docs/bindings.md`, `test/service-smoke.ts` |
| **B6** | Overloaded: **hot apps**, several workers for a busy app (`PARITY.md`), and **idle reaping** (`test/reap-smoke.ts`); "plan 013 B6" is a third, unrelated request-hop item | `PARITY.md`, `test/reap-smoke.ts`, `docs/bindings.md` |
| **B7** | Per-app CPU limit (`cpu.max`) and a rolling CPU budget | the hardened provider (outside this repository), `src/native-host.cpp`, `test/cpu-limits-smoke.ts` |
| **B9, B16** | Porffor/CPU-heavy-code performance (with `P4`, `D-5`) | `PARITY.md` |
| **B10** | The frontend hands the worker an open egress socket, checked with the runtime's own table | the hardened provider (outside this repository), `docs/bindings.md` |
| **B11** | `secrets.env` → app environment | `src/native-host.cpp`, `docs/operations.md` |
| **B12** | `--routes=FILE` hostname routing | `src/native-host.cpp` |
| **B13** | Idle-return optimization (deferred discard) | `build/a21/prepare-dynamic-template.ts` |
| **B18** | Async I/O: up to 8 requests in flight per app, interleaved on `fetch`/timers | `src/native-host-abi.h`, `PARITY.md` |
| **B19** | Streamed request/response bodies and WebSockets | `src/native-host-abi.h`, `docs/websockets.md` |
| **B20** | Compatibility dates | `PARITY.md` |
| **B21** | Logs, errors and `tail` | `src/native-host.cpp`, `PARITY.md` |
| **B22** | Background work: crons, queues, alarms, `waitUntil`; the runtime's `note` channel | `docs/bindings.md`, `src/native-host-abi.h` |
| **C1** | A crashed worker restarts on the next request, with backoff | `src/native-host.cpp`, `PARITY.md` |
| **C2** | Per-tenant egress rules (needs a control plane) | `src/native-host.cpp` |
| **C4** | Landlock signal scoping: a worker cannot signal other processes | the hardened provider and its hostile-deploy proof (both outside this repository) |
| **C5** | `memory.max` and `pids.max` cgroup limits per app | the hardened provider (outside this repository), `src/native-host.cpp` |
| **C6** | Request rate limiting (`rate ID N [BURST]`) and admin suspension | `src/native-host.cpp`, `test/abuse-smoke.ts` |
| **C7** | The security review pass (a gate) | `PARITY.md` |
| **C9** | Fuzzing the frontend's untrusted inputs | `test/fuzz-smoke.ts` |
| **D-4** | Config reload on SIGHUP, drain on SIGTERM, restart without refusing connections | `src/native-host.cpp`, `build/a21/build-native-host.ts` |
| **D-5** | CPU-heavy performance (with `P4`, `B9`, `B16`) | `PARITY.md` |
| **E2** | External security review (a gate) | `PARITY.md` |
| **Q13** | Design 051 decision: the shard key is the account, and apps are not the shard key | `src/shard.h` |
| **W2** | Web-API conformance score against workerd (`206/208`) | `PARITY.md` |
| **P1–P4** | Parity phases in `PARITY.md`: P1 real apps run, P2 API parity, P3 platform parity (versions, gradual deploy, rollback), P4 performance | `PARITY.md`, `docs/operations.md` |
| **P2, P6, P7, P14** | Toolchain/compiler passes in the a21 chain (note: **P2 is overloaded** with the parity phase) | `build/a21/*`, `test/probe-units.ts` |
| **E1–E10** | Plan 018 (Durable Object eviction) gate profiles | `test/do-evict-soak.ts`, `test/do-ab.ts` |

**Not stable shorthand in this repository:** `A1`, `A2`, `A6`, `A9`, `B1`, `C0`, `C3`, `O0`–`O3`,
`T0`–`T3`, `V2`/`V4`/`V6`, `X11`, `Z0` are mostly local variable names, compiler flags, probe
labels or URL-encoding fragments (`C0`, `C3`) in tests, not references a reader needs. `A2` as
"carve out the open API" appears only in the private release checklist, not in this tree.

**Marked unknown:** the expansions of `A1`, `A6` and `A9` are not recoverable from this
tree (they occur nowhere outside the private roadmap). `G19` is a benchmark payload label in
`test/requal-expected.json` and `docs/bindings.md`; what the letters stand for is not
recorded here.

---

## The `S` codes

`S` is reused by several unrelated numberings. Read the words around it: "storage S3",
"scenario S2", "review 093's S6". Codes written as "027 Sn" are internal work items and are
not listed here.

### Storage stages (design 029 / design 059)

| Code | Meaning |
|---|---|
| **S1** | What the host gives a worker for storage (spool, owner lock), dark until configured; `S1b` is group commit for strict D1 writes |
| **S2** | Storage stage 2: routing, which split needs (a split of an app that owns storage is refused until then) |
| **S3** | The acknowledgement gate: replies, WebSocket messages and outbound calls of a gated app wait until the store confirms the commits are durable |
| **S4** | The read lease: a host serves a gated app only for the shards the store says it leads |
| **S5** | Gate protocol 2: the store's lease carries a deadline (`S shard 1 <deadline_ms>`), counted on the same monotonic clock |
| **S6** | The host role against the real host: the admin socket, the lease lines and the worker's gate |
| **S12** | The baseline pass and its marker: snapshot the databases that predate capture so a reseed can remove only what was captured; `S12c` is the review-093 fix round |
| **S12c** | The capture-on blockers fixed after review 093 (pacing, CPU budget, stale markers) |

### Deploy scenarios (the 023 measurements, now `test/deploy-drain-smoke.ts`)

| Code | Meaning |
|---|---|
| **S1** | Fast requests across a redeploy: none fails, the deploy answers in milliseconds |
| **S2** | A slow request in flight holds the new version's requests, at most the wall and until half the queue waits |
| **S3** | A streamed response (SSE) open at the deploy |
| **S4** | A cron delivery still running at the swap is cut when the swap cannot wait, with a log line |
| **S5** | The same for a queue delivery |
| **S6** | WebSockets close with 1012 at the swap and reconnect to the new version |
| **S7c** | Background work (`waitUntil`/object loop) and the old worker's lifetime at the swap |
| **S8** | A version that fails its first requests is rolled back by the daemon |
| **S9** | A secrets-only deploy is not put on probation |
| **S10** | A rollback to a version whose secrets file is gone is refused |
| **S11** | Activation at boot keeps the app's current secrets when a staged version's secrets file is gone |

---

## Known simplifications (`ponytail:`)

`ponytail:` marks a comment about a deliberate, current simplification or a known
limitation that someone should revisit later. It is the author's "known shortcut" annotation.
Examples: per-request budgets polled every 100 ms until a control plane exists
(`src/native-host.cpp`), one egress policy for every app (`src/native-host.cpp`), an
x86-64 denylist seccomp filter (the hardened provider). Some of the notes are
security-relevant: they name places where the open or hardened model is deliberately
coarse.
