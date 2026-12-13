# Changelog

Changes to sproutd are recorded here. Versions are dates in `YYYY.MM.DD` form (`YYYY.MM.DD.N` for a later release the same day), one per release; a release candidate adds `-rc.K` and is not a release; only the newest release is supported (see [SECURITY.md](SECURITY.md)).

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Entries are grouped under `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed` and `Security`, and the newest release comes first.

```markdown
## [2026.12.15]

### Added

### Changed

### Removed

### Fixed

### Security
```

## [Unreleased]

### Added

- Release candidates. A tag `vYYYY.MM.DD[.N]-rc.K` (for example `v2026.12.10.3-rc.1`) is built and published like a release, as a GitHub pre-release that is never the latest; the final release is tagged on the same commit as its last candidate. `scripts/install.sh` (`SPROUTD_VERSION`), `sproutd --version`, the compile kit and the release workflow accept the `-rc.K` suffix, and `latest` never installs a candidate. After a release is published, a new `gate` job in `release.yml` installs it from the public assets on a clean runner and compiles and serves real apps with it (`test/release-gate.sh`: a KV Worker, and the `cloudflare/templates` vite-react and durable-chat examples and the `honojs/examples` durable-objects example at pinned commits); a failure fails the run. The flow is in RELEASING.md.
- `sproutd serve --verbose` (or `SPROUTD_VERBOSE=1`) prints what a start used to print without being asked: the kit's compile notes, the notes about each app, the state directory, the admin API socket, the isolation report and the open provider's notice, and a line before each compile and for an app that is up to date.
- `SPROUTD_PORFFOR_FTL=on|off|auto` sets the JIT of the compiler's own process: `off` runs the Porffor compile with `BUN_JSC_useFTLJIT=0` (set for that child only, not for the daemon, the bundler or the link). On a host that gives the compile about one CPU the JIT's FTL threads compete with the compiler's main thread, and a cold compile of the shared runtime is 1.0 to 1.7 s faster with FTL off (a 4-vCPU VM, 7 paired runs: hello 6.6 to 5.4 s, a Hono + KV app 7.1 to 6.0 s; the compiled module is byte-identical); on a multi-core host it makes no difference. The default `auto` turns FTL off only when the process can use one CPU or fewer (its CPU affinity or its cgroup CPU quota says so) and keeps it on when that cannot be read; `on` always keeps it on. A VM that merely loses time to its neighbours looks like several CPUs from inside, so `auto` does not catch it: set `off` there.
- `sproutd list --json` prints one JSON document with every field of every app (id, state, pid, version, hosts and `pss_kib`) and the memory of the launcher and the daemon, with `null` where a value does not exist.

### Changed

- `sproutd serve --watch` restarts a compile when the source changes under it: the compile is stopped (its process tree, by the pid the loop recorded) and a new one starts from the newest source once that has held still, and a build is swapped in only if the source still hashes to what it compiled, so a stale build is never served. Each project compiles in its own job (`SPROUTD_WATCH_JOBS`; by default 2 at a time when the lower of `MemAvailable` and the cgroup memory limit is at least 2.5 GiB, else 1, because two compiles peak at about 2 GiB; 1 when neither can be read), so one project's restarts do not hold another's build back. With `inotifywait` (`inotify-tools`, Linux, optional) installed, a save is seen within about 0.3 s instead of the next poll; without it the loop polls each second as before, and `SPROUTD_WATCH=poll` forces that. The hash stays the truth: events only wake the loop. The loop also stops its compiles and `inotifywait` when `serve` exits.
- `sproutd serve --watch` links the app with `-O0` and without UBSan (`SPROUTD_LINK_OPT=dev`), so a rebuild after a save is faster for an app with real code. The module is about twice as large, runs slower and recurses to a shallower depth (5,000 frames work, 20,000 do not); `sproutd serve` without `--watch`, `sproutd build` and the release link are unchanged (`-O3`). `SPROUTD_LINK_OPT=release|dev` picks one either way, and a dev build and a release build never share a cached build.
- `wrangler.toml` is read, with the same fields, refusals and compatibility-date rule as `wrangler.json` and `wrangler.jsonc` ([#37](https://github.com/sproutboat/sproutd/issues/37)). The compile kit parses the TOML and writes the config as JSON beside the module, so the daemon still reads only JSON; a change to the `wrangler.toml` reaches the daemon through the compile `sproutd serve` runs at start and `--watch` runs on save. A TOML date or time value (an unquoted `compatibility_date = 2026-12-01`) is refused with its key.
- When a project has several config files, sproutd now reads the first of `wrangler.json`, `wrangler.jsonc`, `wrangler.toml`, as Wrangler does, and reads none of the others. Before, `wrangler.jsonc` won over `wrangler.json`.
- `sproutd list` prints a short table by default: APP, STATE (`awake` or `asleep`), PID and MEMORY, then `total (sproutd + N apps awake): X MiB`. MEMORY is the PSS of the app's worker in MiB, from `/proc/PID/smaps_rollup` (the figure of the idle PSS rows on the benchmarks page), and is empty with the PID while the app is asleep; the total adds the launcher, the daemon, the fork server and the awake apps. The version, the hostnames and the closing `ok N` line moved behind `--verbose` (or `SPROUTD_VERBOSE=1`), as for `sproutd serve`. A script that read the old `app NAME STATE pid:N ID HOST` lines should read `--json`. The daemon's admin socket `list` verb is unchanged.
- `sproutd serve` prints little, as workerd does. By default it prints one line for each app it compiled (`sproutd: compiled chat in 11 s`), `sproutd: serving N app(s) on http://127.0.0.1:8787`, and one line for each app and its hostnames, then what the apps print and any error. Errors and refusals are printed as before. The serving line no longer carries the isolation report; `sproutd isolation` and `--verbose` give it. Needs a new generation. `sproutd serve --help` says that `sproutd serve` compiles a project whose source changed.

### Deprecated

### Removed

### Fixed

- An `assets.directory` outside the project (`"assets": { "directory": "../shared-assets", "binding": "ASSETS" }`) now counts as source. The kit lists it in the `inputs` file as a `dir:<digest>  <path>` line when it bakes the files into the build, and the hash covers the digest, which is of every baked file's content and path (no dot-names, no root `_headers` or `_redirects`, no symlinks). Before, an edit to a file there, a new file or a deleted one left `sproutd serve` and `sproutd build` saying "up to date" and `serve --watch` did not rebuild. A file elsewhere beside it does not rebuild anything, and a directory inside the project is in the project walk already. `serve --watch` watches the whole directory, subfolders included (a third `inotifywait`; polling sees it as before). The hash format stays 3: a project that bakes no outside directory hashes as it did, and the kit changed, so a project with one compiles again once after the upgrade.
- A file an app imports from outside its project folder (a monorepo's `../shared/util.js`) now counts as source. The compile kit lists every file the bundler read (the CLI's `bundleHandler` reports them) in an `inputs` file beside the build, and the hash covers the content of each one, wherever it lives. Before, `sproutd serve` and `sproutd build` said "up to date" after an edit there and `serve --watch` did not rebuild. An edit to such a file, a new import of one (through the importing file) and a deleted one (it changes the hash; the compile then says what it cannot resolve) all rebuild; an outside file nothing imports does not. A file under `node_modules` is not listed: the lockfile stands for it, and for hoisted packages outside the project the nearest lockfile above them does. `serve --watch` watches the directories of those files too (a second `inotifywait`, restarted when the set changes; polling sees them as before). The first build of a project has no list yet and hashes the project alone. A project that imports nothing from outside hashes as it did, and a cached build is reused only while its outside files are the ones it read. The hash format is now 3, so every project compiles once after the upgrade (the kit changed too).
- The hash that decides whether a project needs a compile now covers what it missed: a symlinked file or folder in the project (its content, not the link), which wrangler file the build is for (`staging.jsonc` next to `wrangler.jsonc` was served the other's build), `SPROUTD_TARGET` and `SPROUTD_LINK_SPLIT_KB`, and the version of a Bun that is not sproutd's own. A build written inside its project (`sproutd build ./app --out ./app/dist`) and the `.sproutd/` state directory of an earlier sproutd no longer count as source, so they no longer trigger a compile. Every project compiles once after this release (the hash format changed).
- A Durable Object woken from hibernation whose constructor awaits only promises in `blockConcurrencyWhile()` (the Alchemy Effect bridge) now starts at once. The dispatch shim ran the promise jobs of a handler that answered synchronously, such as the hibernation wake, only at the next timer or I/O, so the object's gate stayed shut until the quiet tick (about 4 s) and the broadcast it then sent reached no socket. Needs a new generation.

### Security
