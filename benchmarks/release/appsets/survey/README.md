# The survey app set

The release benchmark's default program corpus is synthetic (`test/corpus/density-workloads.json`). This directory
adds the second input the memory survey measured: 80 of its 84 real apps, with
their pinned sources, their real requests and payloads, and dummy secrets, so the memory, apps-per-box and cold-start
stages can run on the apps the survey's MiB figures came from.

| group | apps | measured ok | sources |
| --- | --- | --- | --- |
| `cf-examples` | 46 | 44 | `cloudflare/cloudflare-docs` at `d723a5f`, handlers extracted by `test/fetch-examples.ts` |
| `templates` | 26 | 13 | `cloudflare/templates` `9674298`, `honojs/starter` `c59d199`, `honojs/examples` `3b0b628` |
| `heavy` | 8 | 7 | ours, kept in the survey tree (`apps/<name>`) |

80 apps are in the manifest; 64 have a number on both engines and are what a run measures by default. The survey's
four other apps were our own sites in private repositories; they are left out here because nobody outside can fetch
them. The other 16 are kept with the reason the survey recorded: 13 do not build for the release harness's sproutd
generation (`refused:sproutd` — `tpl-react-router-hono` is a multi-module Vite
build whose lazy `import()` sproutboat's bundler rejects, `tpl-r2-explorer`'s emitted module exceeds the 1 MiB static
data region, and `tpl-chanfana-openapi` inserts a template thunk into the frozen runtime's common invoke range, so
it cannot share the frozen runtime with the other apps), `openai-sdk-streaming` needs a live key,
`hono-env-vars-stripe` is unbuildable upstream, and `analytics-engine` has no workerd row. `--include-refused` includes
them anyway; a stage that includes a refusal will fail at compile, which is the signal.

## Layout

```
apps.ts        the manifest: id, group, pin (repo, full sha, path or local path), boot, request, ws, secrets, status
load.ts        validation, selection, prepared-tree check, scan specs, request table (see its header for the CLI)
payloads.ts    the survey's four request bodies: item, users, png (~1 MB), bigjson (~8 MB)
prep.ts        the step that builds the prepared tree on the box from the pins (see its header for the CLI)
apps/          the heavy group's source (ours): seven measured apps, kept here because it is our code
load.test.ts   the loader's tests (`bun test benchmarks/release/appsets/survey/load.test.ts`)
```

No third-party source is copied into this repository. The manifest names a commit and a path; `prep.ts` fetches that
pin on the benchmark box, and only the heavy group (our own apps) lives here.

## Prepared tree

The loader consumes a directory laid out like the survey's `apps/`:

```
<DIR>/<group>/<name>/PIN.json       { group, name, source } — whatever fetched the source writes this
<DIR>/<group>/<name>/wrangler.jsonc
<DIR>/<group>/<name>/survey.json    the measured request; must match the manifest
<DIR>/<group>/<name>/worker.js      the app bundled to one ES module for workerd
<DIR>/<group>/<name>/workerd.capnp  optional: the app's workerd `worker` field, for bindings a plain module cannot have
<DIR>/<group>/<name>/.sproutboat/porffor-units/linux-x86_64-embedded-release/sprout.generated.js
```

Building it is `prep.ts`, the survey's own pipeline run on the box: fetch each `repo@sha` path (sparse checkout),
apply the survey's Wrangler translation and dummy bindings, `bun install` + the app's build step, then
`sproutboat build --standalone --emit-only` and an `esbuild` bundle for `worker.js`. `remote.sh setup` runs it when
`APP_SET=survey`. The loader never fetches and never builds; it rejects a tree whose `PIN.json`, `survey.json`,
`worker.js` or generated source does not match the manifest, so a stale or mixed tree cannot be measured.

`worker.js` runs in workerd as a plain module with the manifest's dummy secrets as text bindings. An app whose worker
needs KV, D1, a Durable Object, static assets or vars at startup may also ship a `workerd.capnp` file next to its
source: the file is the body of workerd's `worker = ( ... )` field, and every `__MODULE__` in it is replaced with the
embedded module's name, as in
`modules = [(name = "worker.js", esModule = embed "__MODULE__")], compatibilityDate = "2026-01-01"`. Two more
placeholders name services only the harness can create: `__ASSETS__` becomes the app's assets service
(`a<slot>-assets`, fed from `assets.directory`), and `__DO_STORAGE__` becomes its Durable Object disk. `bench.ts`
also adds the shared `kv`, `d1` and `r2` services once per config, only when a stanza uses them, and always passes
`--experimental` for a survey run.

```sh
bun benchmarks/release/appsets/survey/load.ts --print                 # 80 apps and their pins, no tree needed
bun benchmarks/release/appsets/survey/load.ts --apps "$B/memsurvey-apps" --verify
bun benchmarks/release/appsets/survey/load.ts --apps "$B/memsurvey-apps" --out "$B/survey-specs.json" --requests "$B/survey-requests.json"
```

## In a release run

`run.ts --app-set survey` (or `up.ts --app-set survey`, which passes `BENCH_APP_SET` through to `remote.sh`) makes
the compile step emit the survey specs instead of the 3,004 synthetic ones, and the memory (`mem`), apps-per-box
(`ladders`) and cold-start (`cold`) stages use the request table:

- **memory / apps-per-box**: each app is started and asked its own request; a row passes when every app answered
  HTTP and the scope saw no OOM kill. Survey numbers count an HTTP answer as the app being up, including the
  examples that answer 403 or 404 by their own rule, so the benchmark uses the same rule and records
  `verify: "answered"` in every row. The one exception is sproutd's own `404 app not found` (the exact body
  `app not found`): it means the request never reached an app, so it counts as a failure. The harness also sends its
  own `Host` header for sproutd, replacing any `host` in an app's request, because sproutd routes by Host. This
  measures memory and survival, not output correctness; the synthetic default keeps the exact-answer check.
- **cold start**: the server is spawned and the first survey app's boot path is polled to its first HTTP answer.
- **wake / load / cpu / idle**: not switched to the survey set in this change; they keep the synthetic programs.

The prepared tree is not in this checkout: `remote.sh setup` builds it at `$SURVEY_APPS` (default
`$B/memsurvey-apps`) with `prep.ts`, at the pinned commits, when `APP_SET=survey`.
`SURVEY_GROUPS=cf-examples,templates,heavy` and `SURVEY_INCLUDE_REFUSED=1` narrow or widen the selection.

Limits worth knowing before a run:

- The ladder is at most 80 apps (64 by default), not 3,000. `run.ts` chooses the survey steps accordingly.
- `tpl-d1` needs the template's migrations, `d1-heavy` needs its seed POST, and `tpl-r2-explorer` reads
  `ADMIN_PASSWORD` (the manifest's dummy). They are measured as the survey measured them; the notes say so.
- `analytics-engine` has no workerd row and is not in the default set; the same for the assets-only apps.
