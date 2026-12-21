# Storage bindings on sproutd (B4)

How KV, D1, R2, Durable Object storage and Queues reach an app running on sproutd, where
their data lives, and what keeps one tenant's data from another. Roadmap items B3 to B5 in
issue #1; gate 3 in [`PARITY.md`](../PARITY.md).

The benchmark records this document cites by directory name are kept with the project's
private measurement archive, not in this repository. The numbers are reported as measured;
the paths say where a record came from.

## Summary

A binding is served inside the app's own worker, by the runtime's embedded transport (the
same code a standalone sprout uses): SQLite and plain files under the app's state directory.
There is no binding service, broker or extra process. sproutd's part is the directory, the
identity that owns it and the sandbox around it; the runtime opens storage lazily, after
fork, on the app's first binding call.

```
STATE/                       0751 with per-app uids and a ship group (owner rwx, ship group r-x so the store
                             lists the spools, others --x traverse only); 0711 with per-app uids and no ship
                             group (traverse, never list); else 0700
  ID/                        SB_DATA_DIR; 0700, owned by uid BASE+N
    store.sqlite             KV, Durable Object storage and alarms, queues, R2 metadata,
                             Analytics Engine, rate limits, Cache API (WAL: -wal, -shm)
    d1/BINDING.sqlite        one SQLite database per D1 binding
    r2-blobs/...             R2 object bodies, one file each
    backups/                 D1 backups (`env.DB.backup()`, a Sproutboat extension)
  ID.log, ID.log.1           the app's console (B21): outside its state directory
```

## Where the data lives, and isolation

- **One directory per app**: `STATE/ID`, created by the fork server's child before the
  sandbox closes. With `uids BASE` it belongs to the app's own uid and gid (D2); an app id
  removed and deployed again at another index keeps its data, re-owned on its next start
  (`own_tree`).
- **Landlock**: a worker gets read/write (no execute) beneath its own state directory, read
  of its two modules and `/dev/urandom`, and nothing else: no other app's directory, not the
  state root, not `/proc`. Hard links and renames across directories need `REFER`, which a
  worker has nowhere outside its own tree.
- **Uids** add a second layer: a neighbour's directory is 0700 and another owner's.
- **Evidence**: a hostile-deploy proof (outside this repository) gives the hostile probe a neighbour whose
  state directory holds a D1 database, a KV store and an R2 body. The probe cannot read,
  list, link, symlink or rename any of it, and can write its own. The same probe loaded
  without the sandbox reaches all of it (`hostile-control.txt` in the archived bench data), so
  the check can see a failure.

## How the binding configuration reaches the app

Compiled in. `sproutboat build` reads the project's bindings (`kv_namespaces`,
`d1_databases`, `r2_buckets`, `queues`, `durable_objects`, ...) and bakes the binding names
into the app's module, which constructs `env` at load time. A binding name is the file
name: `env.DB` is `d1/DB.sqlite`. sproutd's config and admin socket need nothing new: an
app is still `app ID MODULE`, and `deploy ID MODULE [SECRETS]` replaces the code and keeps
the data.

With `sproutd serve` (docs/operations.md, section 6) the names stay compiled in, and serve checks the wrangler file against the `build.json` that
`sproutboat build --target sproutd` writes beside the module. The one thing the build does not bake is the value of a string var: it declares the name as an
environment-backed binding (as a secret is), and serve fills the value from the wrangler file, so changing it is a deploy of the same module.

Not supported on sproutd: account-level resources shared between apps (sproutboat#74,
`{ binding, id }`). Each app's data is private to it; the design options are in the project's private notes.

## Lifecycle: fork, reap, restart, redeploy

- **Fork safety.** The template (`module-a.so`) runs no app code and opens nothing: the
  host checks after `prepare()` that the descriptor and thread counts are unchanged, and
  fails closed otherwise. Storage initialisation in the embedded transport is deferred
  (`build/sync-prelude.ts` keeps `__sbEnsureSchema` off the fetch path), so SQLite's first
  `open` happens in the worker, after the uid switch, Landlock and seccomp. SQLite is built
  `SQLITE_THREADSAFE=0` and used only from the JS thread; the runtime's fetch threads (B18)
  never touch it.
- **Reaping and crashes.** A reaped worker gets SIGKILL; so does one over its budget.
  Databases use WAL with `synchronous=NORMAL`: a committed transaction is in the WAL before
  the call returns, so killing the process loses nothing committed (only a power loss could
  lose the last transactions). The kernel drops the process's locks with it. The next
  worker opens the database and SQLite replays the WAL; `busy_timeout=5000` covers the
  short overlap of an old and a new worker in a blue/green swap. No clean close is needed
  and none is attempted: a SIGTERM path would only add a shutdown that a crash skips anyway.
  The WAL stays bounded by the auto-checkpoint (1,000 pages) and `journal_size_limit`.
- **Remove** keeps the directory; `purge` deletes it (below).

## Memory

An app that never calls a binding runs no storage code: it creates no file, opens no
descriptor and has no SQLite page cache. `test/bindings-smoke.ts` checks that the plain app
holds no SQLite descriptor and created no file; `test/paired-mem.ts` checks the per-app
memory of apps without bindings. An app that uses storage pays for what it opens, in its own
cgroup: about 0.5 MiB idle per opened database (A4, the archived bench data),
with each database's page cache capped at 2 MB (`cache_size=-2000`). A D1-only app opens
only its `d1/` databases: `build/sync-prelude.ts` keeps the shared store's schema (and so
`store.sqlite`) off D1 calls.

## Quota

Each app's data directory has a quota (decided 2026-10-22). The runtime refuses writes once
the directory passes it:

- The limit is `SB_STORAGE_MAX_BYTES`, set by sproutd from `limits ID storage-mb N` in the
  config or on the admin socket. It applies from the app's next worker.
- The default is 10 GiB, modelled on D1's 10 GB limit per database. Each D1 database is
  also capped at 10 GB.
- Past the quota, KV, R2, Durable Object, queue, Cache and Analytics Engine writes fail
  with `... failed: storage quota exceeded (this app stores N bytes; the limit is M)`. A D1
  database is pinned at its size, so growth fails with
  `D1_ERROR: database or disk is full: SQLITE_FULL`.
- Reads and deletes keep working. For D1, `DELETE` then `VACUUM` gives space back.
- This is a check after a scan, not a hard filesystem cap with zero overshoot. The size is
  measured at most once a second, by walking the directory, and each write is checked
  against the last measurement. The write that crosses the limit is accepted (one large R2
  object, say), and so is anything else written within that second. Writes after it are
  refused.
- With LTX capture on (sproutboat/packages #141), the replication spool sits inside the
  data directory and counts toward the quota. Pinning the page count would not bound it,
  because a same-size UPDATE or a DELETE still adds a spool file. So while the app is over
  its quota, a captured database refuses every write statement. Reads, read-only batches
  and transaction control still run, and no LTX file is ever dropped. The freeze survives
  a restart, and lifts at the next rescan once the app is under its quota (a higher quota,
  or KV or R2 data deleted). The Codex session's capture-on regression passed on the
  candidate head (sproutboat/packages #150).

No root is needed: there are no filesystem quotas. The runtime enforces the quota inside the
app's own worker. A hostile native module could ignore it, but the admission pipeline only
admits compiled JavaScript (D3).

## Removing and purging an app

`remove ID` keeps the app's data, as before: deploying it again finds its D1, KV and R2 where
they were. `purge ID` on the admin socket (0600, operator-only) deletes the state directory
and logs of a removed app. It refuses an app that is still deployed. The fork server runs it,
as the directory's owner uid, because a per-app uid's 0700 tree is unreadable to the
frontend. A purged app deployed again starts empty.

## Behaviour against workerd (gate 3)

`conformance/bindings/NAME.js` is a Workers app that exercises one binding and answers with
one tagged string per case. `test/bindings/reference.ts` runs it in miniflare (workerd and
Cloudflare's binding simulators, as `wrangler dev` does) and commits the answers as
`NAME.reference.json`. `test/bindings-smoke.ts` runs it on sproutd and scores it with
`test/bindings/compare.ts`. Error messages count, because apps match on `D1_ERROR` and
friends.

D1 follows workerd from compatibility date **2026-10-24** (sproutboat/packages #144 and #146).
Calls return Promises, parameters are checked, foreign keys are enforced, errors carry D1's
text, BLOBs read back as byte arrays, `meta` has D1's keys, `raw({ columnNames })` works,
`exec()` runs line by line, and transaction statements are refused. Earlier dates keep the
synchronous API. Two fixes apply at every date:
- a byte-array parameter stores a BLOB, where it used to store NULL;
- `batch()` is one transaction.

From 2026-10-24 a call you do not await is not fire-and-forget: it is a Promise that rejects when the
SQL fails (a foreign-key violation, say). As on Workers that is an unhandled rejection: the worker logs
`Uncaught (in promise) ...`, fires `unhandledrejection` on the global scope if the app listens, and keeps
serving; the write itself still failed. Before this, such a rejection ended the worker process (every
in-flight request with it), at every date. `test/unhandled-rejection-smoke.ts` checks it. The same goes
for any other binding call that rejects unawaited (KV, R2, Durable Objects, Queues, `fetch()`).
An unawaited `async function` that throws is dropped silently, as before.

Score against miniflare 4.20260730: 28/64 before, 57/64 at 2026-10-24 (standalone; the broker
transport 56/64: it bound a whole JS number as INTEGER where workerd binds a REAL).

From compatibility date **2026-11-03** (sproutboat/packages feat/d1-parity-2026-11-03, runtime minor):
- D1's PRAGMA allow-list. Only `table_list`, `table_info`, `table_xinfo`, `index_list`, `index_info`,
  `index_xinfo`, `foreign_keys`, `foreign_key_list`, `foreign_key_check`, `quick_check`, `optimize`,
  `defer_foreign_keys`, `case_sensitive_like`, `recursive_triggers`, `data_version`, `legacy_alter_table`,
  `reverse_unordered_selects` and `ignore_check_constraints` run (the name as written, schema `main`);
  any other fails with `D1_ERROR: not authorized: SQLITE_AUTH`, in a query, a batch statement or an
  `exec()` line, on every transport. The shim checks it, and only for a statement that starts with P (or a
  comment or `;`), so a normal query pays nothing. The runtime's own PRAGMAs (KV/R2/DO schema, quota, LTX,
  backups) go through the transports' internal SQL calls, not the D1 shim, and are untouched.
- `PRAGMA foreign_keys = OFF` does not stick (D1 runs each call in a transaction, where it is a no-op).
- `exec()` errors end with `at offset N: SQLITE_ERROR` (N counts from the failing statement) and carry
  SQLite's result code, e.g. `...: UNIQUE constraint failed: t.a: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_UNIQUE)`.
- `;` or a comment alone fails with `SQL code did not contain a statement.`, and `exec("")` with
  `D1_EXEC_ERROR: Error in line 1: : No SQL statements detected.`.
- `prepare("A; B")` runs every statement and answers with the last one's rows, all or nothing
  (`meta.changes` is the sum; only the last statement may take parameters, else `When executing multiple SQL
  statements in a single call, only the last statement can have parameters.`; a tail of comments or `;;` is
  `SQL code did not contain a statement.`). The embedded transport only takes this path when the first
  statement has a non-blank tail.
- The broker transport binds every whole-number parameter as a REAL, as workerd does (`typeof(?)` is real,
  `7 / 2` is 3.5, a number stored in a TEXT column reads `7.0`); standalone already did. bun:sqlite binds a whole
  number as an INTEGER and has no REAL binding, so the placeholder is wrapped, `CAST(? AS REAL)`: the same
  value, and `WHERE id = ?` still searches the rowid.

The suite now has 116 cases (52 added from probes of miniflare's error wording, pragmas, multi-statement
prepare and number binding; the first 64 are unchanged). At 2026-11-03 it scores **111/116 on both the
standalone and the broker transport** (82/116 and 80/116 at 2026-11-01, where the original 64 cases still
score 57/64 and 56/64 exactly as before; at 2026-11-03 they score 59/64 on both).
Evidence: the archived bench data (the sproutd-transport score on Linux was measured separately).
What is left:
- `rows_read` (`allEmpty`, `runUpdate`, `runDelete`, `batch`; deliberate difference): we report rows returned.
  workerd reports rows scanned with Cloudflare's SQLite fork. No upstream counter reproduces it (an INSERT
  without an id reads 0, with an explicit key 1, a SELECT on an empty table 1, `CREATE TABLE` 1), and miniflare
  itself gave `runDelete` 1 or 2 depending on what ran before. It is a billing metric, so it is left.
- `execPartial` (deliberate difference): miniflare names `Error in line 1` and line 1's text for an error on
  any later line (a quirk of its simulator, as far as we can tell; we name the real line).
- Not in the suite: workerd's authorizer also refuses `ATTACH`, `CREATE TEMP ...`, `_cf_*` tables, some
  functions (`sqlite_version()`, `sqlite_compileoption_used()`) and `pragma_user_version`-style table
  functions; the shim does not.

Before 2026-10-24, a `BEGIN` sent through D1 leaves a transaction open in the worker. The
writes inside it were never committed, so they are lost when the worker is reaped or
restarted. 2026-10-24 refuses `BEGIN`, as D1 does. An abandoned transaction blocks nobody:
- SIGKILL drops the worker's locks with it;
- the reaper (the fork server) never opens a database;
- the next worker writes at once.

`test/bindings-smoke.ts` checks both a killed and a reaped worker.

## KV

From compatibility date 2026-10-25 (runtime 0.26.0) KV behaves as in workerd: Promises,
metadata, paged `list()` and KV's own errors. On sproutd, `conformance/bindings/kv.js`
scores 49/50 against miniflare 4.20260730, plus 1 that differs only in the text of a JSON
parse error (`test/bindings/serve-score.ts`;
the archived bench data). A `list()` prefix
matches exactly at every date.

## R2

From compatibility date 2026-10-26 (runtime 0.27.0) R2 behaves as in workerd:
- Promises;
- MD5 etags with `checksums.md5`, and `uploaded` as a `Date`;
- `R2ObjectBody` with `body`, `bodyUsed`, `text()`, `json()`, `arrayBuffer()` and `blob()`;
- ranges and `onlyIf` conditions on `get()`; `onlyIf` on `put()`;
- `delete([keys])`;
- a paged `list()` with `delimiter` and `include`;
- R2's validation errors.

A `list()` prefix matches exactly at every date.

On sproutd (generation a3927189, runtime 0.27.1), `conformance/bindings/r2.js` scores
48/48 against miniflare 4.20260730 at the default 32 MiB per-app memory limit
(the archived bench data). Multipart uploads with
5 MiB parts, the smallest R2 accepts for a non-final part, work.

Part sizes above that, measured on generation 8764ffd9 (2026-12-07; ABI 8764ffd9,
native-host d7c1e418) on a cloud VM, at the default 32 MiB per-app memory (no `limits`
line: a 33,554,432-byte cgroup), the same `multipart` case with only the first part's size
changed, five fresh runs per size: **5 MiB completed 5 of 5, 6 MiB 4 of 5, and 7, 8, 16 and
32 MiB 0 of 5 each.** A 5 MiB run peaks at 33,161,216 to 33,452,032 bytes; a 6 MiB run
peaks at exactly 33,554,432 with 23 to 46 `memory.events max` events and no `oom_kill`, so
it completes by reclaiming and is not a size to rely on. From 6.5 MiB (0 of 3) up the worker
is OOM-killed -- the host logs `worker stopped: IPC peer exited`, the kernel
`Memory cgroup out of memory: Killed process ... constraint=CONSTRAINT_MEMCG`, and the
request is answered `503 app unavailable`. Across the session, 5 MiB completed 17 of 17 and
6 MiB 18 of 20. At 64 MiB per app (`limits NAME memory-mb 64`) an 8 MiB part completed 3 of
6 runs and a 16 MiB one 0 of 4, so raising memory moves the boundary only to about 8 MiB.
The size to rely on at the default limit is 5 MiB; the largest that ever completes is 6 MiB.

Generation d8e86e9d (runtime 0.27.0) scored 47/48: the `multipart` case OOM-killed the
worker at 32 MiB and at 256 MiB too (the archived bench data,
where runtime 0.26.0 scores 15/48). The cause was the runtime's byte/text conversion, not
multipart: `__sbFromUtf8` and `__sbToBytes` converted in several JavaScript passes and
`__sbIsStr` copied the string it tested, so a `get()` and `text()` of a 5 MiB object peaked
at about 400 MiB. sproutboat/packages #158 (runtime 0.27.1) converts in one C pass and
`__sbIsStr` no longer copies. Peak RSS on a 5 MiB body, standalone on macOS, before and
after:

| Operation | 0.27.0 | 0.27.1 |
| --- | --- | --- |
| `put()` of a string | 82 MiB | 16 MiB |
| `put()`, `get()`, `text()` | 400 MiB | 26 MiB |
| the conformance `multipart` case | 671 MiB | 21 MiB |
| `request.text()` | 402 MiB | 24 MiB |

A standalone sprout has no cgroup, which is why the case passed there before the fix.

Generation a3927189 qualified at the prelude tier (admission 1,024/0/0, A5 47, runtime
smokes pass). On box-a: bindings smoke 26/26, capture smoke 18/18, KV 49/50 (+1 by error
text), real apps 49/49, and paired per-app anon against d8e86e9d -6.2 KiB/app (SE 12.8,
100 apps, 6 rounds ABBA; gate +50). The 1,000-app density run was not done, so the
generation is not promoted (the archived bench data).

Generation ef543de7 (toolchain 0.15.0, runtime 0.28.0, wire 0.17.0, as released on npm:
sproutboat/packages 5270701) qualified at the prelude tier on 2026-10-23. Runtime 0.28.0
streams request bodies from compatibility date 2026-10-27, which changes the prelude.
Against a3927189's admission cache, 186 of 188 app units are byte-identical. The other
two are example (in b10 and b10-real), with internal names renumbered, so the identity
check escalated the run. Admission 1,024/0/0, A5 47, runtime smokes pass. On box-a,
every result equals a3927189's:
- bindings smoke 26/26 (D1 57/64);
- capture smoke 18/18;
- KV 49/50 (+1 by error text);
- R2 48/48 at 32 MiB;
- real apps 49/49.

Paired per-app anon against a3927189 is -2.9 KiB/app (SE 8.6, 100 apps, 6 rounds ABBA;
gate +50). The 1,000-app density run was not done, so the generation is not promoted
(the archived bench data).

Generation ea07aedb (toolchain 0.15.0, runtime 0.30.0, wire 0.19.0, as released on npm:
sproutboat/packages 316926b; every file of the three tarballs is byte-identical to it)
qualified at the prelude tier on 2026-10-24, and a clean second build reproduces it.
Runtime 0.29.0 and 0.30.0 change the prelude and the embedded transport: the Durable
Objects input gate, typed storage, RPC, ids and `ctx.storage.sql`, plus Queues fixes.
Against ef543de7's admission cache, 86 of 88 b10 and b10-real units are byte-identical;
example is renumbered again. Admission 1,024/0/0, A5 47, runtime smokes pass, and the
native bytes gate passes 6/6. On box-a, every result equals ef543de7's:
- bindings smoke 26/26 (D1 57/64);
- capture smoke 18/18;
- KV 49/50 (+1 by error text);
- R2 48/48 at 32 MiB;
- real apps 49/49;
- at compatibility 2026-10-29: do.js 93/105, do-rpc.js 17/17, queues.js 17/46. These
  are the scores of the scoring-only build in the archived bench data, which had
  the same ABI.

Paired per-app anon against ef543de7 is +20.4 KiB/app (SE 13.8, 100 apps, 6 rounds ABBA;
gate +50). One round reads +84.7; the others range from -12.6 to +22.2.

**The 1,000-app density claim fails, so the generation is not promoted.** It was run at the
1,536M cap with the page cache warmed, interleaved against ef543de7 rebuilt with the same
native-host (ae776cad), three trials each:

| Generation | Idle PSS (MiB) | Correct of 5,000 |
| --- | --- | --- |
| ef543de7 | 1,507, 1,508, 1,508 | 4,214, 4,934, 4,890 |
| ea07aedb | 1,527, 1,522, 1,526 | 4,890, 4,798, 4,846 |
| G19 control (248dee16) | 1,493 | 4,967 |

The failures come from anonymous memory; page cache is not involved. File pages are 0 MiB in every trial except the first,
and that trial's 104 MiB were reclaimed before any OOM. Each trial is OOM-killed when anon
reaches about 1,328 to 1,339 MiB under traffic, with about 200 MiB of kernel memory on top.

ea07aedb idles about 17 MiB (1.2%) above ef543de7. That is consistent with the paired
check, but it is not the cause of the failure: ef543de7 fails too. So does the G19 payload,
which passed on 2026-10-21 at 1,482 to 1,491 MiB and now idles at 1,493 MiB. box-a's
kernel has moved from 7.0.0-30 to 7.0.0-38 since then. At this cap, the 1,000-app claim
currently fails for every generation on box-a. Getting it back means one of:
- a smaller per-worker footprint;
- a different cap;
- a different density target.

Which of the three to take is a product decision.

**Decided 2026-10-24: the gate is 950 apps per 1,536M, and ea07aedb is promoted.**
A later run showed that 1,000 apps had always run
at the cap. The gate was set to 950 apps (the archived Porffor upgrade notes), and footprint work to
return to 1,000 is tracked separately. ea07aedb passes
950 twice: 5,000/5,000 with no OOM kill, peaking at 1,481 and 1,474 MiB
(the archived bench data).

**2026-10-25: 10ba133b is promoted** (runtime 0.31.0, toolchain 0.16.1, template sealed before
fork). 950 apps twice: 5,000/5,000, no OOM kill, peaks 1,282 and 1,269 MiB
(ea07aedb in the same session: 1,462). 1,000 apps also pass twice at 1,347 and 1,343 MiB;
ea07aedb fails at 1,000 with 17 OOM kills (the archived bench data).

### Large objects and transfer tickets (#99, #100)

Large-object support (sproutboat #56) was built and checked on the standalone and broker runtimes only, and sproutd had two
gaps nothing caught. Both are closed on the runtime of the generation after b327ad41 (sproutboat/packages: `get()` reads as
asked, the worker serves the tickets) and the native host of the same change.

- **`get()` reads what it is asked for.** `get(key)` fetches the metadata and no bytes. A `range` (an object, or a `Headers` with
  `Range`) reads only that window of the object's file (`pread`); the body is a `ReadableStream` of 256 KiB reads, one per pull,
  so `new Response(object.body)` serves an object of any size. `text()`, `json()`, `arrayBuffer()` and `blob()` still read the whole
  window into memory, as they must. Before, `get()` read the whole file into one string (about 7x its size in the worker, kept until
  the response ended), and a range sliced it afterwards. An object is read through its generation's file, which a put never
  rewrites; an overwrite while a body streams makes the stream's next read fail (the old file is unlinked).
- **A streamed response has flow control.** The frontend credits the worker with the bytes the client's connection took (a body frame
  of kind 4 for the stream; kind 5 when the client is gone). The runtime's pump reads no more of its source while 1 MiB is
  unacknowledged, and parks on a timer the credit fires. A client slower than the app is waited for. It used to be cut off once
  8 MiB sat unsent (`MAX_QUEUE`), so a 100 MiB object could not reach a real client. A pump that ignores credits (an older
  runtime) is still cut off.
- **A declared `content-length` is sent.** The prelude keeps a numeric `content-length` and the host writes it: a streamed body
  of a declared length is written with uWS's `tryEnd` (Content-Length, not chunked; what the connection did not take waits in the
  request until it drains, and is credited as it goes), and a HEAD answer carries it with no body (it said 0). An app that writes
  fewer bytes than it declared gets the connection closed, and more are dropped.
- **Transfer tickets are served by the worker.** `/__sb/r2/transfer/BUCKET/TOKEN` (`createUploadUrl`, `createDownloadUrl`) reaches the
  worker like any request. The prelude answers it before the app's `fetch()` with the standalone server's statuses and headers
  (404, 410, 413, 422, 503, 507, 201; GET with `Range` and `If-None-Match`, ETag, Accept-Ranges; 405 for other methods) and moves
  the bytes between the connection and the object's file a window at a time (`sb_xfer_*` in the embedded transport, over the same
  `sb_r2_transfer_*` functions the standalone server calls). `SPROUT_FEATURE_R2_TRANSFER` tells the frontend the worker does
  this, so a PUT to that path is streamed (to `BODY_STREAM_MAX`, 100 MiB; 413 above it by Content-Length) whatever the app's
  compatibility date. Every other request keeps its 1 MiB buffer before 2026-10-27.

`test/r2-large-smoke.ts` is the check, for both runtimes (below). Measured on box-b at the 32 MiB limit, on b327ad41
and on the generation with this change; "whole run" is the peak anonymous memory of the worker over the whole check (upload and
download of the object, Range reads, and 96 one-MiB uploads through the app):

| | b327ad41 | this change |
| --- | --- | --- |
| `get()` through the app, 25 MiB, peak of the download | 133 MiB, and the response is empty | 35 MiB (the heap an earlier seeding left; the download added none), 25 MiB arrive |
| the same, 100 MiB | 501 MiB, empty | 19 MiB, 100 MiB arrive |
| 100 MiB through tickets and Range, whole run | upload 404 | 14 MiB (16 MiB in another run), frontend 19 MiB |
| 25 MiB, whole run | upload 404 | 18 MiB |

Standalone, the same object: 51 MiB whole run (708 MiB and a dead download on the previous runtime).

### Cumulative memory in one worker

The kitchen-sink on box-a (sproutboat/cli#175, b327ad41) was OOM-killed in its memcg after about 90 MB up and 65 MB
back, each request at most 1 to 2 MiB. Reproduced on box-b with the same app and `r2-roundtrip.ts` at the 32 MiB limit: the worker
is killed at 32.4 MiB of anonymous memory within 2 s. Without the limit the same run peaks at 67 MiB and falls to 15 MiB between
bursts, so it is not a leak: memory is released, but later than the limit allows. Three things add up:
- the R2 paths cost several times what they move, and the worker's heap is only collected every 32 replies or when Porffor's own
  adaptive nursery (read from its collector, `porf_gc_cycle`: up to 8 MiB, 32 MiB once 8 MiB is live; not instrumented here) says
  so, neither of which knows the 32 MiB cgroup;
- a burst of one-MiB requests (the kitchen-sink's chunked uploads, up to 8 in flight) allocates faster than that;
- what a burst leaves in the heap (15 MiB here, after a collection) is what the next burst starts from.

With this change the same app and run peak at 23 to 25 MiB, so they pass at 32 MiB (three runs): the reads no longer hold objects, so
what is left is the upload path. An upload of 1 MiB through the app (`request.arrayBuffer()`, then `put()`) still costs several MiB
while it runs; a ticket upload costs none, which is the way for an app to take large files. The heap is not collected on a schedule
that knows the app's limit: Porffor's nursery cap in `porf_gc_cycle` is a runtime change this does not make.

## Durable Objects and Queues (scored 2026-10-23)

`conformance/bindings/do.js` (105 cases), `do-rpc.js` (17, split off because it imports
`DurableObject` from `cloudflare:workers`) and `queues.js` (46) are scored the same way
against miniflare 4.20260730. The scores are for CLI v0.26.0 (runtime 0.27.0) at
compatibility 2026-10-26, with sproutd on generation d8e86e9d
(the archived bench data):

| App | standalone | broker (`sproutboat dev`) | sproutd |
|---|---|---|---|
| do.js | 46/105 | 46/105 | 46/105 |
| do-rpc.js | 1/17 | 1/17 | 1/17 |
| queues.js | 11/46 | 16/46 | 11/46 |

All three transports share the prelude's shims, so the DO answers match case for case.
`batch.queue` is the binding name where workerd gives the queue's name, and sproutboat.jsonc
can't name a queue. Ignoring that, Queues scores 15, 23 and 15.

### After the fixes (runtime 0.29.0, 2026-10-23)

Runtime 0.29.0 (sproutboat/packages #164) fixed the data-loss gaps. Scores at
compatibility 2026-10-28 (the archived bench data), with sproutd on a generation
built from those packages (ABI 044c319b, built for scoring and not qualified):

| App | standalone | broker (`sproutboat dev`) | sproutd |
|---|---|---|---|
| do.js | 67/105 (46 at 2026-10-27) | 67/105 | 67/105 |
| queues.js | 17/46 (23 ignoring the queue name) | 17/46 (24) | 17/46 (23) |

The three transports now pass the same cases.

- **Queues, at every date:** `sendBatch` stores each body instead of `"[object Object]"`,
  and the embedded transport honours `delaySeconds`. A consumer that throws gets every
  message it did not ack or retry redelivered. An explicit `ack()`/`ackAll()` made before
  the throw still counts, as Cloudflare documents. Miniflare retries those too, so
  `ackAllThenThrow` still differs from the reference. From 2026-10-28,
  `sendBatch(…, { delaySeconds })` delays the batch.
- **Durable Objects, from 2026-10-28:** an input gate (10 concurrent increments end at 10),
  Promise storage, `transaction()`, `sync()` and structured values. `list()` takes
  ranges and `reverse`; `put(k, undefined)` throws; `setAlarm` validates;
  `deleteAll()` drops the alarm. At 2026-10-27, do.js passes exactly the cases it passed
  before. A DO `list({ prefix })` matches the prefix exactly at every date.

### RPC, ids and SQL (runtime 0.30.0, 2026-10-23)

Runtime 0.30.0 and wire 0.19.0 (sproutboat/packages #168 and #169) add the next gaps from
compatibility date 2026-10-29. Scores are in the archived bench data. sproutd ran
on a generation built from those packages only for scoring (ABI ea07aedb), not a qualified
one.

| App | standalone | broker (`sproutboat dev`) | sproutd |
|---|---|---|---|
| do.js | 93/105 (67 at 2026-10-28, 46 at 2026-10-27) | 93/105 | 93/105 |
| do-rpc.js | 17/17 (1 at 2026-10-28) | 17/17 | 17/17 |

At 2026-10-28 and 2026-10-27 every answer is identical to the earlier runs.

- **RPC on stubs.** `await stub.method(args)` calls any method of the object's class
  through its input gate.
  - Arguments and results are copied with the storage codec.
  - A function argument becomes a callback, and a getter is read with `await stub.prop`.
  - A throw rejects the caller with the same error.
  - The object runs in the app's worker on every transport, so the call is direct.
- **Ids** are 64 hex digits, sealed to their class, with `equals()` and `name`.
  `idFromString` validates them. Also added: `getByName`, `jurisdiction()`, `stub.id`
  and `stub.name`.
- **Moving an app to 2026-10-29 loses no data.** The storage and alarm of an object named
  under an earlier date move to its 64-hex id on first use, and `idFromString` still
  takes the old `name:` and `uid:` ids.
- **An exception in the object rejects `stub.fetch()`** instead of returning a 500.
- **`ctx.storage.sql`.** Each object has its own SQLite database.
  - Where it lives: on sproutd and standalone, `STATE/ID/do-sql/CLASS/OBJECT.sqlite`. On
    the broker, `<doDb>.do-sql/`. On sproutd and standalone, the app's quota covers it.
  - `exec()` returns cursors; `transactionSync()` and `databaseSize` are available.
  - BLOBs come back as ArrayBuffers, and foreign keys are enforced.
  - `BEGIN` and `SAVEPOINT` are refused.
  - A worker keeps at most 8 of these databases open, closing the least recently used.
  - Every class gets `sql`: `sproutboat.jsonc` has no `new_sqlite_classes` switch.

What still fails (as of 2026-10-29; WebSockets and hibernation arrived at 2026-11-01, the rest is in
[Durable Objects parity](#durable-objects-parity-2026-11-04)):
- **Durable Objects:**
  - no WebSockets (`WebSocketPair` is undefined, so there is no hibernation API either):
    8 cases, plus `doStateShape`;
  - `alarm()` gets no `alarmInfo`: 2 cases;
  - a function put reports itself as `function () { [native code] }` in the DataCloneError;
  - not scored: `sql.exec()` with several statements runs only the first, and `rowsRead`
    counts the rows returned, not the rows scanned.
- **Queues:** fixed from 2026-10-31; see [Queues like Cloudflare's](#queues-like-cloudflares-runtime-0320-2026-10-25).

Cases that wait longer than sproutd's request deadline (`throwAlwaysToDlq`, up to 45 s)
end there. `test/bindings/serve-score.ts` takes `SCORE_EACH=1 SCORE_TIMEOUT=75` for
queues.js, and `test/bindings/standalone-score.ts NAME [--dev]` scores standalone or
through the broker.

### Durable Objects parity (2026-11-04)

Compatibility date 2026-11-04 closes the Durable Object gaps that were left after 2026-11-01
(sproutboat/packages #217, runtime prelude; no host change). `do.js` grew from 105 to 261 cases
(probes of behaviours apps hit: alarms, `list()` option combinations, put/get arguments,
structured clone, transactions, ids, `sql.exec()` and its cursors, authorizer errors); the 105
old cases are unchanged and `do.reference.json` keeps their answers. `do-rpc.js` has 18.
Scores are in the archived bench data (miniflare 4.20260730). The 2026-11-04 column is the Mac run of 2026-10-30 on
runtime 0.37.1 (the standalone binary, and `sproutboat dev` for the broker); the broker run is the one
that crashed with SIGBUS about 220 requests in when the three transaction-guard cases were first
added: that was a Porffor collector bug (sproutboat/packages #221, toolchain 0.21.1), not the guard:

| App | transport | 2026-11-01 | 2026-11-04 |
|---|---|---|---|
| do.js, the 105 old cases | standalone | 102/105 | 104/105 |
| do.js, the 105 old cases | broker (`sproutboat dev`) | 102/105 | 104/105 |
| do.js, all 261 | standalone | 207/261 | 255/261 |
| do.js, all 261 | broker | 207/261 | 254/261 |
| do-rpc.js (18) | standalone, broker | 17/18 | 18/18 |

The 2026-11-01 column is what the same cases scored before this work (205/255 and 204/255 on
the 255 cases that existed then): moving from an earlier date changes nothing.

From 2026-11-04:
- **`alarm(alarmInfo)`** gets `{ retryCount, isRetry }`. A failed alarm now answers the broker
  with 500 so it is retried (before, the broker took the failure for delivered).
- **`sql.exec()`** runs every statement of a script (the cursor is the last one's), refuses an
  empty script and parameters outside the last statement, gives workerd's errors for what its
  authorizer refuses, and binds as workerd does.
- **`deleteAll()`** drops SQL tables. **`storage.kv`** exists. **Concurrent
  `transaction()` calls** run one after another: three transactions that read then write a
  counter end at three (they lost updates before). A transaction used after `txn.rollback()` or after
  its closure finished rejects with workerd's messages.
- **Structured clone** keeps shared and circular references, Error subclasses and invalid Dates.
- Smaller: multi-key `get` order, `put` argument forms, `list()` option checks,
  `setAlarm` validation (and a class without `alarm()`), `DurableObjectId` as a class, type
  errors from `get()`, `equals()` and `blockConcurrencyWhile()`, `ctx.abort`, `ctx.props`.

What is left (do.js, 2026-11-04):

| Case | Class | Why |
|---|---|---|
| `doPutFunction` | toolchain limit | Porffor keeps no function source, so the DataCloneError says `function () { [native code] }` where workerd prints `() => 1` |
| `doPutSparseArray`, `doPutArrayProps` | unimplemented | holes and extra properties of an array are not kept; rare |
| `doPutTypedFloat` | deliberate | only Uint8Array and DataView are supported (each other typed array adds seconds to the build) |
| `sqlRowsReadNoScan` | unimplemented | `rowsRead` counts rows returned, workerd counts rows scanned; needs the engine's scan counters in both transports |
| `sqlDoubleQuotedString` (standalone only) | unimplemented | the embedded SQLite is built without the double-quoted string fallback workerd has |
| `sqlValueTypes`, `sqlBindTypes` (broker only) | host limit | `bun:sqlite` binds whole numbers as INTEGER, workerd as REAL |

`jurisdiction()` returns the same namespace; local workerd throws "Jurisdiction restrictions are
not implemented in workerd.", so there is nothing to score. Point-in-time recovery
(`getCurrentBookmark` and friends) exist and reject.

### Queues like Cloudflare's (runtime 0.32.0, 2026-10-25)

Runtime 0.32.0, wire 0.20.0 and config 0.6.0 (sproutboat/packages #176) and CLI v0.33.0
(sproutboat/cli #107) bring Queues close to Cloudflare's. Scores at compatibility 2026-10-31
are in the archived bench data:

| App | standalone | broker (`sproutboat dev`) | sproutd |
|---|---|---|---|
| queues.js | 41/46 (17 before) | 41/46 (17) | 41/46 (17) |

**Queue names and consumer settings, at every date.** These are opt-in, set in `sproutboat.jsonc`:

```jsonc
"queues": [
  { "binding": "QUEUE", "queue": "q", "max_batch_size": 10, "max_batch_timeout": 1, "max_retries": 3, "dead_letter_queue": "dlq" },
  { "binding": "DLQ", "queue": "dlq" }
]
```

- `batch.queue` is the queue's name, or the binding name when unset.
- The worker consumes every queue it binds, so the settings sit on the binding.
- `max_batch_timeout` defaults to 0 (deliver at once), where Cloudflare waits up to 5 s.
- A dead letter queue the app doesn't bind keeps its messages until it does.
- On sproutd, as before, every queue is private to its app.

**From 2026-10-31:**
- `send()` and `sendBatch()` return Promises of the backlog, and `metrics()` is added.
- Bodies keep their content type (`json` by default, `text`, `bytes`, `v8`).
- Arguments are checked with workerd's errors (128 KiB per message; 100 messages and 256 KiB per batch).
- `message.timestamp` is a Date of the send.
- `retry({ delaySeconds })` works.
- The first of `ack()` and `retry()` wins.
- Retries are immediate, with at most 3 before the message is dropped or moved to the dead letter queue.

Earlier dates keep their answers. queues.js at 2026-10-29 with bare bindings gives the same
answers as before, case for case. With the names and settings above it scores 25.

**From 2026-11-05** (runtime and wire, sproutboat/packages "Queues parity"; 66 more cases in queues.js, 112 in all):
- The `v8` content type keeps shared and circular references, array holes, invalid dates and an
  Error's TypeError/RangeError type. Before, a circular body threw, a shared object came back as two,
  holes were filled with `undefined` and an invalid Date became 1970. Typed arrays other than
  `Uint8Array` (and `DataView`) are still refused with a DataCloneError: each one links into every app's build.
- A message's `id`, `timestamp`, `body` and `attempts` are read-only, as in workerd.
- Arguments are checked as workerd checks them: `send()` with no argument, an options argument that is not an
  object, a `sendBatch` item that is not an object, `bytes` given an ArrayBuffer (workerd takes a view), and a
  `delaySeconds` outside 0 to 86400, which was clamped or kept.
- A delivery that never comes back (the worker died or timed out) counts as a retry: at most
  `max_retries` + 1 deliveries, then the dead letter queue (or dropped). Before it was retried up to 5 times and
  marked dead without reaching the dead letter queue. The consumer announces itself (`queue.consumer`) so the
  broker applies this only to apps on the new date; an older broker keeps the old rule.
- On the standalone transport a consumer that runs past the 30 s lease renews it, so its messages are not
  delivered twice and its acks count. (The broker still gives a delivery 25 s, by design.)
- Over the broker, a delivery is decoded as UTF-8: non-ASCII bodies used to arrive as mojibake.

Scores at 2026-11-05 are in the archived bench data:

| App | standalone | broker (`sproutboat dev`) |
|---|---|---|
| queues.js, 46 earlier cases | 41/46 | 41/46 |
| queues.js, all 112 | 105/112 (87/113 on an earlier draft of the suite, before the fixes) | 105/112 |

At 2026-11-01 and 2026-10-31 the answers are those of the earlier runtime, case for case: the 46 earlier
cases score 41/46 and the new cases show the earlier behaviour (90/112).

**Cases that follow Cloudflare's documentation where miniflare differs (the 5 remaining cases):**
- **`sendReturns`, `sendBatchReturns` and `sendFunction`:** the docs define
  `metadata.metrics` as the queue's real-time backlog after the send. Miniflare answers zeros;
  we answer the real backlog.
- **`ackThenRetryAll` and `ackAllThenThrow`:** "The first method call wins in all cases": a
  message's own `ack()` beats a later `retryAll()` and survives a throw. Miniflare retries
  these messages.

**Other differences left (2 of the new cases):**
- `messageIdFormat`: ids are 24 hex digits, miniflare's 32. Cosmetic.
- `v8Float64`: typed arrays other than `Uint8Array` in a `v8` body (build cost, above).
- The exact size limit: miniflare refuses a message of 128,000 bytes or more, workerd's own check and ours is
  128 KiB (131,072). Not in the suite.

**Not scored:**
- A message whose deliveries never come back stops after 5 attempts, or after `max_retries` + 1
  when that is more, and is marked dead without reaching the dead letter queue, before 2026-11-05;
  from it, the message goes to the dead letter queue after `max_retries` + 1 (unit-tested in
  sproutboat/packages; the suite cannot kill a worker).
- An older broker (a platform release before wire 0.20.0) ignores the retry delays and the
  dead letter queue and retries as before. Bodies sent from 2026-10-31 are tagged text, so
  they still arrive intact.

## Durable Object lifecycle (compatibility date 2026-11-21, plan 018)

An idle object leaves memory and its next event constructs it again, so one app can hold one object per customer. Behind the date;
before it nothing evicts and nothing is capped. The public description is the docs site's "Durable Object lifecycle"; this is the
host's side and the contract later plans extend.

**States.** *Hot*: instance, state, gate and an open SQLite handle. *Warm*: instance and state, the handle closed (the slot LRU does that
without JS). *Evicted*: nothing in the worker; on disk the object's rows in `store.sqlite`, its `.sqlite` file (checkpointed and closed:
no `-wal`, no `-shm`), its alarm row and its socket records; at the frontend its hibernatable sockets.

**What evicts and when.** An object is evicted, in one synchronous turn, when nothing runs for it (`busy` 0, the `waitUntil` drain included),
its gate is idle (no `blockConcurrencyWhile`, transaction or read hold), nothing pins it (a pending timer, an unawaited `fetch`, an open
plain or outbound socket or `connect()` socket, a streamed response) and its hibernatable sockets can go back to the host (bridge ops `U`
and `g`, `docs/websockets.md`). Three triggers: the sweep (after `do-idle-ms`, fired at its deadline by the host's sweep alarm through the parked timer `D`
and on acquires), the cap (`objects`: at the cap the stalest idle object goes at once, with none idle the first event waits `do-wait-ms` and
then fails alone with `overloaded = true`), and `abort()` or a failed `blockConcurrencyWhile` (a reset). Not built: the memory-pressure
trigger (it waits for plan 016's pool). Settings and counters: `docs/operations.md`.

**What an app can observe.** In-memory fields reset, the constructor runs more than once per worker, alarms of different objects run at the same
time (ten at once; `retryCount` is the delivery row's, so it survives an eviction), a leftover closure of an evicted instance throws
"This Durable Object instance was evicted from memory.", and an object's first event can fail with the overloaded error (also more than 1,024
events queued at one object's gate).

**The close order is a contract** (`sb_db_close` in the transport, the only place a handle is closed: the slot LRU, `do.sql.close` from an
eviction, and later a capturing handle). Plan 013 phase D extends it at the two marked steps and must not add a second close path:
1. finalize the slot's cached statements; 2. *(phase D: unhook capture, write what is pending)*; 3. if the connection wrote since it was
opened, a `TRUNCATE` checkpoint and its result (with `synchronous=NORMAL` this is the fsync that makes the data durable); 4. *(phase D: the
clean position record)*; 5. `sqlite3_close`, which must return `SQLITE_OK` (`SQLITE_BUSY` leaves the slot open, is counted, and never falls
back to `close_v2`); 6. only then close any raw descriptor on the same inode (`fcntl` locks belong to the process); 7. clear the slot.
A handle inside a transaction or savepoint is never chosen by the slot LRU. Reopen is now on the wake path: phase 0 measured 0.9 ms at the
median for the first statement of a wake, 0.4 ms for a close with a checkpoint (4 `fsync`s), 7.2 ms per quota scan at 5,000 files.

**Standalone** evicts the same way (same prelude and transport) and every open socket pins its object, because no host holds the connection:
`SB_DO_IDLE_MS`, `SB_DO_MAX` and `SB_DO_WAIT_MS` replace the limits; `SB_DO_IDLE_MS=0` keeps everything resident.

## LTX capture (optional)

**Status, 2026-10-22: supported** from `@sproutboat/runtime` 0.26.0 (generation
e0cfec6a, sproutboat/packages 3a449cb). `test/capture-smoke.ts` passes 18/18 on box-a
and `test/bindings-smoke.ts` 26/26
(the archived bench data). Earlier runtimes created the
scratch index with `tmpfile()` in `/tmp`, which Landlock denies a worker; 0.26.0
(sproutboat/packages #154) creates it inside the spool (`mkstemp`, then an immediate
`unlink`). The index lives only while a capture runs, so the quota's directory walk does
not count it. Blue/green redeploys with capture on stay unsupported (below).


The runtime can capture one D1 database's committed writes as LTX files
(sproutboat/packages #141), for a backup or replication consumer outside sproutd.
- It is off unless the config says `capture ID DB`. Then sproutd sets `SB_LTX_ENABLE=1`
  and `SB_LTX_DATABASE=DB` for that app's workers, and the app must have compatibility
  date 2026-10-22 or later.
- Capture starts lazily, with the database, on the first D1 call in a worker. Apps
  without `capture` behave exactly as before.
- With capture on, the quota freezes the database's writes rather than pinning its size
  (see Quota).

**Stable identities** a consumer can rely on (for example a host-side uploader, which
sproutd does not include):

| What | Path |
|---|---|
| Database | `STATE/ID/d1/DB.sqlite` (WAL: `-wal`, `-shm`) |
| Spool | `STATE/ID/d1/DB.sqlite.ltx/` |
| Position | `STATE/ID/d1/DB.sqlite.ltx/position`, written atomically through `position.tmp`; its second line names the current epoch |
| LTX files | `STATE/ID/d1/DB.sqlite.ltx/epoch-XXXXXX/MINTXID-MAXTXID.ltx` (16 hex digits each) |
| Owner lock | `STATE/ID/d1/DB.sqlite.ltx.lock`, a non-blocking exclusive `flock` held by the one worker capturing |

All of it is inside the app's state directory: the app's uid owns it, it counts toward the
quota, and `purge` deletes it.

**Kill, reap and restart** are qualified by `test/capture-smoke.ts`:
- the spool keeps growing across a SIGKILL, a reap and a restart;
- a writing batch is one LTX file;
- the database passes `quick_check` each time;
- a capture-off app gets no spool.

**Blue/green redeploys with the older `capture ID DB` are not supported.** (With `owner-lock on` and a scope, a second worker waits for the owner instead: see Storage ownership.) The owner lock is a
non-blocking `flock`, so `busy_timeout` doesn't help. A new worker that opens the database
while the old one still holds the lock fails to start capture, and its database stays
unusable until that worker restarts. To redeploy a capturing app, `remove` it and `deploy`
it again, or deploy while it is asleep (reaped). An exclusive handoff, where the old worker
releases before the new one opens, is future work.

sproutd ships no uploader, scheduler, compactor or backup API.

**No tenant restore primitives.** From @sproutboat/toolchain 0.15.0 (sproutboat/packages #162)
the compiler has an opt-in native bytes ABI (`__Porffor_sproutboat_crc64_v1`, `_file_io_v1`,
`_file_ctl_v1`) for a trusted, offline LTX restore build. It compiles only with
`--sb-native-bytes-v1`, which sproutd never passes. The embedded transport sproutd vendors
does contain the `sb_ltx_crc` provider that ABI needs, so the flag is the only gate.
`test/native-bytes-gate.ts GENERATION` checks that it holds in sproutd's build: tenant
source that names one of these builtins is `compile_failed` with "native bytes v1 is
disabled" and no module is written, while a control app is admitted. Generation ef543de7
passes 6/6 (the archived bench data).

## Storage ownership and capture scope (storage stage S1, dark)

Design 029 stage S1. **Everything here is off unless the config asks**: a config without the directives below behaves exactly as
before, a worker gets none of the environment, and no spool directory is made. It needs the runtime of the generation that
carries sproutboat-packages `storage/s1-owner-capture` (`@sproutboat/runtime` after 0.46); an older runtime ignores the
variables, so turn it on only after the swap onto that generation.

| Directive | Effect |
|---|---|
| `owner-lock on` | every worker takes the app-wide storage owner lock (`SB_OWNER_LOCK=1`, `SB_OWNER_WAIT_MS=25000`); a canary worker gets `deny` |
| `capture-scope ID LIST` | capture every file of the kinds in LIST (`d1`, `store`, `do-sql`, comma separated) of app ID as LTX. LIST may also hold the flag `gate` (storage S3, needs `store-gate`): the worker gets `SB_LTX_GATE=1`, and the host holds what leaves the worker until the store confirms it; the runtime counts commits only on compatibility date 2026-11-20 or later. LIST may also hold the flag `group` (storage S1b, needs at least one kind): the worker gets `SB_LTX_GROUP=1`, group commit for strict D1 calls (a commit's WAL sync is owed until one flush; see `packages/runtime/LTX_REPLICATION.md`). Off unless written |
| `capture-default LIST` | the same for every app without a `capture` or `capture-scope` line of its own, including apps deployed later |
| `store-gate PATH` | the unix socket of the store process's gate (storage S3). Replies, WebSocket messages and stream chunks of an app whose scope has the flag `gate` wait for the store to confirm that what the worker committed is durable on two replicas (or in an R2 bundle). Without this line a scope with `gate` refuses the config. A frame also leaves only while the store says it serves the shard (`S shard 1 ms`, the host counts exactly the validity it says; storage S5), and a cron, alarm or queue delivery of such an app is refused while it does not (S11). What the gate holds and what it does not: [`storage-gate-coverage.md`](storage-gate-coverage.md) |
| `store-gate-fail-ms N` | a frame the store has not confirmed after N ms (default 30000) fails: a reply becomes a 503 the client may retry, a WebSocket closes with 1011 |
| `ship-group NAME` | the spool belongs to this group, mode 2770, so an unprivileged shipper can read and trim it; with `uids` the state root is this group's too, mode 0751, so the store user can list STATE and find the spools while every other user only traverses it. The daemon's user must be a member of the group (`usermod -aG NAME sproutd`): the start fails if it cannot give STATE to the group |
| `capture-baseline required [epoch N] [since T] [spread S]` | storage S12, written by the Cloud installer's `capture.conf`. **A host from before S12 does not know the word and refuses the whole config**: the generation floor on every path (a hand `ln -sfn`, a forced generation replace, an older installer that leaves the file). N is the capture epoch the baseline marker names (raised by the installer when capture goes off and on or the scope changes, so an older marker is stale), T (unix seconds) and S (seconds) pace every app's first baseline pass: an app waits for T plus its own offset in S. Optional; without it the epoch is 0 and there is no pacing |

`capture-scope` replaces `capture ID DB` for the app (`SB_LTX_SCOPE` wins over `SB_LTX_DATABASE`). The app still needs
compatibility date 2026-10-22 or later to be captured; the owner lock needs no date.

**Taking capture off (the Cloud installer's capture-off switch).** An app deployed through the admin socket while `capture-default` is on is given the default's scope, and the host saves it
as `capture ID scope:LIST` in `STATE/.sproutd/apps`. The config does not name such an app, so removing the default (the installer deletes `capture.conf`) has to take the scope away from it
too: at the next start the host clears a saved scope of every app the config does not name when no `capture-default` is left, and a SIGHUP gives each such app a new worker without it (the same
module, limits, hosts and secrets). Before this, a saved scope survived: a SIGHUP left the worker capturing, and a restart refused the saved `gate` line (the saved files carry no
`store-gate` or `owner-lock` line, which those two checks asked of them) and dropped the whole saved state, so every app deployed through the admin socket was gone until it was deployed again.
That restart failure did not need the off switch: any restart or handover with capture still on, and one app deployed under the default, did the same.
The saved files are no longer held to the two gate checks; the config is. Capture is not given to an app that was already deployed when `capture-default` went on (its saved line has no
capture, and a redeploy copies it): only apps deployed after, and config apps. `test/capture-rollback-smoke.ts` runs the on, SIGHUP and restart paths against the real host and a real app.

**The baseline pass and its marker (storage S12).** A capture scope under `owner-lock on` also sets `SB_LTX_BASELINE=1` for the worker, with `SB_LTX_EPOCH`, `SB_LTX_BASELINE_AT` and `SB_LTX_BASELINE_SPREAD` from the `capture-baseline` line. Before the first captured file
of that worker opens, the runtime opens every database that already exists in the scope's kinds once, so a dormant one reaches the spool and the log
(sproutboat-packages `LTX_REPLICATION.md`, "Stage S12"), and then says so with the note `baseline POSITION`. POSITION is the commit it counted for the baselines (0: no database existed). The worker
writes `STATE/ID/.capture-baseline` (a regular file: tmp file, fsync, rename, directory fsync; text `capture-baseline 2`, `scope KINDS`, `epoch N`) **once the store has confirmed POSITION** (at once for 0): the marker must not outrun
the log. The reply of the request that ran the pass is not held for it (the runtime's `sb_commit_hold`, which the host stamps frames with, does not move). **Only an app with the gate gets a marker**: the host ignores a `baseline` note from a worker without `SB_LTX_GATE` (an app on a compatibility
date before 2026-11-20, or a scope without the flag): nothing confirms its baselines, its databases are snapshotted but no marker is written, and a reseed keeps every file of it. A marker of another scope or epoch is stale and the next pass removes it. Cloud's reseed removes no live file of an app without a marker (`hostrole/reseed.rs`, N3);
the operator's capture tool lists the apps that have databases and no current marker. A worker that dies first leaves no marker and the next one runs the pass again. The pass is bounded and paced (LTX_REPLICATION.md). It runs inside a request, so it is budgeted in CPU against the request limit this worker is killed at: the host sets `SB_CPU_LIMIT_MS` (the app's `cpu-ms` as of the worker's start) and the runtime takes no new file after 40% of it, starts a file only if it fits at the measured rate (4.1 to 5.3 ms of CPU per MiB on box-b; 125 MiB for the default 2000), stops a base image at 70% (the pass is then over for that process, no marker, the worker lives) and continues a paced or cut pass at the next use of a captured file, an open handle included (review 093, N1 to N3). Capture is refused where the
marker could never be written:
- the flag `gate` without `owner-lock on` refuses the config (the pass runs under the lock);
- under the lock, a worker whose runtime lacks the exported `sb_baseline_v1` (a runtime from before S12) does not start: it exits with status 123 and the fork server's line says `app N initialization failed: status=... : capture is on for this app but its runtime has no baseline pass (storage S12, sb_baseline_v1): refused, the generation is below the capture floor`, so
  turning capture on needs the generation that has the pass. A scope without the flag `gate` and without the lock starts as before and never gets a marker.
`test/capture-baseline-smoke.ts RUNTIME_DIR D1_APP.so [OLD_RUNTIME_DIR|-] [GATED_APP.so]` runs the real runtime under the real host (Linux, cgroup v2, systemd `--user`): databases that predate capture (a D1 database no request touches, the KV store, a Durable Object's SQL) are in the spool after the first request, the volatile one is not, an app without the gate gets no marker, a stale one is removed, and the refusals above hold; with the gated app and a fake store that holds every confirmation, the reply is not held, the marker appears only after the store confirms and names the epoch, and a new epoch replaces it; a paced app on one resident worker gets its marker after its slot without reopening anything, a stale marker is gone at the first request when the slot is an hour away, the worker is told `SB_CPU_LIMIT_MS`, a 100 MiB database is snapshotted inside the default cpu-ms with no worker ended for CPU and a 140 MiB one is skipped.

**Storage ownership.** One worker per app owns its storage: the first captured-file open or Durable Object construction of a
worker takes an exclusive `flock` on `STATE/ID/.owner.lock` and keeps it until the process dies. This is the single-writer rule
that capture (exclusive locking on `store.sqlite`) already forced, extended to Durable Object instances (two workers of one app
used to be able to run the same object, a deploy overlap or a handover being the way). The kernel drops the lock on any death.
A second worker waits (25 s here, under the request limit) and then fails that call with "storage of this app is owned by
another worker; retry", leaving no state changed, so it serves as soon as the first is gone. The path and the meaning are a
contract across runtime generations.
- A deploy: the old worker of an app that owns storage already ends with the swap (design 023), so the new worker's wait is the time to kill it.
- A handover restart: the draining daemon puts a worker that owns storage to sleep the moment its app is idle (with the lock on),
  so only an app with a request in flight overlaps; the new daemon's worker for it waits on the lock for that request.
- `split` is refused for an app that owns storage (it has capture or the runtime has reported a Durable Object):
  `error app owns storage; split needs routing (storage stage 2)`; a saved split of such an app is dropped at boot with a log
  line. A canary worker gets `SB_OWNER_LOCK=deny`, so a storage call in it fails with the same error, never creating a second owner.
- The first swap onto this generation is unprotected (the old workers do not take the lock): do it at a quiet hour.

**Spool.** With a scope, the worker's spool is `STATE/ID.ltx/`, a sibling of its state, like `ID.log` and `ID.versions`: not in the
app's quota (the spool has its own budget in the next stage), reachable by a shipper without reaching the state, owned by the
app's uid, group-owned by the ship group with mode 2770 when there is one (everything the worker makes in it keeps the group), private
otherwise. With per-app uids the state root itself is 0751 and the ship group's when there is a ship group, so the shipper can list
`STATE/` to find the spools (`ID.ltx`) while the tenants and other users only traverse it; without a ship group it stays 0711.
The worker's sandbox allows it the same rights there as in its state. `purge` removes it, after writing
`STATE/.sproutd/ship/deletes/ID` (a marker the shipper reads: the app was deleted, not merely lost).

| Path | Meaning |
|---|---|
| `STATE/ID.ltx/d1/NAME/`, `store/`, `do-sql/CLASS/FILE/` | one spool per captured file (key `d1/NAME`, `store`, `do-sql/CLASS/FILE`; a byte outside `A-Za-z0-9_-` is `%XX`) |
| `<spool>/position` | `LTXPOS4`, see `packages/runtime/LTX_REPLICATION.md`; its last two fields are `synced txid` and its checksum: a shipper deletes only files below `txid` and at or below `synced txid` |
| `<spool>/epoch-XXXXXX/MIN-MAX.ltx` | one LTX file per commit (per flush with group commit); files above `synced txid` are written without an fsync and verified by the worker's resume |
| `STATE/ID.ltx/dirty` | one line per file with a commit the shipper may not know about; a hint, to be rotated by rename |
| `STATE/.sproutd/ship/deletes/ID` | written by `purge` |

A `volatile.sqlite` (Analytics Engine datapoints, rate-limit windows, the Cache API) replaces those tables in `store.sqlite` when
`store` is in the scope, and is never captured. Remote writes to a captured database are still refused (409 `capture-active`), now for
every D1 database and, with `store` in the scope, for every R2 route of the agent: the app's worker owns `store.sqlite`, and routing
those requests through the worker is plan 013 B6 (not built).

Qualification of this part: `bun test/storage-s1-smoke.ts DIR` (host, against a stand-in runtime; DIR from `bun build/host-smoke-build.ts DIR`)
and, in sproutboat-packages, `bun run test:native-storage-s1` (the runtime). The compiled-runtime end to end (a real app with a scope, kill
and restart, restore) is the requalification of the generation that carries it.

## Background work (B22)

From @sproutboat/runtime 0.31.0 the daemon, not the app, keeps time (sproutboat/packages #172).
A worker sends the host notes (`SproutHostV1.note`): its crons, whether it consumes queues
or has Durable Object alarms, and when the next message or alarm is due. The frontend runs
each cron at its UTC minute and sends a due trigger when a message or alarm falls due. Both
are internal requests that start a reaped app the way an HTTP request does, so the per-app
process, uid, Landlock and seccomp model is unchanged. Trigger requests carry a random token
per app slot, made when the slot is first used (a worker holds only its own app's token); clients' `x-sb-trigger` and `x-sb-token` headers are stripped.

- **Crons:** `scheduledTime` is on the minute. A run still going at the next match is
  skipped and logged in the app's log. A minute the daemon was down for is not run later.
  Unsupported syntax is logged; the parser is the platform broker's.
- **Queues and alarms:** a message or alarm that fell due while the daemon was down is
  delivered once it starts.
- **`waitUntil`:** pending work keeps the worker alive past an idle reap, or past a redeploy
  (the old worker finishes, then retires), for at most 30 s.
- **Limits:** a trigger may run 15 minutes of wall time; CPU limits are as for requests.
- `triggers ID` on the admin socket shows an app's crons and its next due time.

Evidence (the archived bench data, box-a, 256M scopes): `test/b22-smoke.ts` 18/18
(each kind of work while awake, across a reap, a redeploy and a daemon restart),
`test/trigger-smoke.ts` 20/20 (the daemon with a stand-in runtime), background 9/9,
init-timer 4/4. The DO and Queues suites score as before, case for case (93/105, 17/46), now
with host-driven delivery; their remaining alarm and queue failures are `alarmInfo` and queue
names. Both B22 smokes run in the qualification run.

## Service bindings (B5)

**Status, 2026-11-10: implemented, compatibility date 2026-11-18** (sproutboat/packages #257 and this repository). `env.PEER.fetch(...)` and RPC
(`env.PEER.method(...)` on the callee's `WorkerEntrypoint`) work between two apps of the same
owner on one sproutd host. Before 2026-11-18 a call throws with a message that names the date.
Only the callee's default export is reachable: named entrypoints are not supported yet, and a binding that
names an `entrypoint` (or sets `props`) is refused with a clear error (see PARITY.md).

### Design

- **Who may call whom.** The callee of a binding is an app id on this host, kept in the caller's
  *services map* (`BINDING=APP,...`). The map is set by the admin command `services ID BINDING=APP[,BINDING=APP...]` (`services ID -` clears it; the
  host agent sends the Cloud record's `services`, which Cloud has checked: same owner, not the
  app itself) or by a `services ID BINDING=APP[,BINDING=APP...]` line in the config. It is saved in
  `STATE/.sproutd/apps` and kept across a redeploy. A worker cannot name a callee, only one of
  its own bindings, and the binding is looked up for the app the socket belongs to, so no
  app can call a callee it was not bound to.
- **How a call travels.** Workers have no sockets; every outbound connection is asked of the
  frontend on the worker's egress socket (B10). A service call is the same question for the
  pseudo-host `sbsvc.<binding name in hex>`. The frontend looks the binding up
  (`service_callee`, the **single seam**: caller app and binding in, callee out), mints a
  128-bit random *ticket* bound to that caller and callee, and answers `ok TICKET` with a
  connection that is one end of a socket pair: the frontend serves the other end in a second HTTP
  context that has no listener, so a worker never holds a connection to the public port. The
  runtime's HTTP client sends the request on that connection with the ticket as
  `x-sb-svc-ticket`. A ticket is good for one request within 10 s; a request on that connection
  without a valid ticket gets 403 and the connection is closed, and the public listener never
  honours one (a request that carries the header gets 403 there too).
- **Delivery.** The frontend takes the request in through the same path as any other, so queueing, the
  rate limit, the body limit, the app's wall limit, canaries, request logs and `tail` all
  apply to the callee as to any request. It goes to the ticket's callee, never to the host the
  request names, with `x-sb-binding-call: 1` and `x-sb-edge-token` (a random token per app slot, made when
  the slot is first used, `SB_EDGE_TOKEN` in that app's workers). The runtime that receives it already
  treats that pair as vouched for (`__sbBindingCallIngress`): the callee sees the URL its
  caller passed (`x-sb-url`), no remote address, `x-sb-rpc` selects an RPC method and
  `x-sb-uncaught` carries a thrown error back to the caller. The frontend removes
  `x-sb-remote-addr`, `x-sb-binding-call`, `x-sb-edge-token`, `x-sb-url`, `x-sb-rpc`, `x-sb-svc-ticket`, `x-sb-trigger`
  and `x-sb-token` from every request that is not a ticketed one (and then sets `x-sb-remote-addr` itself). From a
  ticketed one it drops every `x-sb-*` header the caller sent and adds only its own `x-sb-url`, `x-sb-rpc`,
  `x-sb-binding-call` and `x-sb-edge-token`. A client, or an app calling another app's public
  hostname, cannot pretend to be a peer.
- **Same host only.** Every host holds the services map of its own apps, and a call whose callee
  is not an app of this host fails with `app X is not deployed on this host (calls between hosts
  are not supported)`. When apps spread across hosts the change is confined to `service_callee`:
  it answers where the callee is (here, or a hop to another host's frontend with the same
  ticket scheme) instead of an app index.
- **Errors.** A binding with no entry, a callee that is not deployed (here), or one that is
  suspended makes the caller's `fetch` reject with a message naming the binding and the
  reason, as a call to a missing Worker fails in Workers. The callee throwing rejects the
  caller's call with the same class and message. A call to a callee that is busy waits in the
  callee's queue like any request; a full queue answers 503, which is the caller's response.
- **Time and cancellation.** Each hop is bounded by the callee's wall limit (30 s by default),
  and the caller's connection read times out at 30 s. There is no depth cap, as on Cloudflare: a
  loop (A calls B calls A) unwinds on that timeout, an app serves at most 8 requests at once,
  and the calls beyond wait for it. If the caller aborts, its promise rejects at once; the callee
  runs to its end or its limit, as `fetch()` does here (`__sbCancelAsync` is a no-op). If the caller's
  worker ends, its connection closes and the callee's request is cancelled.
- **Bodies.** The request body is the callee's ordinary ingress: buffered by the frontend up to
  1 MiB for a callee that does not stream request bodies (a larger one answers 413, which is the
  caller's response), streamed up to `BODY_STREAM_MAX` (100 MiB) for one that does (2026-10-27 and later;
  the smoke sends 2 MiB through). The response is read whole up to `SB_FETCH_MAX_BYTES`, as for `fetch()`.
  Streaming responses and `streamRequestBody` calls are buffered, not streamed (the embedded
  transport has no streaming fetch).
- **RPC.** Included in the same pass: an RPC call is a service call with `x-sb-rpc` and a JSON
  body, which the callee's prelude already dispatches. Arguments are copied as structured clone
  does; functions and RPC stubs are not supported yet.
- **Standalone binaries** have no peer apps and report that. A runtime too old for tickets asks the
  host for a name it cannot resolve.

Evidence: `test/service-smoke.ts` (see below), the host agent's `services` step (`deploy/api-rs`,
AGENT.md section 3, step 4b), and sproutboat/packages `egress.test.ts`.

## Not covered here

- **Cross-host service bindings and the cloud's storage service (D5):** service bindings between apps work on one host (above); storage leaves the node for multi-node, and this document is the single-node design.
- **Shared resources across apps** (an account's D1 or KV bound by several apps,
  sproutboat#74): private per-app storage for now (decided 2026-10-22). The design options
  are in the project's private notes.
- Data location, backups and moving an app between nodes: `STATE` is wherever the config
  points; replication (LTX, sproutboat/packages#141) is outside sproutd so far.
