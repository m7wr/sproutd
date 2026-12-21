# Operations: logs and tail, versions and rollback, reload and restart, generation swap

What the daemon does while it runs, beyond serving requests: where an app's log goes and
how to follow it, how a deploy is stored and rolled back, how a config reload and a
restart behave, how a runtime generation is swapped without dropping a request, and the
budgets a request runs under.

The verbs live on the daemon's admin socket, one `ok ...` or `error ...` line each, JSON
inline. `sproutd serve`'s operator API ([section 6](#6-open-mode-sproutd-serve-as-a-normal-user))
exposes the operations an operator needs; the rest drive the daemon from a script or a
control plane.

## 1. Logs and tail

Each worker's stdout and stderr are a pipe to the frontend, which writes `STATE/ID.log` (0600, outside the state
directory) and rotates it by rename to `ID.log.1` past `log-max` (8 MiB), and `logs ID [N]` returns the last
lines. A live stream, request outcomes, crash reasons in the app's own log, and a
time limit are below.

- **`tail ID [ID...]`** (or `tail *`) turns the admin connection into a stream: `ok tailing N`,
  then one JSON object per line until the client closes. This is the first admin command
  with more than one reply line.
  - `{"type":"log","app":ID,"ts":MS,"message":LINE}`: lines appended to the app's log. The
    frontend reads new bytes on its 100 ms tick, only for apps someone is tailing. `ts` is the
    line's stored stamp (below), the time the host read it; the message has no stamp.
  - `{"type":"request","app":ID,"ts":MS,"event","method","url","status","outcome","ms","cpu","detail","version"}`:
    one per request or trigger the frontend finished. `event` is `fetch`, `scheduled` (a cron run) or
    `trigger` (a queue or alarm delivery, a websocket wake-up). `cpu` (milliseconds, three decimals) is
    the CPU time the runtime measured for the request, from its `x-sb-cpu-ms` reply header; it is
    absent when the runtime stamped none (a streamed or non-string body, a `Set-Cookie`, a
    compatibility date before 2026-11-02). `detail` is only on a trigger: a cron run's expression,
    `due` for a queue or alarm delivery. A reply that skips the runtime's stamp carries the app's own `x-sb-cpu-ms` through, so the host reads a value only when it is a finite, non-negative number, and holds it to the request's own time and 600 s.
  - The host removes `x-sb-cpu-ms` from the reply: the client never sees it.
  - `{"type":"exception","app":ID,"ts":MS,"message"}`: a worker that crashed, overran its
    budget or failed to load.
- **`outcome`** uses wrangler tail's names where they mean the same thing: `ok` (the worker
  answered, any status), `exception` (500 from an uncaught error), `exceededCpu`,
  `exceededWallTime`, `canceled` (the client went away). sproutd's own refusals are
  `rateLimited`, `suspended`, `unavailable` and `queueFull`.
- **Console lines are not tied to requests.** Up to 8 requests interleave in one worker, and
  the worker writes its own fd, so the host can't tell which request logged a line.
  wrangler groups `logs[]` per event. Doing that would need the runtime to tag console
  output with the request id, a runtime change for later.
- **Cost.** Request *events* (method, URL) are built only while a tail is attached or `request-log` is on. The
  per-app *counters* below are always on.
- **`request-log on`** (config, default off) also appends one line per request to the
  app's log, `sproutd: request METHOD URL STATUS OUTCOME MSms [cpu=MS] event=KIND [detail="CRON"]`
  (`cpu` and `detail` as in the request event above; a reader takes the optional fields or skips them). It is off by default, like Workers Logs
  (`observability.enabled`).
- **A stamp on every stored line.** The host starts each line it stores in an app's log with
  `@<epoch ms> ` (13 digits: the time it read the line from the worker's pipe, or wrote it itself),
  for example `@1795452909448 sproutd: request GET http://a.localhost/ 200 ok 5.2ms cpu=0.412 event=fetch`.
  That is what lets a reader answer a time range over the stored history. A file written by an
  older host has lines without the stamp, and a line that a read of the pipe cut in two is stamped once
  (the rest continues it), so a reader takes lines with and without. The admin verb `logs ID [N]`
  returns the stored lines as they are, stamp included; `tail` strips it
  into `ts`. A worker that ends mid-line gets a newline appended so the next line does not join it. Whether the next chunk continues a line is taken from what was written to the file, so a refused or partial append cannot leave an unstamped line start; an app line that itself begins with `@`, 13 digits and a space is stored with a backslash in front of it. The
  stamp is 15 bytes a line and counts against `log-max` like the rest.
- **A time window.** `logs ID [N] since MS [until MS] [skip K]` reads only a window
  and not the last 1,000 lines: the newest lines whose stamp is at or after `since` (and at or before `until`), at most `N`
  (1 to 1,000, default 1,000) and about 1 MiB of text a page, **oldest first**, as an object
  `{"lines":[...],"more":false}`. When the window holds more than a page, `more` is true with the cursor of the
  next older page, `"until":MS,"skip":K`: send them back (with the same `since`) for the next page. `skip` is how
  many lines with exactly that millisecond were already given, so a millisecond that straddles two pages is
  neither repeated nor cut. A line with no stamp (an older host's, or the rest of a line a read cut) takes the
  stamp of the line before it; the lines before the first stamp have none, so any `since` of 0 or more leaves
  them out. It reads from the end of the log (256 KiB first, four times more while the page or `since` is not reached) and never more than one and a half `log-max` (12 MiB by default) in all, so a page costs what it covers; a window that needs more than that is cut at the cap. Without `since`, `until` and `skip` the verb is
  unchanged (the last `N` lines as a plain array, default 100). A caller that wants the same window
  over the network reads it through the operator API, or drives the admin socket directly.
- **Retention.** `log-max BYTES` stays (default 8 MiB, at most about twice that per app, a hard cap). The
  new **`log-max-age DAYS`** (default 7, Workers Logs' paid retention; Free keeps 3) rotates
  the log every half of that and deletes a rotated part older than half, so no line
  outlives the limit. `0` turns the time limit off.
- **Daemon lines.** sproutd's lines about an app (crash, budget, load failure) also go to that
  app's log, prefixed `sproutd:`, as cron failures already do.

### Counters: `stats`

Always on, per app, cumulative since the daemon started: requests by status class (and `no status` for a client that left before an
answer) and by outcome, a response time histogram (upper bounds 0.5, 1, 2, 5, 10, 25, 50, 100, 250, 500 ms, 1, 2.5, 5, 10 s, and above), a CPU time histogram of the requests the runtime stamped a CPU time on (`rcpu`, the same buckets, and its sum `rcpu_us`; logs step 2, fed by `x-sb-cpu-ms`, so a request with no stamp is in neither),
triggers by kind (scheduled, other) and result, wakes with a wake time histogram, sleeps, worker crashes, and, on a host with cgroup
accounting, the worker's memory (current, peak), CPU microseconds and `oom_kill`, read once a second while it is awake (at most 32 apps per 100 ms tick)
and once more as the worker goes. The last 20 uncaught exceptions and worker stops, and the last 20 trigger runs, are kept in a ring.
The cost on the request path is a few integer increments (no allocation, no string); `app-stats.h` documents the array orders, which are
a contract with the readers (add at the end, never reorder).

- **`stats ID`** and **`stats * [SINCE]`** reply `ok {"epoch":E,"rev":R,"apps":[{"id","inst","state","c":{...},"mem","pk","lim","next","ev":{...}}]}`.
  `epoch` changes on every daemon start; `inst` is the app's slot (a removed and redeployed app gets a new one, and its counters start at
  zero); `rev` is a daemon-wide revision, and `stats * SINCE` returns only the apps that changed after it, so a caller that polls
  with the last `rev` sees nothing for the idle ones. An app that was never touched is never returned.
- Response time is measured from the request's arrival to the app's response head (a streamed body is not included).
- A canary's requests are counted on its primary app.

### Durable Object limits and counters

Apps at compatibility date 2026-11-21 or later evict idle Durable Objects (`docs/bindings.md`). Three keys of `limits`
tune it per app; the worker gets them as environment at its next start, like `memory-mb`:

- `limits ID do-idle-ms N`: how long an object sits idle before it leaves memory, 100 to 600000, default 10000. **0** turns
  idle eviction off (the cap still applies).
- `limits ID objects N`: most objects in memory at once in the worker, 1 to 100000. Default 16 per MiB of `memory-mb`
  (512 at 32 MiB), at least 64, at most 4096.
- `limits ID do-wait-ms N`: how long an object's first event waits for a slot at the cap before it fails alone with an
  `overloaded` error, 10 to 600000, default 5000.

They appear in `limits ID` replies and in the saved config only when set. **`objects ID`** prints the counters the app's
worker last reported (at most once a second, only when they changed): `ok ID objects_awake=N objects_pinned=N do_sql_open=N
evicted_idle=N evicted_cap=N evicted_abort=N waits=N wait_ms_max=N overloaded=N zombie_calls=N wake_us=LAST,MAX`, or `-` before the
first report. The counters' names are additive-only.

## 2. Versions, rollback, gradual deploy

- **Version store.** A deploy copies the module into `STATE/ID.versions/VID.so`. VID is the
  first 16 hex digits of the module's sha256, so the same module deployed again is the same
  version. The copy is made before the worker loads, and the worker loads the copy, so
  overwriting `/opt/sproutd/apps/blog.so` can't change a running or
  stored version. The directory is 0711 and modules are 0644.
- **History.** `STATE/ID.versions/index` holds one line per uploaded version, oldest first:
  `VID UPLOADED_MS SECRETS|- ABI|- [rolledbackMS]` (ABI: the generation the module was built for, section 4; a
  line of three fields, from before tags, reads as `-`; the last field only when the daemon rolled the version back, below). A deploy of the same module and secrets as the newest adds
  nothing. The active version is the one the app runs (recorded in `STATE/.sproutd/apps`),
  which after a rollback is not the newest.
- **Page cache.** A stored module is dropped from the page cache (`posix_fadvise` DONTNEED) once it is written and synced, and at start for every stored module,
  so ten versions of an app do not hold ten copies of it in memory. The kernel keeps the pages a worker has mapped; the rest is read from disk when a worker first uses it.
- **Pruning.** `versions-keep N` (config) keeps the newest N distinct versions and deletes
  older modules, never one in use.
  - **Default: 10.** Cloudflare keeps 100. A module is about 410 KiB, so 100
    versions of 1,000 apps is about 41 GiB; 10 is about 4 GiB.
- **Commands.**
  - `versions ID` returns `ok [{"id":VID,"uploadedAt":MS,"secrets":PATH|null,"abi":HEX8|null,"active":BOOL,"percent":N,"rolledBackAt":MS|null}, ...]`, newest first.
    `abi` is the 8-hex tag: the first 8 hex digits of the generation's 64-hex app ABI (`manifest.json` `"abi"`), never the build id.
  - `rollback ID [VID]` returns `ok rolled back ID to VID`. It redeploys the stored module
    through the normal blue/green path, so no request is dropped. With no VID it goes to the
    version before the active one, like `wrangler rollback`.
- **A redeploy under traffic.** The new worker loads beside the old one; if it cannot load, nothing changes (`error rejected;
  previous worker retained`). An idle app swaps at once; a busy one swaps between requests, and until then new requests wait in the app's queue.
  - **The hold is capped at 30 s** (`DEPLOY_DRAIN`, the request wall's default, not configurable yet), and it ends early once 512 requests wait
    (half the queue's 1,024). The old worker's work still running then is cut: a request answers `503 app restarting`, a cron, queue delivery
    or alarm is cut with a line in the app's log (`deploy: cut a trigger run (...)`; the schedule is its retry), and open streams close. What
    waited in the queue is not refused: it goes to the new worker. At 100 requests a second a 25 s request used to fill the queue (1,376 of
    2,401 requests got `503 app queue full`); now the swap comes after about 5 s. The `deploy` reply comes after the swap, so a caller's
    timeout must be longer than 30 s (a caller should allow 45 s).
  - **A worker that fails while a replacement waits** (a request over its wall, a crash) fails only its own in-flight requests. The queue goes
    to the replacement; it used to answer `503 app unavailable` to every request that waited (581 of 581 in the measurement).
  - **An app that owns storage** (a Durable Object the runtime has reported, alarms included, or capture) does not keep the old
    worker's background work running beside the new one: the old worker ends with the swap, and the log says so. Other apps keep the old
    worker for its `waitUntil` work, at most 30 s.
  - **Probation and automatic rollback.** After a `deploy` (not after a `rollback`) of an app that has an earlier stored version, the daemon
    counts the first 20 requests, within 60 s. A failure is a worker failure (crash, wall, CPU, memory, a failed start), a 5xx the app answered
    (an uncaught exception is one), or a refusal while the worker restarts; 4xx are not failures, and cron, queue and alarm deliveries are not
    counted (a poison message is not a bad release). It trips on 3 failures among the first 5 requests, or on more than half of the first 20.
    A trip rolls back to the newest earlier version that was not itself rolled back, cutting the bad worker's work at once (about 100 ms after
    the trip, 2 to 5 ms for the swap), writes a line in the app's log, and marks the bad version: `rolledbackMS` as the fifth field of its
    index line, `"rolledBackAt"` in `versions`. A rolled-back version is not the default target of `rollback`, a deployment tool
    driven through the admin socket does not deploy it again, and deploying that module by hand clears the mark. A quiet app that throws on its
    first three requests trips too, wherever they fall in the minute. The admin verb `deploy-status` reports, for each app, whether the version that serves is still on probation and the last version the daemon rolled back, when and why (`rolledBackVersion`, `rolledBackAt`, `rolledBackReason`; kept in memory until a deploy of another version replaces them): `sproutd serve` shows it on `GET /apps` (section 6).
    A `deploy` of the module that already serves, with other secrets (a secret set, rotated or deleted), is not on probation: its only rollback target would be the same code
    with the old secrets, which would serve a deleted secret again and mark the new secrets bad for good. A failing secrets-only deploy stays up; deploy the right secrets.
- **Gradual deploy (if cheap).** `split ID VID PERCENT` sends PERCENT of requests to stored
  version VID and the rest to the active one. It answers `ok split ID VID PERCENT`.
  - `split ID off` ends the split.
  - A `deploy` or `rollback` ends it too.
  - At 100% the split is promoted: VID becomes the active version.
  - Each request picks a version at random, as Cloudflare does. The
    `Cloudflare-Workers-Version-Key` header gives version affinity: requests carrying the
    same key always pick the same version.
  - The canary is a second worker of the same app. It has the same state directory, user,
    secrets and limits, its own worker slot, and is reaped on its own. Crons, queues and
    alarms stay with the active version, which is simpler than Cloudflare (which splits
    them too).
  - `versions` shows each version's `percent`, and tail `request` events carry the `version`
    that served. `list` is unchanged.
  - `split ID VID 100` is `rollback ID VID`. A split survives a restart; its canary then
    starts asleep.

## 3. Config reload and graceful restart

- **`SIGHUP` re-reads the config** and applies the difference.
  - Apps that are new, have a changed module or secrets, or were removed from the config get
    deploy or remove through the same blue/green path.
  - Changes to hosts, limits, rate, `log-max`, `log-max-age`, `log-rate`, `request-log`,
    `versions-keep` and `reap-ms` apply in place.
  - What a running daemon can't change (`runtime`, `state`, `port`, `admin`, the provider's
    rlimits) is reported on stderr and left as it was.
  - A config that doesn't parse changes nothing.
  - **Precedence between config and admin.** Apps added through the admin socket and not
    named in the config are left alone. An app named in both follows whichever changed
    last.
- **Admin changes survive a restart.** sproutd records the apps it serves in
  `STATE/.sproutd/apps`: module, slot, secrets, hosts, limits, rate,
  suspension and triggers. It rewrites the file atomically on the next tick after a change.
  Beside it, `STATE/.sproutd/config` holds the config's apps as last applied. At start
  sproutd takes the saved apps and applies the config's changes since then (the same diff
  as SIGHUP), so an app deployed or rolled back through the admin socket comes back, and
  an app whose config lines changed while sproutd was down follows the config. Before this,
  a restart lost every admin-deployed app.
- **Graceful stop on `SIGTERM`.**
  - The daemon closes its listeners and the admin socket at once, stops waking apps for
    triggers, answers what is queued and in flight, then exits.
  - It waits at most `drain-ms` (default 30,000: workerd's `waitUntil` grace).
    Open streams are cut at the end of the drain.
  - A second SIGTERM exits at once.
- **Restart without dropping a connection.** A restart is "start the new daemon on the same
  config, wait for its `{"port":...}` line, then SIGTERM the old one".
  - **How the listeners move.** Before it takes the admin path, a starting daemon connects to
    the one that holds it and sends `handover [PORT]`. The old daemon replies `ok handover PORT
    HOST...` and passes its open listening sockets in the same message (SCM_RIGHTS), then
    drains as if it had been sent SIGTERM. The new daemon listens on those very sockets (the
    host build patches uSockets' `bsd_create_listen_socket` to take an inherited fd), so there
    is one accept queue, never two, and a connection already queued on it is accepted by the new
    daemon. A daemon without an old one to ask (no admin socket, nothing listening, an older
    sproutd, a different port) binds its own socket as before.
  - **Why not SO_REUSEPORT alone.** Until 2026-10-29 the restart overlapped two listeners on
    the same port. Closing a listener with `close()` resets every connection that is complete
    in its accept queue and every handshake still in flight, unless `net.ipv4.tcp_migrate_req=1`
    (Linux 5.14+, a root sysctl; it is 0 on many hosts). Under steady traffic that was about one
    request in 3,000 (`ConnectionResetError`, `RemoteDisconnected`) per restart. The listener
    can not be emptied first: nothing stops the kernel from queueing one more connection between
    the last `accept()` and the `close()`. Sharing the socket removes the window.
  - **Idle connections.** While a daemon drains, each response says `Connection: close`, so
    a client's pool does not reuse a connection the daemon is about to drop. (A response that
    is streamed already sent its headers and keeps the connection until it ends.)
  - **App reloads** (`deploy`, `rollback`, SIGHUP) were never the problem: a busy app swaps
    between requests and a new worker answers from its first one.
  - `test/ops-smoke.ts` checks the restart once under steady traffic; `test/reload-stress.ts`
    runs continuous load (fresh and keep-alive clients) across 50 restarts and 50 app reloads.
  - The binary or runtime can change across a restart, unlike with SIGHUP.
- **Memory during the overlap.** Both daemons hold workers while the old one drains. With
  `boot lazy` (config) the new daemon starts every app asleep and wakes it on its first
  request, so 1,000 apps don't double at once.
  - Without it, boot spawns every worker, as today.
  - A lazy app's crons come from `STATE/.sproutd/apps`, which records them when a worker
    reports them, so a cron still runs after a lazy restart without waiting for a request.
    An app that consumes queues or alarms is woken once at start to deliver what is due.

## 4. Generation swap: staging the next ABI and starting by handover

**The problem it removes.** A generation swap used to answer `503 app restarting` for about 60 s per app (61 s measured, then
1 to 5 s when the next modules were pushed the instant the installer finished, 78 to 204 s for apps whose module could not be
prebuilt). The new daemon restored each app with the module it had; that module was built for the old ABI, its worker aborted
at init (`app ABI rejected`), and the app stayed unavailable until a rebuilt module was applied. The window grew with the
build time and the number of apps. Now the daemon keeps the next generation's module beside the live one and chooses by ABI
when it starts.

- **The daemon knows its ABI.** The `abi HEX` config line (8 to 64 hex), else `abi` in `RUNTIME/../manifest.json` (the
  generation's manifest, one level above the `runtime` directory the config names). The first 8 hex digits are the tag
  everywhere (the generation ABI). Neither present: the ABI is unknown and everything below is
  off, as before. It is on the start line (`{"port":...,"abi":"3b9a2392"}`), in `abi` (admin verb: `ok abi 3b9a2392` or
  `ok abi unknown`) and on stderr at boot. `list` is unchanged (its parsers match `ok N`).
- **App ABI and build id (design 069).** The generation manifest keeps the literal key `"abi"` as the 64-hex **app ABI**
  (what app code depends on: Porffor series and `porf.h`, shared symbol declarations and calling convention, builtin index
  table, `app-0/interface.json`, the `SproutAppV1` layout and its layout contract version). It adds `"buildId"` (64 hex:
  prelude, shared C files and shared data/static ranges, common bases, common function count/list and ranges) and
  `"layoutContract"` (the `SproutAppV1` layout contract version). The host, versions index, admin `abi`, staging and rollback,
  the Rust agent's `host_abi`/`module_variants`/`secrets_to_keep` and the Cloud's artifact tags use the first 8 hex of
  `"abi"` only. `buildId` is provenance: never compared against modules, never a tag, never part of staging, pruning,
  rollback or split decisions; it is read only by kit/build checks and reported by `genswap-smoke`. A host from before
  design 069 still finds `"abi"` in a new manifest; a new host on an old manifest without `buildId`/`layoutContract` treats
  them as unknown. Modules from a different app ABI are still rejected at worker init (`app ABI rejected`). The first 069
  generation changes `SproutAppV1` and the interface, so it is one last forced recompile; a later release that changes only
  the build id keeps the app ABI and serves stored modules unchanged once the old-module gate passes.
- **Frozen Cloud and local toolchains.** Cloud builders frozen on Bun 1.4.5 and packages `0445b7f` cannot compile modules
  for a new app ABI until an owner-gated Cloud toolchain update; Cloud is unchanged by this release, so plan rollback or a
  later Cloud pin for any generation move. For local builds, `scripts/sproutd` keys its build cache and kit cache on the
  kit's app ABI and compiler/driver identity (`docs/kit.md`), so a build-id-only kit release reuses compiled apps, while a
  matching kit/CLI toolchain is still needed to compile for a new app ABI.
- **Stage.** `deploy ID /MODULE [/SECRETS] [abi=HEX]`. With an `abi=` that differs from the daemon's, the module is stored as a
  version tagged with it, no worker starts, and the reply is `ok staged VID abi=X`; the app keeps serving its active version and
  its triggers are untouched. The app must exist (deploy it for this generation first) and `versions-keep` must not be 0. With
  a matching or no `abi=`, `deploy` is what it was, and the new version is tagged with the daemon's ABI when known.
  `rollback` and `split` refuse a version tagged for another ABI (`error version VID is for abi X, this daemon runs Y`); the
  default rollback target skips them.
- **Stage without a daemon that knows tags.** The daemon that is running at the first swap onto this feature has no `abi=`.
  `native-host stage /STATE ID /MODULE ABI [/SECRETS|-]` (run with the *new* binary, as the user that owns STATE) writes the same tagged version into `STATE/ID.versions` offline; SECRETS defaults to the app's current secrets file
  (`STATE/.sproutd/apps`). The old daemon ignores the fourth index field, and prints nothing about it. **Do not let the old daemon
  deploy, roll back or reload an app between the stage and the handover**: its index rewrite does not know tags and drops them
  (the new daemon then finds nothing to activate and the app answers 503 as before; it says so on stderr). Stage last, hand over
  at once.
- **Activation at boot.** After `STATE/.sproutd/apps` is restored and before any worker, request, cron, queue delivery or alarm can
  exist (the specs are fixed in the config load, ahead of the fork server), each app whose active version's tag is not the
  daemon's ABI switches to the newest stored version tagged with it, keeping the app's hosts, limits, capture, services and
  suspension; secrets are the version's own, as for `rollback`. A version of unknown tag counts as another ABI (a store from before tags
  can be activated into, never out of). An app with no such version is left alone and logged once on stderr:
  `app ID has no version for abi X` (its worker is rejected and it answers 503 `app restarting`, as before). The summary line
  `abi X: N apps activated into it, M with no version for it, T ms in activation` closes the pass. A split from before the restart
  ends if its canary is for another ABI.
- **Retention.** `versions-keep` never deletes the newest version of each of up to two other ABIs (the staged payload of the
  next swap, the rollback of the last one), even beyond N, while the daemon's ABI is known. These ABIs are app ABI tags:
  two releases with the same app ABI and different build ids share one tag, so a build-id-only release stages and activates
  the same stored version, and its rollback target is the previous version of the same app ABI.
- **The swap.** (1) Stage every app's module for the next ABI (`deploy ... abi=NEXT`, or `native-host stage` for a daemon without
  tags). (2) Start the new daemon on the same config and state with the next generation's runtime (`handover` takes the
  listeners, section 3); it activates, wakes apps lazily (`boot lazy`) or starts them (eager), then serves. (3) The old daemon
  drains and exits. A swap back is the same with the previous generation: its tagged versions are still stored (rollback).
- **What is measured** (`test/genswap-smoke.ts A_GENERATION B_GENERATION HELLO_A.so HELLO_B.so [--apps N] [--app ID=A.so,B.so]...
  [--stage offline] [--cgroup]`; 50 requests a second, half on fresh connections, half keep-alive, across the swap and the swap back; two
  real generations, lazy boot):
  - 1 app, ten runs in a row: 0 responses other than the one expected and 0 connection errors in all 20 swaps (about 590 requests each),
    p99 2 to 3 ms, worst 5 ms; the new daemon prints its start line 7 to 8 ms after it starts.
  - 53 apps (50 `hello` plus three real apps) and 200 apps: 0 and 0 across the swap and back
    (about 1,000 and 1,950 requests each way); worst response 8 ms (30 ms once at 200 apps: a cold wake); activation of 53 apps took
    0.2 ms, of 200 apps 0.9 ms (it reads each app's index, nothing else); with `cgroup on` and one delegated scope per daemon (53 apps) the same.
  - The swap onto the first tag-aware daemon, from a daemon with no tags, staged with `native-host stage`: 0 and 0 for 53 and 200 apps.
  - Without staging, the same sequence answers 503 `app restarting` for every app that wakes after the handover (about 70% of requests in a 20 s run):
    the test sees the problem. Eager boot (without `boot lazy`) was not measured.
- **Not carried over.** Hibernated WebSockets are closed with 1012 on any worker change, a generation swap included
  (`docs/websockets.md`); nothing here tries to move them. Two daemons overlap during the drain (section 3, memory), and an
  app with Durable Object or capture state has two worker processes on one store for that time; storage replication owns that.
- **What stays outside the daemon.** Which module is built for the next ABI, from what source, and that it is staged for
  every app before the new daemon starts. The daemon only picks by tag; the worker's own ABI
  check stays the last line of defence.

## 5. Request budgets: CPU and wall time

Two budgets bound one request, and they run under every provider. A worker that goes past one is
stopped; the requests in flight on it answer `503` and carry the outcome in the request and tail
events, `exceededCpu` or `exceededWallTime`. The app's next request starts a fresh worker, with the
usual back-off.

    cpu-ms N      CPU the worker may use for a request. Default 2000. `--cpu-ms N` (1 to 600000)
                  in `sproutd serve` for every app; a wrangler `limits.cpu_ms` (1 to 600000) wins
                  for that app.
    wall-ms N     The request's deadline, default 30000. `--wall-ms N` (1 to 3600000).

- **The CPU budget counts work.** The budget counts what the worker used since it last made progress:
  answered, streamed a chunk, read a body, or went from idle to busy. A worker that answered every
  request quickly never reaches it, however long it has been up.
- **The budget reaches a running app.** `limits ID cpu-ms N wall-ms N` on the admin socket (10 to
  600000, 100 to 600000) applies from the app's next request, and a reload re-applies what the
  config says.
- **Memory and descriptors** are `RLIMIT_*` bounds on the worker process, set by the open provider
  ([section 6](#6-open-mode-sproutd-serve-as-a-normal-user)): `memory-mb` (default 32) for
  private writable memory, 1024 descriptors, no core dumps. A runaway app gets `ENOMEM` and dies
  alone; the next request restarts it.

## 6. Open mode: `sproutd serve` as a normal user

> **Open mode is not a sandbox for untrusted code.** Apps run as your user. Workers keep the ability to open their own sockets and can go around the rules the frontend applies to `fetch()`; there is no file fence and no per-app uid. Serve only code you trust, or run sproutd inside a VM or container of its own.

The same executable as `native-host`, run under the name `sproutd` (a link to it; the release puts `sproutd`, `native-host`, `module-a.so` and `libsprout-native.so` in one directory):

```
sproutd serve TARGET... [--listen [HOST:]PORT | -s http=[HOST|*]:PORT] [--state DIR | --data-dir DIR] [--runtime DIR] [--reap-ms N] [--memory-mb N] [--cpu-ms N] [--wall-ms N]
                         [--shutdown-delay-ms N] [--experimental] [-w] [--verbose] [-h]
sproutd status | health | list [--verbose | --json] | isolation | logs ID [LINES] | tail ID... | reload [ID] | token [--state DIR]
sproutd service install [--listen [HOST:]PORT] | uninstall | status
```

`sproutd serve -h` prints every option and every wrangler field, in the shape of `workerd serve -h`.

**Output.** By default serve prints the line `sproutd: serving N app(s) on http://127.0.0.1:8787`, one line for each app and its hostnames (`sproutd:   NAME <- HOST`), what the apps print, and errors and refusals (an app that is skipped, a refused deploy, an isolation pin the open provider cannot meet, a bad option). The front command adds one line for each app it compiled (`sproutd: compiled NAME in N s`). There is no colour. `--verbose`, or `SPROUTD_VERBOSE=1`, also prints the compile notes the kit gives, the notes about each app (a binding the build lacks, a field with no engine, a missing `build.json`), the state directory and the admin API socket, the isolation report (`isolation: shared-uid missing=...`), the open provider's notice, and a line before each compile and for an app that is up to date. The option names follow workerd where it has one (`-s http=*:8080`, `--data-dir`, `--experimental`, `-w`); `--listen` and `--state` are the same options in sproutd's own spelling and keep working.

**`list`.** `sproutd list` asks the serve's operator API for the apps and prints a table: APP, STATE (`awake`, `asleep`, or the state the daemon reports, such as `suspended`), PID and MEMORY, then one line `total (sproutd + N apps awake): X MiB`. MEMORY is the proportional set size (PSS) of the app's worker, read from `/proc/PID/smaps_rollup` where the client runs (as the user that runs the serve), the same metric as the idle PSS rows of the benchmarks; PID and MEMORY are empty for an app that is not awake, and MEMORY says `n/a` for a worker this user may not read. The total is the PSS of the launcher and every process under it (the daemon, the fork server and the awake apps' workers), each counted once; processes that cannot be read are left out of it and named on stderr. `--verbose` (or `SPROUTD_VERBOSE=1`) adds the version and the hostnames of each app, and the closing line `ok N` (N is the number of apps). `--json` prints one JSON document and ignores `--verbose`: `{"apps":[{"id","state","pid","version","hosts":[...],"pss_kib"}],"awake","memory":{"pss_kib","processes","launcher_pid","launcher_pss_kib","daemon_pid","daemon_pss_kib"}}`, with `null` where a value does not exist (an app that is asleep has no `pid` and no `pss_kib`). The daemon's own admin socket `list` verb, which host agents and the tests speak, is unchanged.

**TARGET** is a `wrangler.json`, `wrangler.jsonc` or `wrangler.toml` (one app), a directory with one, or a directory of such directories (an apps folder, watched). Apps are compiled ahead of time: an app's directory holds `module.so` (or `.sproutboat/build/sproutd/module.so`), its wrangler file, `build.json` and optionally `.dev.vars` and `secrets.env`. The daemon never compiles. The `sproutd` command compiles a project folder whose source changed, with its own Bun, before it starts the daemon, and prints `sproutd: compiled NAME in N s` for each one (the first compile also downloads Zig); apps compiled already are served as they are and need no Bun, and an install made with `--no-bun` serves only those. `sproutboat build --target sproutd --out DIR` (the CLI after 0.73) writes `module.so`, your wrangler file as it is and `build.json`, so `sproutboat build --target sproutd && sproutd serve ./dist` works end to end; it compiles against a built generation (`--sproutd CHECKOUT --generation DIR`, or `SPROUTBOAT_SPROUTD` and `SPROUTBOAT_GENERATION`).

**Routing** is the daemon's own hostname routing, from the wrangler file (`src/sproutd-wrangler.h`): each `routes` entry (a string or `{pattern, ...}`) and `route` is `HOST` or `HOST/PREFIX` (the longest prefix wins: `src/host-routes.h`). `workers_dev` is on unless the file says otherwise or has routes, and its name here is `NAME.localhost`. A folder with no wrangler file routes `FOLDER.localhost`. Refused with the reason: wildcard hostnames, a port, a scheme, a `*` inside a path. Two apps cannot hold one route: the first by app id keeps it and the other is told. **An app's own port** (`dev.port`, Wrangler's field for the local port, as `workerd` gives a worker a socket): an app whose wrangler file has `"dev": {"port": 9001}` is also served on port 9001, on the addresses the main listener has (`--listen`, default loopback), and a request that arrives on that port goes to that app whatever its `Host` says. Hostname routing on the main listener does not change, and the app is still reached by its hostnames there. The port is an integer from 1024 to 65535 (below that is privileged); it cannot be another app's or one another program holds. The app that holds a port keeps it, and on a cold start the first by app id does. A refused port is a warning, never a refusal of the app: it is said once on stderr (`sproutd: APP: port 9001 is held by app "a"; app "b" cannot have it; the app is served by hostname without its port`), it is in `warnings` on the app's row of `POST /reload` (below; the row's `result` stays `deployed` or `unchanged`, `sproutd reload ID` exits 0, and `sproutboat deploy --host` prints `! port 9001 refused: held by app "a"; app "b" cannot have it` and keeps the deploy), and it is `portRefused` on `GET /apps` and `sproutd list --json`; the app itself serves by hostname. **The main listener's own port** (`"dev": {"port": 8787}`, which is Wrangler's default and also this serve's) is no refusal either: the app is reached on that listener by hostname already, so no listener of its own is opened for it, and one line says so (`sproutd: APP: dev.port 8787 is this daemon's own port; the app is reached on it by hostname, no port of its own is opened`, once per run). That is only "no listener" when the main port is 8787: on a serve that listens elsewhere (`--listen 9000`) `dev.port: 8787` is an ordinary port and opens a listener. `sproutd list --verbose` has a PORT column. A port is as reachable as the main listener, with no TLS and nothing in front of it: with `--listen` on a public address it is another public door, and the firewall is yours (the start warning `listening beyond this machine` lists the open app ports, and so does the line printed when a reload opens one). Only `dev.port` is read; `dev.ip` and the rest of `dev` are accepted and ignored. Per-app ports are a self-hosted sproutd feature (`sproutd serve` and `sproutboat deploy --host`); Sproutboat Cloud ignores `dev.port` and keeps apps behind its listener and edge. A restart with the daemon's own handover (section 4) does not pass the app ports over: the new daemon opens its own beside the old one, which closes its own when it starts draining, so a connection queued on an app port at that moment can be reset (the main listener keeps its zero-reset handover). `limits.cpu_ms`, `services` (service bindings, `BINDING` to an app in the same folder) and `vars` are read; what the file names but this daemon cannot run (`ai`, `browser`, `vectorize`, `hyperdrive`, `vpc_services`, `vpc_networks`, `assets`, `env` sections) is said once at start, with `--verbose`, for an app that is compiled already; the build refuses a project that declares most of them (the table in section 6, "Wrangler fields").

**Vars, secrets and bindings (read at serve time, and what is not).** The module has its binding names and its baked vars compiled in (docs/bindings.md): `__sbInstallBindings` builds `env` from a list the build put into the module, so a file read at start cannot add or drop a binding. What serve does read from the files, and what it can only check:

| | at serve time | how |
|---|---|---|
| `vars` that are strings | **read from the wrangler file**; a change is live in seconds, a deploy of the same module with a new environment | `sproutboat build --target sproutd` declares each name as an environment-backed binding (as a secret is) and bakes no value; serve puts the file's values in the app's environment |
| secrets | **read from `.dev.vars`** (dotenv syntax, as Wrangler reads it) **and `secrets.env`** (the daemon's own `NAME=VALUE` format) in the app's directory; later wins: file vars, then `.dev.vars`, then `secrets.env` | the three become one 0600 file in serve's private state directory (`mods/ID-SHA.secrets`), handed to the daemon as the app's secrets; a name that is host-owned (`SB_`, `SPROUTBOAT_`) or not a name is skipped and said, a malformed `secrets.env` is refused and the last good version keeps serving |
| service bindings, routes, `limits.cpu_ms` | read from the file | as before |
| KV, D1, R2 (local disk), Durable Objects, queues | **served, with their names compiled in**: the data lives under `STATE/data/ID` (docs/bindings.md); serve checks the file against `build.json` and says with `--verbose`, per name, what needs `sproutboat build` again (`KV binding X is in the wrangler file but the module was built without it`, and the reverse) | a binding set that changes at serve time needs the prelude to read its binding list at start instead of having it baked in: a runtime change (ABI-adjacent, the owner's call), not made here |
| `vars` that are not strings (numbers, booleans, objects), `triggers.crons` | compiled in (the environment holds strings only; a cron is reported by the worker to the daemon, which runs it, waking a sleeping app); a change in the file is said, not applied | rebuild |
| `ai`, `browser`, `vectorize`, `hyperdrive`, `vpc_services`, `vpc_networks`, `workflows`, `containers`, the other products with no engine here, `env` sections | not served; the build refuses them (`sproutd build`, and the compile `sproutd serve` runs), and `serve` accepts an app already compiled whose wrangler file names one | said once at start, with `--verbose` |
| `services`, `analytics_engine_datasets` | partly served | refused without `--experimental` (see "Wrangler fields" below) |
| `assets` | served by default for the working parts | plain `sproutd serve` and `sproutd service install` serve the files in `assets.directory`, nested files, a Worker with `env.ASSETS`, `run_worker_first`, `html_handling`, `not_found_handling` and `binding`. `_headers`, `_redirects`, `.assetsignore`, `base_path` and other `assets.*` fields are refused without `--experimental`, naming the file or field; the static-data budget for baked assets (#23) is a build-time limit. See "Static assets" below |

A module with no `build.json` (built without that file) is served as before: vars and bindings are what it was built with, and serve says so with `--verbose`. An environment-backed var is read like a secret: `env.NAME` is a lazy property, not listed by `Object.keys(env)` before it is read, and a name serve has no value for is undefined. The staged secret files are kept while a version may use them (the previous one too, for a rollback) and the daemon's version store keeps its own copy by path: treat `STATE/mods` as secret (it is 0700).

**Wrangler fields.** Every top-level field of Wrangler's config (4.161.0: 91 fields, the same classification as the CLI's `FIELD_TABLE`) is in one table, `field_table()` in `src/sproutd-wrangler.h`, and `sproutd serve -h` prints that table. A field that is not one of Wrangler's is an **error that names it** (and the nearest field, `compatability_date` -> `compatibility_date`): the app is not served, the last good version keeps serving, and the problem is said once. Fields are one of: served from the file (routes, `limits.cpu_ms`, `vars`, binding names checked against `build.json`, `triggers`); taken by the build (`main`, `compatibility_date`, `migrations`, `secrets`, ... : the module carries what they say); meaningless when self-hosted (`account_id`, `observability`, `placement`, ...: accepted quietly); declared with no engine here (`ai`, `browser`, `vectorize`, ...: the build refuses them, and `serve` accepts only an app already compiled that names one, said once at start with `--verbose`); and **partly served**, which needs `--experimental`: `services` (between apps of one serve only; RPC arguments cannot be functions or stubs) and `analytics_engine_datasets` (`writeDataPoint()` is stored in the app's state; there is no SQL API). The Cache API is also partial but has no wrangler field to gate on, so the help says so. `assets` is served by default for its working parts; see "Static assets" below for the parts that still need `--experimental` or are refused. Without `--experimental` an app that names a partly served field (`services` or `analytics_engine_datasets`) is refused with the flag in the message.

**Listening.** `127.0.0.1:8787` (and `::1`) unless `-s http=ADDR` or `--listen` says otherwise (workerd's own default port, `*` for every interface: `::` where the machine has IPv6, else `0.0.0.0`), `0.0.0.0:PORT` to widen. There is no TLS: put a proxy in front of anything that is not on this machine. The config word is `listen ADDRESS`; an address that is not loopback gets 127.0.0.1 beside it (service calls connect there).

**Static assets** (`src/assets-serve.h`). Serving static assets is **on by default**: a plain `sproutd serve`, and a `sproutd service install` service, serves an app that declares `assets` without `--experimental`. Served by default: the files in `assets.directory` (nested files too), a Worker with the `ASSETS` binding (`env.ASSETS`), `assets.binding`, `run_worker_first`, `html_handling` and `not_found_handling`. Still **experimental**: `_headers`, `_redirects` and `.assetsignore` at the root of `assets.directory` (#62), `assets.base_path` and any other `assets.*` field this daemon does not serve. Without `--experimental` an app whose directory holds one of those files, or whose wrangler file sets `base_path` or another `assets.*` field, is refused with a message naming the file or field and `--experimental`; with `--experimental` it is accepted and those files and fields are not applied (as before). The module's static-data budget (what the generation leaves, 526,128 bytes per app on the generation of v2026.12.18, #23) applies to assets baked in for `env.ASSETS` or `run_worker_first`, and not to files served from `assets.directory` (the table below, "What counts toward the static data of a module"). `services` and `analytics_engine_datasets` remain behind `--experimental` as above. The daemon has no edge of its own, so its frontend answers from the `assets` directory before the request reaches the worker, and an app whose files are being served does not wake. The directory is relative to the wrangler file (as Wrangler reads it) and must exist, like workerd's; files are looked up as each request arrives, so an edit is seen at once, and the other `assets` settings follow an edit of the wrangler file within a scan. What a request does, as Cloudflare's assets do it:

- **`run_worker_first`**: `true`, or a path that matches a rule (`*` is any run of characters, `/` included) and no `!` rule: the worker, never a file. It needs `main` (else an error, as on Cloudflare).
- **`html_handling`** `auto-trailing-slash` (default: `/about` is `about.html`, `/blog/` is `blog/index.html`, `/about.html` redirects (307) to `/about`, `/blog` to `/blog/`, `/about/` to `/about`), `force-trailing-slash`, `drop-trailing-slash` or `none` (exact names; a directory with its slash has its `index.html`). A redirect keeps the query and is built from the decoded, re-encoded segments, so it cannot name another host.
- **`not_found_handling`** `404-page` (the nearest `404.html` up the tree, status 404) or `single-page-application` (`/index.html`, 200) for a navigation request (`Sec-Fetch-Mode: navigate`), and for any GET when the file has no `main` (no worker to ask); `none` (default): the worker, or a plain 404 with no worker.
- A POST (or anything but GET and HEAD) to a path that is a file is 405 (`Allow: GET, HEAD`); to any other path it is the worker's.
- The answer: `Content-Type` by extension (from the daemon's own table), `ETag` (size, nanosecond mtime and inode: an edit of the same size inside a second still changes it), `Cache-Control: public, max-age=0, must-revalidate`, `If-None-Match` (304), `Range` (one range: 206, 416; `If-Range` with the tag) and HEAD. The file is read in 256 KiB pieces as the socket takes them (the uWebSockets file-streaming pattern: the frontend owns the socket and its write queue, so `sendfile(2)` on the descriptor would step around both), so a big file or a slow client does not stall the frontend; at most 256 files are held open for clients at once (the next request gets a 503 with `Retry-After: 1`).
- **Never served**: a path with a `.` or `..` segment, an empty segment (`//`), a backslash, a control character or NUL (raw or percent-encoded; percent-decoding is done once), a symlink anywhere under the directory (every component is opened with `O_NOFOLLOW` relative to the one before; the directory itself may be a symlink, a release link), anything that is not a regular file, a dot file or folder except `.well-known`, and `_headers`, `_redirects` and `.assetsignore` at the root. Such a path is "no file": the worker (or the 404) answers it.

**What counts toward the static data of a module.** Only data compiled into the module counts. A file the daemon serves from `assets.directory` is not compiled in. The room is what the generation leaves of the 1,048,576-byte region after the shared runtime's data; the figures below were measured on the generation of v2026.12.18 (526,128 bytes stated for it). Measured with `sproutd serve ./app` from the v2026.12.18 install on a 4-vCPU Linux VM, with an app whose worker is a few lines:

| In the app | Counts toward the static data? | What happened |
|---|---|---|
| Strings, tables and other data in the code | Yes | Over the limit the compile is refused with `static data exceeds module ABI region` (README, Limits). Not re-measured for this table |
| Files in `assets.directory`, with no `assets.binding` and no `run_worker_first` | No | 5,000,012 bytes in two files (3,000,000 and 2,000,000 bytes): built, both files served with the SHA-256 of the source, other paths answered by the worker |
| Files in `assets.directory`, with `assets.binding` or `run_worker_first` | Yes: the build copies every file into the module as the snapshot `env.ASSETS.fetch` reads | 5,000,012 bytes: refused before the compile, naming `assets.directory` (`4148512 bytes over its budget of 851797`). One text file of 300,000 and one of 400,000 bytes built and `env.ASSETS.fetch` returned them with the SHA-256 of the source. One of 425,000 bytes failed in the compiler with `static data exceeds module ABI region` |
| `assets.binding` named in the wrangler file but never called by the worker | Yes, the same as the row above | Refused at 5,000,012 bytes, the same message |

That measurement was taken with the kit of v2026.12.18, whose check named `assets.directory` against a fixed figure for the shared runtime's data (851,797 bytes here against a ceiling between 400,000 and 425,000 bytes for one text file), so an app between the two failed with the compiler's message. The kit no longer uses a fixed figure. It reads where the shared runtime's data ends from the generation it carries (`commonDataEnd` in the kit's `generation/manifest.json`) and refuses assets that do not fit in the region after that, a 65,536-byte margin and the app's own code and strings, naming `assets.directory`, the room of the generation and the largest files. If the kit's generation manifest does not state `commonDataEnd`, that check is skipped and the compiler decides; when the compiler refuses an app that bakes assets with `static data exceeds module ABI region`, the kit words the refusal the same way (field `assets.directory`). The table above was not re-measured with this kit; only one small worker was measured on one generation, so treat 400,000 bytes as the order of magnitude for baked assets there, not as a rule.

The 8 MB cap in the CLI docs ("Assets compile in, capped at 8 MB") belongs to `sproutboat build --standalone`, a single executable, and not to sproutd.

To serve a large front end, keep it in `assets.directory`, leave out `assets.binding` and `run_worker_first`, and keep a `main` (a wrangler file with no `main` is refused: `the wrangler file has no \`main\``). The known gap: `sproutboat build --target sproutd` does not copy the assets directory beside the module, so copy it next to the wrangler file before `sproutd serve DIR`. `sproutd serve ./app` on the project itself serves the directory where it is.

Gaps against workerd and Cloudflare (the experimental parts above, plus documented limits): `_headers`, `_redirects` and `.assetsignore` are not applied (the first two are kept off the wire; `.assetsignore` is not read); `base_path` is not served; `html_handling: none` serves a directory's `index.html` at its slash URL (my reading of Cloudflare's behaviour, not verified against it); no `If-Modified-Since`, `Last-Modified` or compression; `env.ASSETS.fetch` in the worker reads the copy `sproutboat build --target sproutd` baked into the module (a snapshot, bounded by the app's static-data budget, which is what the generation leaves (526,128 bytes on the generation of v2026.12.18); the build refuses larger baked assets naming `assets.directory`, #23), not the live directory: serving that from the directory needs the build to bake the settings only and serve to hand the worker an `SB_ASSETS_DIR` view (follow-up); and `sproutboat build --target sproutd` does not copy the assets directory beside the module (copy it next to the wrangler file; follow-up in the CLI). The runtime's `env.ASSETS.fetch` takes a string or a Request, not a URL object (a URL reads `/`): runtime follow-up, found by the e2e example.

**State.** `--data-dir DIR` (or `--state DIR`), else `PROJECT/.wrangler/state/sproutd/` where PROJECT is the first TARGET's directory (workerd keeps its state in `.wrangler/state/workerd/`). The small commands (`health`, `list`, ...) look in `./.wrangler/state/sproutd` unless `--state` or `SPROUTD_STATE` says otherwise. An earlier sproutd kept it in `PROJECT/.sproutd`: when that directory exists and the new one does not, it keeps being used (its data is the apps' data) and serve says how to move it.

**Readiness and stopping** (`ready-path`, `shutdown-delay-ms`, SIGUSR1 in `native-host.cpp`; workerd's `shutdownDelayMs`). `GET /ready` on the listen port answers `200 ok` while serving and `503 draining` from the first SIGTERM, for any Host that no app route claims, so an app's own `/ready` is never shadowed (a load balancer probes an address, not an app's name; `HEAD` works too). On SIGTERM the daemon goes on accepting for `--shutdown-delay-ms` (default 5000, `SPROUTD_SHUTDOWN_DELAY_MS` sets the default, 0 for none), then drains as before (stops accepting, finishes in-flight requests, streams and `waitUntil`, at most `drain-ms`, 10 s here). A second SIGTERM skips the rest of the delay and drains at once; one more exits at once. SIGINT drains at once with no delay. The supervisor's grace period (systemd `TimeoutStopSec`, a Kubernetes `terminationGracePeriodSeconds`) must cover the delay plus the drain. The same two config words are the daemon's for any host that wants them (default off and 0: nothing changes for a daemon that does not set them).

**Hot deploys.** The process watches the folders (inotify, and a rescan every `--rescan-ms`, 1 s) and keeps the daemon in step: a new module is a `deploy` (the engine's blue/green one, section 2: the new version takes over between requests, and a module that fails to load leaves the old one serving), a changed route is `unhost` and `host`, a changed limit is `limits`. Drop a new module the way a build does: write it beside the old one and `rename` it over, or swap a folder or a symlink. Every module is copied once and hashed as it is copied, and the copy is what is deployed, so a file still being written never changes what the daemon loaded; a file that changes between two scans waits for the next. Deploys that arrive faster than a scan are coalesced. A removed folder is `remove`d only after `--remove-grace-ms` (5 s), so a swap that renames the old folder away and the new one in loses nothing; removing never deletes data (the admin verb `purge` does).

**The box layout and releases.** A tool that deploys to one server writes the apps folder in this shape, and `sproutd serve` reads it. One user owns everything and runs the service, so a deploy needs no root.

```
PREFIX/share/sproutd/<version>/ and current   the sproutd release, as install.sh writes it (PREFIX is ~/.local by default)
PREFIX/share/sproutd/apps/                    the folder `sproutd serve` watches
  NAME/                                       one app (its id is the wrangler `name`; without one, the folder's name)
    releases/TS/                              one release: module.so, the wrangler file, build.json, assets/
    current                                   a symbolic link to one release, switched by rename
    secrets.env                               0600, outside the releases (and .dev.vars, if a tool writes one)
    .owner                                    who manages the app (below)
PREFIX/share/sproutd/state/                   the state directory: the apps' data, admin.sock, admin.token
```

An app folder that holds a `current` **symbolic link** to a directory with a `module.so` in it is served from that release: the module, the wrangler file, `build.json` and the assets directory come from `current/`, while `secrets.env` and `.dev.vars` are read from the app folder itself, so a code deploy never drops the secrets. A folder with no such link is served as it always was (the flat layout: `module.so` and the wrangler file in the folder), and both layouts can sit side by side in one apps folder. `current` has to be a link: a real directory of that name is an app of its own. To deploy, write `releases/TS/` complete (a temporary name, then `rename`), make a link beside `current` and `rename` it over `current`; serve takes the new release up within a scan, or at once with `POST /reload/ID` (below). The release that serves must stay on disk: an `assets` directory is read from it. serve watches the app folder, not the releases, since a release is complete before the link moves. `sproutd status` (`GET /status`) reports the folders serve was started with, in `targets`, and the state directory.

**`.owner`, the owner marker.** The file `NAME/.owner` holds one line that says which tool manages the app: `cli` (the Sproutboat CLI's `deploy --host`) or `alchemy:STACK/STAGE/ID` (an Alchemy resource). The tools write it and read it; `sproutd serve` ignores it. A tool changes or deletes an app only when the line names it, and takes an app over (rewriting the line) only when it is told to. No file means no owner is recorded.

**One app's deploy and its result.** `POST /reload` on the operator API rescans every app and answers `{"ok":true,"apps":N,"results":[ROW,...]}`. `POST /reload/ID` (`sproutd reload ID`) looks at the app ID alone, deploys what changed in its folder without waiting for two equal scans, leaves every other app and every removal for the scan, and answers `{"ok":true,"id":"hello","version":"1a2b3c4d5e6f7a8b","result":"deployed","reason":null,"warnings":[]}`. ROW is the same without `ok`. `version` is the version that serves after the pass. `result` is one of:

- `deployed`: a module, an environment (`secrets.env`, `.dev.vars`, a var in the wrangler file) or a setting (routes, limits, services, assets) was applied. For a module this means the swap is done: the new version serves, and the answer comes after it.
- `unchanged`: the folder holds what serves.
- `refused`: the files cannot be served as written, or the daemon refused the module (it did not load). `reason` says why; the previous version keeps serving. A build that was refused is said once and not sent again until the folder changes.
- `rolled_back`: the daemon rolled this build back during its probation (section 2, "Probation and automatic rollback") and the folder still holds it. `reason` is the daemon's. It is not deployed again until the folder changes (a different module or secrets); `version` is the version that serves, the one the daemon went back to.

`warnings` is a list (empty for none) of things the deploy did not get that do not make it fail: `{"kind":"port","port":9001,"reason":"held by app \"a\"; app \"b\" cannot have it"}` says the app's own port (`dev.port`) was refused, and `reason` is the daemon's without its lead (`below 1024, which needs privileges sproutd does not run with`, `already in use by another program on 127.0.0.1`, `cannot bind 127.0.0.1`). The app is deployed and serves by hostname, so `result` is not `refused` for it: it is `deployed` when the module or a setting was applied in this pass and `unchanged` when nothing else changed, and the warning is on every row for as long as the port is refused. A caller reads `result` as before; a client that does not know `warnings` ignores it. New kinds may be added to the list.

An unknown id is a 404. A folder with no `module.so` yet, or one whose files are broken, is answered with `refused` and what is wrong. The request does not wait for probation: the daemon judges a new version by its first requests (60 s at most), so the verdict on a deploy comes after the answer. It is on `GET /apps`, which lists for each app `version` (what serves now), `probation` (true while the daemon still judges that version), and `rolledBackAt` (epoch ms), `rolledBackVersion` and `rolledBackReason` (null when there is none) for the last version the daemon rolled back. A new deploy of another version clears them. A caller that wants a verdict sends a request to the app and watches `GET /apps` for a short while: a rollback shows within a second of the trip. A quiet app gets no requests, so its probation has nothing to count. `sproutd reload ID` prints the row and exits 0 for `deployed` and `unchanged`, 1 otherwise.

**A build the daemon rolled back.** The daemon rolls back a version that fails its first requests and marks it (section 2, "Probation and automatic rollback"). `sproutd serve` notices (the version that serves is not the one it gave the daemon, and the daemon says it rolled that one back), says so once on stderr, and keeps its own record of the build: while the folder holds the same module and secrets, serve does not send it again, since a deploy of a module the daemon marked clears the mark and puts the bad build back. Switching `current` to another release, or to the release that serves, ends the hold. A tool that wants the folder to match what serves relinks `current` to the previous release after it sees a rollback; serve then reports `unchanged` and deploys nothing. The hold is kept in serve's memory: a restart of `sproutd serve` starts whatever the folder holds, with no probation (the daemon restarts with it), so a rolled-back build left in `current` comes back after a restart.

**Sleeping apps.** Apps start asleep, wake on the first request and go back to sleep after 5 idle minutes by default. The settings are `boot lazy` and `reap-ms` (`--reap-ms N`, in milliseconds, default 300000): a sleeping app costs no process, and it also wakes for a cron, a queue message or an alarm.

**The open provider (`sandbox open`, `src/sandbox-open.h`).** What confines a worker is its limits and nothing else: no Landlock, no seccomp, no per-app uid, no cgroup, no disk quota. Per worker, set after the fork and before the app loads:

| limit | what it does |
|---|---|
| `RLIMIT_DATA` | the worker's private writable memory may grow by its `memory-mb` (default 32) plus 96 MiB (`rlimit-data MB`) over its baseline. A runaway app gets ENOMEM (the runtime says "out of memory") and dies alone; the next request restarts it, with the usual back-off. It caps what a worker may map, not its resident memory; the runtime counts heap growth one for one |
| `RLIMIT_CPU` | a backstop on a worker's total CPU time, 6 hours (`rlimit-cpu SECONDS`, 0 for none); the per-request CPU and wall budgets (`--cpu-ms`, `--wall-ms`, [section 5](#5-request-budgets-cpu-and-wall-time)) are the real limit |
| `RLIMIT_NOFILE`, `RLIMIT_CORE` | 1024 descriptors, no core dumps |

The isolation report reads `shared-uid missing=uid-per-app,landlock-abi-4,seccomp,cgroup,disk-quota`: the level is `shared-uid` (one uid), and the list says what is not there. `isolation full` or `SPROUTD_ISOLATION=full` refuses to start. The provider also refuses what it cannot give instead of ignoring it: `uids`, `cgroup on`, `disk-quota`, `ship-group`, `assets-views` and the data helper. Any worker can read this user's files, the state directory, every other app's data and secrets, and the admin socket (0600 in a 0700 directory protects it from other users, not from the apps): run apps you trust, or inside a VM or container. The operator API (below) needs a token, which stops another program of yours that finds the socket from using it by accident; it does not stop a worker, which can read the token file.

**The operator API.** `STATE/admin.sock` (0600 in the 0700 state directory, the path in `STATE/admin.path`; a long state path gets a short private directory under `/tmp`) speaks HTTP, one request per connection, and needs `Authorization: Bearer TOKEN`. The token is 32 random bytes in hex, made on the first start into `STATE/admin.token` (0600, never printed, kept across restarts; delete the file to rotate it: the next start makes a new one) and a peer of another uid is refused. Routes: `GET /status` (pid, daemon pid, uptime, listen address, isolation, app counts), `GET /apps` (each app's id, state, pid, version, hosts, and the probation and rollback fields above), `GET /logs/ID?lines=N` (the last N lines, a JSON array, N up to 1000), `GET /tail/ID[,ID...]` or `/tail/*` (JSON lines until the client closes) `POST /reload` (rescan the targets now and deploy what changed, without waiting for two equal scans) and `POST /reload/ID` (one app, with its result row: see "One app's deploy and its result"). `curl --unix-socket STATE/admin.sock -H "Authorization: Bearer $(cat STATE/admin.token)" http://sproutd/status` does it from a shell; the commands `sproutd status|health|list|isolation|logs|tail|reload` do the same with the token file, and `sproutd token` prints the file's path. The daemon's own admin socket (`STATE/daemon.sock`, the line protocol above) is internal: only `sproutd serve` talks to it.

The client commands print text: `status` shows a check mark header and indented `state` and `isolation` blocks, `health` a check mark line and the isolation block (`sproutd isolation` prints the isolation phrase alone), `reload` one line per app result (`deployed` and `unchanged` on stdout; `refused` and `rolled back` with the reason on stderr), `logs` the stored lines (nothing for an empty log), and `tail` each event as a line (a request as `METHOD URL STATUS OUTCOME`, with its time and CPU, and an exception with a cross mark on stderr). An unknown app prints `no app named ID` and `next: sproutd list` on stderr, exit 1. Colour is used on a terminal only, never when piped or with `NO_COLOR`. `--json` prints the operator API's JSON instead (the `/status` document for `status`, the compact `{"ok":true,"apps","awake","isolation"}` object for `health`, `{"ok":true,"isolation"}` for `isolation`, the last-lines array for `logs`, the reload body for `reload`, and the NDJSON events for `tail`).

**Checks.** `test/sproutd-wrangler-test.cpp` (the file reader and the field table, any machine), `bun test/sproutd-serve-smoke.ts NATIVE_HOST_DIR` (a stand-in runtime, no root: routing, localhost by default and `--listen`, the report and the pin, the rlimits a worker has, a runaway allocation, the CPU budget, sleeping apps, 20 hot deploys under load with no failed request, a folder and a symlink swap, an app added and removed, the operator API and its token, vars, `.dev.vars`, `secrets.env` and `build.json`, `-h`, unknown fields, `--experimental`, `-s`/`--data-dir`, the default state directory, `/ready` and the polite stop, default static assets without `--experimental`, the experimental assets forms refused without it and served with it, static assets with hostile paths, releases behind `current`, `POST /reload/ID` and its rows, a switch of `current` under load and across a request in flight, and a build the daemon rolls back that serve does not deploy again), `test/assets-serve-test.cpp` (the path rules, any machine), and by hand `bun test/sproutd-serve-apps.ts NATIVE_HOST_DIR MODULES_DIR` (real compiled apps behind hostnames with `curl --resolve`, deploys under load, and 100 or 1,000 sleeping apps' memory) and `bun test/sproutd-serve-bindings-e2e.ts NATIVE_HOST_DIR DIST` (the app in `test/e2e/serve-bindings`, built by `sproutboat build --target sproutd`: vars, a secret, KV, D1, R2, a Durable Object and a cron answer, state survives a restart of serve, a var and a secret changed in the files are live without a new module, and the token).

## 7. As a service on one server: `sproutd service install`

To put the service behind a host name, with a reverse proxy that keeps the `Host` header, see [exposing.md](exposing.md).

On a Linux server, `sproutd service install` sets sproutd up as a systemd **user** service, run by the same user that owns the apps. Nothing in it needs root: it never uses sudo, and a deploy tool that copies files to the server needs no sudo either. It is open mode ([section 6](#6-open-mode-sproutd-serve-as-a-normal-user)): the apps run as that user with no sandbox but their limits. It runs `sproutd serve` without `--experimental`, so apps with `assets` whose parts are served by default (section 6, "Static assets") serve static files on a plain install; the experimental assets forms, `services` and `analytics_engine_datasets` stay refused there.

```
curl -fsSL https://sproutboat.com/sproutd/install.sh | sh
sproutd service install
```

The installer is the usual one and has no service mode; the service is a command of the `sproutd` it installs. It needs a Linux server (x86-64, or arm64 from the release that adds it) with glibc and systemd as PID 1, run as a normal user (not root) in a login that has a systemd user manager. An ssh login has one; `su` and `sudo -u` do not start one. On a machine with no systemd, or as root, it stops before anything is created and says why. It must be the `sproutd` the installer put in `PREFIX/bin`: one unpacked by hand is refused, because its path does not go through `current` and an upgrade could not move it.

```
sproutd service install [--listen [HOST:]PORT]
sproutd service uninstall
sproutd service status
```

**What `install` does.**

- makes `PREFIX/share/sproutd/apps` (the folder `sproutd serve` watches, one folder for each app) and `PREFIX/share/sproutd/state` (0700: the apps' data, the operator socket and its token), with `PREFIX` the prefix the installer used (default `~/.local`);
- writes `~/.config/systemd/user/sproutd.service`, enables it and starts it;
- waits until `/ready` answers on the listen address, and prints the paths and the commands below.

The service serves what the install has: with the compiler (the installer's default; `--no-bun` leaves it out), a project folder in `apps` is compiled when the service starts; without it, `apps` holds apps compiled already (`sproutd build` elsewhere, then copy the output).

The unit (with `%PREFIX%` the absolute prefix):

```
[Unit]
Description=sproutd, the Workers-compatible runtime
Documentation=https://sproutboat.com/docs/get-started/sproutd
After=network.target

[Service]
Type=simple
ExecStart=%PREFIX%/share/sproutd/current/daemon/bin/sproutd serve %PREFIX%/share/sproutd/apps --state %PREFIX%/share/sproutd/state --listen 127.0.0.1:8787
Restart=on-failure
RestartSec=2
KillMode=mixed
TimeoutStopSec=20
SyslogIdentifier=sproutd

[Install]
WantedBy=default.target
```

- It listens on `127.0.0.1:8787`. `--listen [HOST:]PORT` changes it (`--listen 0.0.0.0:8080` for every interface). There is no TLS: put a proxy in front of anything that is not on the machine. A re-run without `--listen` keeps the address the installed unit has.
- `ExecStart` goes through `current`, so an upgrade is a new `current` and a restart.
- `KillMode=mixed` sends SIGTERM to the daemon alone. It answers `/ready` 503 for 5 s, drains for at most 10 s ([section 6](#6-open-mode-sproutd-serve-as-a-normal-user), "Readiness and stopping") and exits; `TimeoutStopSec=20` covers both with room. A stop takes about 5 s when no request is in flight.
- The output goes to the user's journal: `journalctl --user -u sproutd -f`. `sproutd logs ID` and `sproutd tail ID` work as before.

**Linger.** A user service stops when its user's last login ends and does not start at boot, unless linger is on for that user. `install` checks it, tries `loginctl enable-linger` as the user (many systems allow that), and if that is refused it prints the one line that needs sudo and does not run it:

```
sudo loginctl enable-linger $USER
```

Until that has been run the service runs only while the user is logged in. With linger on, the user manager starts at boot, before any login, and starts the service.

**Running it again.** `sproutd service install` is safe to repeat:

- nothing changed: the unit is not rewritten and the service is not restarted;
- a changed unit or `--listen`: the unit is rewritten and the service restarts;
- after an upgrade: run the installer again (a newer version is installed beside the old ones and `current` moves), then `sproutd service install`. The running daemon is not the one `current` points at now, which `install` sees by asking the process what it runs (`/proc/PID/exe`), so it restarts the service onto the new one. The same holds when the installer replaced the files of the same version;
- a stopped service is started;
- the apps folder and the state are never touched, and the old version folders stay (delete the ones you do not need under `PREFIX/share/sproutd`).

The installer does not touch a version that is installed completely: running it again for the same version downloads nothing and replaces no file, so a running service keeps the files it uses. To repair an install, delete its folder under `PREFIX/share/sproutd` and run the installer again.

An upgrade is a restart, not the no-drop swap an app deploy gets: requests in flight finish during the drain, and a request that arrives between the stop and the start fails. Durable Object storage is kept; in-memory state and open WebSockets are not.

**`status`** shows the unit's state (active or not, enabled or not), the installed version and whether the running daemon is older, the listen address, the apps and state folders, the unit file, whether linger is on, and what `/ready` answers. It changes nothing, and exits 0 only when the service is active and `/ready` answers 200.

**Day to day:**

```
sproutd service status
systemctl --user restart sproutd
journalctl --user -u sproutd -f
sproutd status --state ~/.local/share/sproutd/state
sproutd list   --state ~/.local/share/sproutd/state
```

The small commands (`status`, `list`, `reload`, `logs`, ...) look for the state directory in `./.wrangler/state/sproutd` unless `--state DIR` or `SPROUTD_STATE` says otherwise, so name the service's one.

**Removing it.** `sproutd service uninstall` stops the service, disables it and deletes the unit file. The install, the apps and the state stay, so `sproutd service install` again brings the same server back. To remove the files too, delete `PREFIX/share/sproutd` and `PREFIX/bin/sproutd`.

**Checks.** `bun test test/sproutd-service.test.ts` runs the command from a fake install against a fake systemd (the refusals, the unit text, linger, a second run, an upgrade, the status, the uninstall), and `bun test test/install-script.test.ts` the installer. `test/sproutd-service-vm.sh` runs the real thing on a throwaway Linux machine with systemd and sudo: `basic` (install, re-run, upgrade, `--listen`, status, a stop that drains, uninstall), `logout` (linger on and off, with real ssh logins), and `before-reboot` / `after-reboot`.
