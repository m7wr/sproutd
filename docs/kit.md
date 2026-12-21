# The compile kit

`sproutd` runs modules compiled ahead of time, so an app needs a compiler as well
as the daemon. The **compile kit** is that compiler in one tarball: everything a
machine needs to turn a Worker into `module.so`, with no sproutd checkout and no
Zig, Porffor or BearSSL installed.

One file per release and target, for every host:

```
sproutd-kit-<version>.tar.gz                  # links x86-64 modules, for the x86-64 daemon
sproutd-kit-<version>-linux-arm64.tar.gz      # links aarch64 modules, for the arm64 daemon
sproutd-kit-<version>.tar.gz.sha256           # sha256sum format, as the binary tarballs have (one for each kit)
```

`<version>` is the release's date version (`2026.12.22` for tag `v2026.12.22`; a release candidate is `2026.12.22-rc.1`),
the same version as `sproutd-<version>-linux-x64.tar.gz` and `sproutd-<version>-linux-arm64.tar.gz`. Each kit is built by
`.github/workflows/release.yml` from the same generation as the daemon of its architecture, so a
module compiled with a release's kit matches the daemon in that release. A kit links for the target in its `manifest.json`
(`"target"`); the x86-64 kit is the one every release before arm64 had, and a kit with no `target` is x86-64. The compile
refuses a `SPROUTD_TARGET` that names the other target, so an arm64 kit never produces an x86-64 module or the other way round.
Compiling on a machine of one architecture for a daemon of the other works: use the kit of the daemon's architecture.

## Using it

Most users never run the kit by hand: `sproutd serve ./my-app` and `sproutd build` (the
front command, `bin/sproutd` in the release, `scripts/sproutd` here) run it for a project whose
source changed and keep the result by source hash. By hand:

```sh
tar -xzf sproutd-kit-2026.12.22.tar.gz
cd sproutd-kit-2026.12.22
bun ./compile --wrangler ./my-app/wrangler.jsonc --out ./my-app/dist
sproutd serve ./my-app/dist
```

`bun` (1.3 or later; the release builds with 1.5.0) must be on `PATH`: the
kit runs its compile driver and the Porffor compiler on it. Nothing else is
needed; Zig is fetched on first use (below).

```
compile --wrangler <file> --out <dir> [--cache <dir>]
```

| Exit | Meaning |
| --- | --- |
| 0 | `--out` holds `module.so`, `wrangler.jsonc` and `build.json`, as `sproutboat build --target sproutd --out` writes them, and `inputs` (below) |
| 2 | **Refused**, nothing written. One JSON object per line on stderr: `{"reason": "...", "field": "..."}`. `field` is the wrangler field (`hyperdrive`, `durable_objects`, `assets.directory`, `main` …), `kit` for a tampered kit, or `arguments` |
| other | A crash, or a compile that hit its time limit (it says so and is worth one retry) |

`inputs` lists the files the app's bundle read that the front command's source hash does not walk from the
project folder: files imported from outside the project (a monorepo's `../shared/util.js`) and project
files the walk skips (`.dev.vars`, `.dev.vars.*`, `secrets.env`), one per line: the file's SHA-256, two
spaces, its real absolute path (`missing` instead of the SHA-256 for a file that is gone). The bundler is
the CLI's `bundleHandler`, which reports every file it read; the kit leaves out the project's own walked
files and what is under `node_modules` (a lockfile stands for it; for packages outside the project, the
nearest lockfile above them is listed instead, or the file itself when there is no lockfile). When the app binds its `assets.directory` and that directory is outside
the project (`"directory": "../shared-assets"`), one more line stands for it: `dir:`, the digest, two spaces, the
directory's real absolute path (`dir:missing` for one that is gone). The digest is the SHA-256 of the lines
`<sha256>  ./<path>` of the files the kit bakes (every file but dot-names, the root `_headers` and `_redirects`, and
symlinks; a path with a backslash or a newline is left out), sorted bytewise by path, so an edit, a new file and a
deleted one each change it. The file is empty when the app reads nothing from outside. The
front command keeps it beside the build and hashes those files with the project, so an edit to one rebuilds
the app; `serve --watch` also watches their directories (an assets directory with all its subfolders).

A refusal names the app or its wrangler file as the cause and says so in words meant for
a person. The kit refuses:

- a wrangler field `sproutd serve` has no engine for (`workflows`, `hyperdrive`,
  `tail_consumers`, `browser`, `containers`, … (the `U` rows of
  `sproutd serve -h`; `secrets_store_secrets` is one), and a field it does not know at all: a
  misspelt field must not be ignored. The message is ``<field>: sproutd has no engine for `<field>`:
  it is a Cloudflare product the daemon does not run``. `sproutd serve` itself accepts an app that
  is compiled already and whose wrangler file names such a field (it says so once with `--verbose`);
  only the compile refuses it;
- a Durable Object binding that names a class in another script;
- a `cloudflare:` module other than `cloudflare:workers` and
  `cloudflare:sockets` (the two a compiled handler has), and any other imports
  the bundler cannot resolve;
- an app the runtime cannot compile: no default export of a `fetch`/`scheduled`/
  `queue` object or a `WorkerEntrypoint` class, or a malformed
  `compatibility_date` (a missing or older one is raised to the floor, not
  refused);
- static assets the worker reads (`assets.binding`, or `run_worker_first`) that
  do not fit in the module's static data (sproutd has no asset store
  behind the worker). The budget is derived from the generation the kit carries:
  the 1,048,576-byte region, less the shared runtime's data (`commonDataEnd` in the
  kit's `generation/manifest.json`), less a 65,536-byte margin, less the app's own
  code and strings. A kit whose generation manifest does not state `commonDataEnd`
  skips that check and lets the compiler refuse. Either way the refusal names the
  assets (field `assets.directory`), and the room when the manifest states it. Files in `assets.directory` that the worker does not read are
  not compiled in and have no such limit; the table is in
  [operations.md](operations.md), "What counts toward the static data of a module";
- an app whose compile changes the shared runtime's code (the generation's ABI
  check): it would change what every app on the daemon runs;
- a kit file whose SHA-256 is not the one in `manifest.json`.

### How it compiles

The kit carries no copy of the source pipeline. It carries the pipeline's own
files, at pinned commits, and calls them:

- **`runtime/bundle.ts` and `runtime/node-shims.ts`**: `bundleHandler` and the
  node built-in shims from sproutboat/cli (`sproutboat build`'s bundler). The
  app is bundled exactly as the CLI bundles it: the two `cloudflare:` modules
  external, the `workerd`/`worker` export conditions from the sockets date, and
  a shim in place of each node built-in that Bun's browser target would otherwise
  polyfill (those polyfills declare `Buffer`, `process` and `URL` at the app's top
  level, which changes the shared runtime the app is compiled against);
- **`runtime/wrap.ts`**: `wrapNativeFetchHandler` from `@sproutboat/runtime`,
  at the `sproutboat/packages` commit the generation was built from. It rewrites
  `cloudflare:workers` (static, aliased and `import()`d) into the prelude's
  globals (`DurableObject`, `WorkerEntrypoint`, `RpcTarget`, `env`),
  `cloudflare:sockets` into `__sbSockets`, a remaining dynamic `import()` into
  `__sbDynamicImport`, `import.meta` into a stable object, and wraps the handler
  the prelude dispatches to, with transport `embedded` and `subtle: "auto"` as the CLI
  does;
- **`build/a21/compile-app.ts`**: the repo's own driver, with the same split
  link the CLI's `compileModule` asks for (`SPROUTD_LINK_SPLIT_KB=1024`, one job
  per core capped by free memory): without it a large app links as one
  translation unit on one core, which takes minutes where the split link takes tens of seconds.

So whatever `sproutboat build --target sproutd` compiles, the kit compiles, and
the ABI check (an app may not change the runtime every app shares) is the same
check.

Two consequences worth knowing:

- **Compatibility date.** The kit follows the CLI's rule: a Wrangler file's
  older or missing `compatibility_date` is raised to `WORKERS_COMPAT_FLOOR`
  (2026-11-22 today), because a Wrangler file always runs with
  Workers-compatible behaviour, and a later date is kept. The compile says so on
  stderr, in the CLI's own words:
  `compat: 2026-11-17 is Cloudflare's date: the build uses 2026-11-22, so handlers get (request, env, ctx) as on Workers`,
  or `compatibility_date: not set: using 2026-11-22 (Wrangler also picks a date for you)`.
  The value is read out of the CLI's pinned `wrangler-config.ts` when the kit is
  packed (`runtime/compat.ts`), so at pack time it is the CLI's own value.
- **Memory.** An Effect-style app (an Alchemy Worker) peaks at about **2.3 to
  2.9 GiB** of process-tree RSS while it compiles; a plain app at about 1 GiB.
  Budget 2.5 GB per concurrent compile, and prefer one at a time.

`--cache <dir>` moves the kit's cache (Zig, the BearSSL headers, the admission
results and the scratch tree of a failed compile) out of the kit directory. The
default is `<kit>/.zig/`, so the kit must be writable unless `--cache` is given.

## What is in it

```
sproutd-kit-<version>/
  manifest.json      { version, abi, interfaceSha256, buildId?, layoutContract?, target, compileIdentity, generationDigests, runtime, hostTargets, files: { path: sha256 } }
  compile            the entry (kit/compile.ts; run it with bun)
  LICENSE, NOTICE    how the kit may be copied: sproutd's Apache-2.0 text, and the notices of the
                     third-party code inside (Porffor, BearSSL, and the runtime files from the
                     sproutboat/packages and sproutboat/cli repositories, all MIT)
  THIRD-PARTY.md     the long form of NOTICE: every component's copyright line, licence and pin
  generation/        what the compile reads of a built generation
    manifest.json
    app-0/           the template app: its metadata, its C units (porf.h, porf_main.c,
                     the shared units), its prelude and worker.js
    compiler/        the patched Porffor tree the app is compiled with, and its LICENSE
    native-host/manifest.json
    native-host/module-a.so     the app module the generation links against: compile-app.ts
                                reads its presence to know the generation is built
  build/             the compile driver, copied as it is in the sproutd repo
    a21/compile-app.ts, a21/build-dynamic-apps.ts, link-app.ts, split-unit.ts, deps.ts
  vendor/toolchain/a21/compile/   the admission scanner and packer (scan, pack, c-text, …)
  bearssl/           the pinned BearSSL archive; deps.ts extracts the headers the link reads
  runtime/           the source pipeline, as the CLI and the runtime ship it:
    wrap.ts                    @sproutboat/runtime's wrapNativeFetchHandler
    bundle.ts, node-shims.ts   sproutboat/cli's bundler and node built-in shims
    sockets-date.ts, compat.ts, node_modules/@sproutboat/runtime/  the two dates, read from their pinned sources
    PROVENANCE.md              where each file came from, and its SHA-256
  porffor -> generation/compiler  the same compiler tree, under the name the contract gives it
  .zig/              created by the first compile: the pinned Zig for this host, and the cache above
```

The generation part is exactly what `build/a21/compile-app.ts` reads: the frozen
runtime's ABI (`manifest.json`, `app-0/metadata.json[.bin]`), the template app it
compares an app's compile against (`app-0/c/`, `app-0/{app,worker,shared-prelude,anchor-ns}.js`),
the compiler tree (`compiler/compiler/`, whose `render.js` also decides thunk arity),
`native-host/manifest.json`, which `packAdmitted` reads without the binaries, and
`native-host/module-a.so`, the module a generation links against (the driver also
reads its presence as "this generation is built").

The kit therefore **never** contains the daemon (`native-host`), its runtime
libraries (`libsprout-native.so`, `module-b.so`), the hardened sandbox,
`deploy/`, `benchmarks/`, `prototype/` or `history/`:
none of it is read to compile an app. `build/kit.ts` asserts it.

### Zig

Zig is not in the tarball: it is ~55 MB per host, and nothing else in the kit is
host-specific: the link targets the kit's own target (`x86_64-linux-gnu.2.31` or `aarch64-linux-gnu.2.31`) from
whatever machine runs the compile, so one tarball per target serves all of them. The first
`compile` fetches Zig 0.17.1 for the running host into `.zig/`, checks it against
the SHA-256 pinned in `build/deps.ts` (the same pins the release build uses, and
the ones ziglang.org publishes), and keeps Zig's licence files with it. The
hosts `hostTargets` names are `linux-x64`, `linux-arm64`, `macos-arm64` and
`macos-x64`. The first compile tries Zig's shuffled community mirrors from
`https://ziglang.org/download/community-mirrors.txt` (one attempt each), then
ziglang.org with the retries; every source is checked against the pinned
SHA-256. `SPROUTD_ZIG_MIRROR` pins one base that serves
`<mirror>/0.17.1/<archive>` as `ziglang.org/download` does instead of the
community list (a base with credentials, a query or a fragment in it is
refused, since the download URL is printed), `SPROUTD_ZIG` names a Zig 0.17.1
binary and skips the download, and `SPROUTD_ZIG_ARCHIVE` names a verified Zig
archive on disk. Every pinned-input download gives up after 150 seconds per
attempt with a message naming the URL; the final source gets three attempts by
default (retrying a timeout, a network error or an HTTP 408/429/5xx).
`SPROUTD_DOWNLOAD_TIMEOUT_MS` and `SPROUTD_DOWNLOAD_ATTEMPTS` change that.

A macOS-hosted compile produces the same Linux module (x86-64 with the x86-64 kit, aarch64 with the arm64 kit) as a Linux-hosted
one (same compiler, same target, same flags); whether the bytes are identical
across hosts depends on the toolchains and is not claimed.

## The manifest

```json
{
  "version": "2026.12.22",
  "abi": "3e9dad53…",
  "interfaceSha256": "5d02c1e8…",
  "buildId": "7a1c9f02…",
  "layoutContract": 2,
  "target": "x86_64-linux-gnu.2.31",
  "compileIdentity": "b41e0c77…",
  "generationDigests": {
    "abi": "…", "interfaceSha256": "…", "buildId": "…", "layoutContract": 2,
    "module-a.so": "…", "libsprout-native.so": "…", "native-host": "…"
  },
  "runtime": "bun>=1.3",
  "hostTargets": ["linux-x64", "linux-arm64", "macos-arm64", "macos-x64"],
  "files": { "compile": "…", "generation/manifest.json": "…" }
}
```

`abi` and `generationDigests` are the generation's four digests from the
release's `inputs/expected.json`; a module compiled by this kit loads on a daemon
with the same app ABI and no other. The 8-hex generation tag is the first 8 hex
digits of `abi`.

Design 069 splits what changed underneath from what app code depends on. `abi`
is the 64-hex app ABI: the sha256 of the generation's `app-0/app-abi.json`, which
holds the sha256 of `app-0/interface.json` (also the manifest's `interfaceSha256`),
the Porffor series and upstream commit, the sha256 of `porf.h` and
`sprout-app-abi.h`, the `SproutAppV1` layout constants and calling convention, and
the export table: the functions of the compiler-owned units (builtins, tz, intl,
temporal) with their C prototypes, flags and lengths in link order, the builtins
data image and zero size, and every global an app can name with its C type. The
compile refuses an app whose own code declares a symbol outside the export table
(an extern global, a function of another unit or a unit base), defines a
symbol that is not its own, or holds a line of a shape the compiler does not
write (an `#include` from inline C, for one), so a module can only bind to
what `abi` covers: the refusal is `{"field":"abi"}` naming the symbols
(`compile-app.ts` prints `import_rejected`). The packer also refuses a
generation whose `app-abi.json` does not describe its own header, layout and
calling convention, and an app whose compile gives a different export table. The kit refuses an `app-0/app-abi.json` whose
sha256 is not `abi`. `buildId` (64 hex) is the build provenance: prelude,
shared C files, shared data/static ranges, common bases, common function
count/list, common data/zero/name ends, the Porffor tree (upstream commit and
series), the two preludes and the Bun version that ran the compiler. `buildId` is never compared against
modules and is never a versions-index tag. `layoutContract` is the
`SproutAppV1` layout contract version, spelled as the number of
`SPROUT_APP_LAYOUT_CONTRACT` in `sprout-app-abi.h` (a positive integer, not a string). All three are copied from the generation's
`manifest.json`; a kit or generation manifest from before design 069 has no
`buildId` or `layoutContract` and is still accepted, and `generationDigests`
carries the two provenance fields only when the generation manifest has them, so
an older `inputs/expected*.json` without them still matches (a pin may add
`buildId`; the release freeze updates both files together).

`compileIdentity` is the compiler/driver identity of the kit: SHA-256 over the
sorted `[path, sha256]` pairs of `compile`, `build/**`, `vendor/**`, `runtime/**`
and `generation/compiler/**`. `scripts/sproutd` keys both the local build cache
(`project_hash`) and the kit cache directory (`kit-<hash>`, Zig, BearSSL headers,
admission results) on the kit's `abi` and `compileIdentity` (plus the options
that shape the module and `BUN_ID` for a non-bundled Bun) rather than the whole
`manifest.json`. A kit release that changes only the build id therefore reuses
already-compiled apps and the cache directory; an app ABI or compiler/driver
change compiles again. A kit manifest without both fields falls back to hashing
the whole manifest, as before.

`compile` checks every hash in `files` before it starts and refuses a kit that
does not match, so a truncated download or an edited file is caught before a
compile is spent. It also refuses malformed `buildId`/`layoutContract`/`compileIdentity`
fields and a `generation/manifest.json` whose `abi` (or repeated provenance)
disagrees with the kit manifest; compile diagnostics keep naming the 8-hex app
ABI.

## Building the kit

```sh
bun run build out/ci                              # the generation (release.yml does this)
bun build/kit.ts out/ci 2026.12.22                 # sproutd-kit-2026.12.22.tar.gz + .sha256 in ./
```

`build/kit.ts` refuses a generation whose four digests differ from
`inputs/expected.json` (`--allow-new` packs an unqualified one, as `bun run build`
needs it), refuses a version that is not `YYYY.MM.DD[.N][-rc.K]` (a release candidate adds `-rc.K`), and lists every file it
put in the tarball in `manifest.json`. `LICENSE` (the Apache-2.0 text) and
`NOTICE` (the third-party notices the MIT files in the kit require) and
`THIRD-PARTY.md` are packed at the root, and `compile` re-hashes all three like
every other file.

The pack is reproducible. The generation files it copies are normalised on the
way in: the build's absolute paths (checkout, cache, Zig, temporary tree)
become `<sproutd>`, `<cache>`, `<generation>` and `<tmp>`, and
`native-host/manifest.json`'s `createdUTC` becomes a fixed value. Every
file is written with one mode (0644, `compile` 0755), so the tar holds no
umask, mtime or owner of the packing machine (GNU tar: sorted names, epoch
mtimes, zeroed owners; a `tar` without those flags, as on macOS, cannot make
the same bytes). Two packs of one generation give the same tarball, and the
pack refuses a generation file that still names a home directory. Whether two
separate builds of the same commit also give the same tarball is not claimed:
what the release checks is two packs of the one generation it built.

Measured on 2026-12-08, generation `3e9dad53`, on an 8 vCPU cloud VM:

| | |
| --- | --- |
| tarball | 6.2 MB; 41 MB unpacked, 260 files; sha256 `2b824619…`, the same on the second pack of the one generation |
| pack (after the generation build) | 1.2 s |
| hello app, first compile | 17.6 s cold, 6.2 s warm; 30 KB module (`bd6fc0d0…`, the same on a second compile) |
| that module on `sproutd serve` | 200, `hello from the kit` |

Measured on 2026-12-07, generation `8764ffd9`, before the re-pin:

| | |
| --- | --- |
| plain app (`test/e2e/serve-bindings`), first compile | 16 s cold, 7 s warm; 58 KB module |
| a Worker with `DurableObject` and `WorkerEntrypoint` from `cloudflare:workers` | 7 s; 40 to 51 KB module |
| the Alchemy rooms bundle (Effect Worker + DO, 560 KB bundle) | 37 s warm, 223 s cold (Zig and BearSSL fetched, first link); 11.3 MB module |
| peak process-tree RSS, that bundle | 2.3 to 2.9 GiB |
| compile on macOS arm64 | 15 s cold (Zig for macOS fetched); the module was byte-identical to the Linux one and served on Linux x86-64 (a Durable Object counting) |
| Zig in `.zig/` after the first compile | ~455 MB unpacked |

The e2e suite `test/sproutd-serve-bindings-e2e.ts` passed 27/27 against a module
compiled by the kit alone, in a directory with no sproutd checkout, on that
generation.

## Not in this slice

- `sproutboat build --target sproutd --kit <dir|version>` (download, verify and
  cache the kit from a release) is the CLI's own change, built against this
  contract.
- `assets.directory` files are not copied into `--out`: `sproutd serve` serves
  them beside the wrangler file, as it does for the CLI's build.
- `version_metadata` is read and is not baked in, because there is no artifact digest here.
