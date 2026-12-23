# sproutd

> [!WARNING]
> **sproutd is alpha.** Use it for small apps you trust on one Linux x86-64 or arm64 server with glibc. Do not use it yet for untrusted code, large server-rendered frameworks, CPU-heavy workloads (about 2.7 times workerd's time), or apps that need the unsupported features below.
>
> Partial or limited (full table: [COMPATIBILITY.md](COMPATIBILITY.md)): compatibility breadth (35 of 41 Cloudflare Workers examples and 8 of 26 real templates and Hono apps match workerd), `nodejs_compat` (a subset of Node modules), static assets (by default; `_headers`, `_redirects`, `.assetsignore` and `base_path` are refused without `--experimental`, and not applied with it), the Cache API, `HTMLRewriter`, Analytics Engine, streams, and computed `import()`/`require()`. Not supported: WebAssembly, `eval`/`new Function`, CommonJS entries, `XMLHttpRequest`, image resizing, Workflows, Tail Workers, Secrets Store, Containers, Browser Rendering, Hyperdrive, Workers VPC (`vpc_services`, `vpc_networks`), Vectorize, Workers AI and Email. Static data is limited to 526,128 bytes per app.
>
> Report bugs at [Issues](https://github.com/sproutboat/sproutd/issues). Report security problems privately as [SECURITY.md](SECURITY.md) describes (`security@sproutboat.com`).

sproutd runs Workers and Durable Objects from a `wrangler.jsonc` on one Linux
server. It compiles each app ahead of time to native code, so many apps fit in little
memory.

> **`sproutd serve` is not a sandbox for untrusted code.** It runs in open mode: each app
> runs as your user, limited by rlimits only. There is no file fence and no per-app user,
> and an app can open its own sockets and go around the egress rules (`egress-deny`
> included). Serve only code you trust, or run sproutd inside a VM or container of its own.
> See [Security](#security).

- **Compiled ahead of time.** Porffor, a JavaScript-to-C compiler, turns each app into a
  native module. There is no interpreter and no JIT at run time.
- **One process per app.** Apps share a pre-loaded runtime, and each runs in its own
  process. An idle app stops and wakes on its next request in a few milliseconds.
- **Low memory per app.** About 13.9 MiB for one app, against workerd's 54.4 MiB. A stopped app
  uses almost no memory.

## Install

On Linux x86-64 with glibc (sproutd and the Bun it compiles with are glibc programs: Alpine and
other musl systems, and NixOS without nix-ld, are not supported), with `curl`, `tar`, `tr`, `sed` and `sha256sum` or `shasum`, and `unzip`
(`unzip` is not needed with `--no-bun`). `--prefix DIR` must be an absolute path. Linux arm64 is supported on the same terms: the same command installs it there, and the files are
`sproutd-VERSION-linux-arm64.tar.gz` and `sproutd-kit-VERSION-linux-arm64.tar.gz`. To run sproutd in a container instead, see
[Run with Docker or Podman](#run-with-docker-or-podman).

```
curl -fsSL https://sproutboat.com/sproutd/install.sh | sh
```

The script ([scripts/install.sh](scripts/install.sh)) finds the newest final release when it runs
(a release candidate is never it; `--version 2026.12.14` or `SPROUTD_VERSION=2026.12.14` installs a
specific one), downloads the daemon and the compile kit from that GitHub release and checks both against the release's SHA-256 files. The installer
brings its own Bun for compiling: it downloads Bun 1.4.5 from Bun's GitHub release and checks it
against a pinned SHA-256. It installs everything under `~/.local` (`--prefix DIR` for another
place), with no sudo. `sproutd` goes to `~/.local/bin`; the daemon, the compile kit and Bun go
to `~/.local/share/sproutd/current`, and Bun is not put on your `PATH`. With `--no-bun` the
install is serve-only: it serves apps compiled elsewhere and compiles nothing. Serve a Wrangler
project (a `wrangler.jsonc` and its source):

```
sproutd serve ./hello
curl http://hello.localhost:8787/
```

`sproutd` compiles the project first, with its own Bun (the first compile also downloads Zig).
A later start with unchanged source compiles nothing. `--use-system-bun` compiles with the
`bun` on your `PATH` instead (1.4.5 or later).

To run sproutd as a service on a server, install it, then:

```
curl -fsSL https://sproutboat.com/sproutd/install.sh | sh
sproutd service install
```

`sproutd service install` writes a systemd **user** unit, `sproutd.service`, that runs
`sproutd serve ~/.local/share/sproutd/apps --state ~/.local/share/sproutd/state` on `127.0.0.1:8787` (`--listen [HOST:]PORT`
changes that), with its logs in `journalctl --user -u sproutd`. It needs systemd and a normal user, never uses sudo, and stops
with a message without systemd or as root. The service stops at logout and does not start at
boot until linger is on; the command turns it on when it may and otherwise prints the one line to run:
`sudo loginctl enable-linger $USER`. After an upgrade (run the installer again) run `sproutd service install` again: the apps and
the state stay, and the service restarts onto the new version. `sproutd service status` shows the unit, the address, the
folders, linger and whether `/ready` answers, and `sproutd service uninstall` removes the unit and keeps everything else. See
[docs/operations.md](docs/operations.md), section 7.

To install by hand instead, take `sproutd-VERSION-linux-x64.tar.gz` (`-linux-arm64` on arm64), the kit
`sproutd-kit-VERSION.tar.gz` (`sproutd-kit-VERSION-linux-arm64.tar.gz` on arm64) and their `.sha256` files from the
[releases page](https://github.com/sproutboat/sproutd/releases), then check and unpack them:

```
sha256sum -c sproutd-VERSION-linux-x64.tar.gz.sha256 sproutd-kit-VERSION.tar.gz.sha256
tar -xzf sproutd-VERSION-linux-x64.tar.gz
tar -xzf sproutd-kit-VERSION.tar.gz
sproutd-VERSION-linux-x64/bin/sproutd serve --use-system-bun ./hello
```

`bin/sproutd` finds the daemon beside it and the kit in `sproutd-kit-VERSION` next to the
daemon's directory. A hand install has no Bun of its own, so it compiles with
`--use-system-bun` (Bun 1.4.5 or later on `PATH`).

[RELEASING.md](RELEASING.md) shows how to verify a release's provenance.

## Run with Docker or Podman

Each release publishes two images, for `linux/amd64` and `linux/arm64`, on `ghcr.io/sproutboat/sproutd`. They run as a non-root user and
work on a read-only root file system. `:slim` (about 35 MB unpacked) serves apps that are compiled already. `:latest` also has the compile
kit and Bun, and compiles a project before it serves it. Compile an app with one and serve it with the other:

```
docker run --rm -v "$PWD/hello:/src:ro" -v apps:/apps -v sproutd-cache:/cache \
  ghcr.io/sproutboat/sproutd build /src --out /apps/hello
docker run -d -p 8787:8787 -v apps:/apps:ro -v sproutd-data:/data ghcr.io/sproutboat/sproutd:slim
curl -H 'Host: hello.localhost:8787' http://127.0.0.1:8787/
```

Podman takes the same commands. [docs/container.md](docs/container.md) has the folders, the permissions, stopping and health checks, the
memory a compile needs, how the first compile gets Zig, and a Dockerfile that builds an app image.

## Quickstart

A Worker that counts its visits in KV:

```
mkdir -p visits/src
cat > visits/wrangler.jsonc <<'EOF'
{
  "name": "visits",
  "main": "src/index.js",
  "compatibility_date": "2026-12-01",
  "kv_namespaces": [{ "binding": "KV", "id": "visits" }]
}
EOF
cat > visits/src/index.js <<'EOF'
export default {
  async fetch(request, env) {
    const n = Number((await env.KV.get("count")) ?? 0) + 1;
    await env.KV.put("count", String(n));
    return new Response(`Visit ${n}\n`);
  },
};
EOF
sproutd serve ./visits
```

In another terminal:

```
curl http://visits.localhost:8787/    # Visit 1
curl http://visits.localhost:8787/    # Visit 2
```

Apps are routed by host name, so the address `http://127.0.0.1:8787/` on its own has no app and answers 404: use the app's host name (`visits.localhost` here, or the names in its `routes`). Apps start asleep, wake on the first request and sleep again after 5 idle minutes by default (`--reap-ms N` sets the idle time in milliseconds).

`sproutd serve` takes a project (its directory or its `wrangler.json`, `wrangler.jsonc` or
`wrangler.toml`), a folder of projects, or apps compiled already. It compiles each project
whose source changed into `PROJECT/.sproutboat/build/sproutd/` (builds are also kept by
source hash in `${XDG_CACHE_HOME:-~/.cache}/sproutd/apps/`, so a restart with unchanged source starts at once; files the app imports from outside its folder, such as a monorepo's `../shared`, count as source),
then serves. It listens on `127.0.0.1:8787` by default. State (KV, D1, R2, Durable Objects)
lives in `PROJECT/.wrangler/state/sproutd/`, and secrets come from `.dev.vars` and
`secrets.env` beside the wrangler file.

```
sproutd serve ./apps                         # a folder of projects: each one that changed is compiled, all are served
sproutd serve --watch ./visits               # also recompile on save; a failed compile keeps the last build serving
sproutd build ./visits --out ./release/visits   # compile only, for CI
sproutd serve ./release                      # apps compiled already: served as they are, nothing compiled
```

With `--watch`, a save while a project compiles stops that compile and starts again from the newest
source, so a stale build is never swapped in, and a failed compile keeps the last build serving. Saves are seen at once
when `inotifywait` (the `inotify-tools` package, Linux; optional) is installed, and by polling each second when it is
not or when `SPROUTD_WATCH=poll` is set (network folders send no change events). Folders reached through symlinks are
not watched by `inotifywait`; a slower poll still picks them up.

With `--watch`, projects compile one at a time, or two at once when the host has about 2.5 GiB of memory to spare: the lower of `MemAvailable` and the cgroup memory limit, read from `/proc` and `/sys/fs/cgroup` on Linux. Two compiles at once peak at about 2 GiB, which a 1-2 GiB VPS cannot give. When neither can be read (macOS), it is one. `SPROUTD_WATCH_JOBS=N` sets it, and `--verbose` prints the number chosen. A plain `sproutd serve` compiles its projects one at a time before it starts the daemon.

A compile error prints the kit's reason (with the file and line when the compiler gives one)
and a link to [COMPATIBILITY.md](COMPATIBILITY.md), and exits non-zero.

`sproutd serve` prints little, as workerd does: a line for each app it compiled (`sproutd: compiled chat in 11 s`),
`sproutd: serving N app(s) on http://127.0.0.1:8787`, one line for each app and its addresses (`sproutd:   visits -> http://visits.localhost:8787/`), one line saying that apps are routed by host name (the bare `http://127.0.0.1:8787/` answers 404), then what the apps
print and any error. Add `--verbose` (or set `SPROUTD_VERBOSE=1`) to also see the compile notes, the notes about each app,
the state directory, the admin API socket and the isolation report.

The folders are watched: a new module hot-deploys. The new version takes over
between requests, and a module that fails to load leaves the old one serving. A small
operator API on a local socket gives status, apps, logs, tail and reload:

```
sproutd status
sproutd list
sproutd logs <id>
sproutd tail <id>
```

`sproutd status` prints one line with the version, the app count, the listen address and the uptime, then `state` and
`isolation` lines; `sproutd logs` and `sproutd tail` print lines, not JSON. `--json` keeps the JSON of each command
and an unknown app prints `no app named <id>` with `next: sproutd list`.

`sproutd list` prints one line for each app and a total:

```
APP     STATE   PID  MEMORY
chat    awake   412  9.8 MiB
visits  asleep
total (sproutd + 1 app awake): 41.3 MiB
```

MEMORY is the app's proportional set size (PSS) from `/proc/PID/smaps_rollup`, the figure the idle rows of
the benchmarks use; PID and MEMORY are empty while the app is asleep. The total adds the launcher, the daemon, the fork
server and the awake apps. `--verbose` adds each app's version, its own port (`dev.port`) and hostnames and a closing `ok N` line, and `--json`
prints one JSON document with every field.

`sproutd serve -h` lists every option and every wrangler field it reads. Full details are in
[docs/operations.md](docs/operations.md), section 6.

## How it works

```
             HTTP
               │
       ┌───────▼────────┐
       │    frontend    │  routes by hostname, queues requests
       └───────┬────────┘
               │ asks for workers
       ┌───────▼────────┐
       │  fork server   │  holds the pre-loaded runtime, never runs app code
       └──┬─────┬─────┬─┘
          │fork │fork │fork      each worker: its own process, loads its app's
       ┌──▼─┐ ┌─▼──┐ ┌▼───┐      compiled module (module.so)
       │app │ │app │ │app │
       └────┘ └────┘ └────┘
```

Workers fork from a process that already has the runtime loaded, so the runtime's memory is
shared between all apps. Each app pays only for the memory it changes. A worker handles up
to 8 requests at once. While one waits on `fetch()` or a timer, the others keep running.

## Supported features and gaps

sproutd runs Workers-style apps: `fetch`, `Request` and `Response`, `Headers`, streams,
WebSockets, KV, D1, R2, Durable Objects, queues, cron, `waitUntil`, static assets (by default; `_headers`, `_redirects`, `.assetsignore` and `assets.base_path` are refused without `--experimental`, and not applied with it) and a
working `crypto.subtle`. It passes 35 of 41 Cloudflare examples (34 with strict rules).

Gaps today:

- **No `eval` or `new Function`.** Ahead-of-time native code has no interpreter. A computed
  `import()` resolves only `cloudflare:workers` and `cloudflare:sockets`; a computed `require()`
  fails the request. Literal `import()` and `require()` are bundled and work.
- **ES module entries only.** An entry that only sets `module.exports` is refused at build.
- **No WebAssembly yet.**
- **Partial `nodejs_compat`.** A subset of Node modules works (`node:path`, `url`,
  `querystring`, and more). `cloudflare:node` is missing.
- **CPU-heavy code is slower than on workerd.** It takes 2.7 times workerd's time
  (geometric mean over 18 workloads). sproutd targets many small, mostly idle apps; hot
  loops run slower.
- **Compiling costs time and memory.** The first compile downloads a pinned Zig (about
  55 MB). After that, an app takes about 10 to 30 seconds and up to about 1 GB of RAM to
  compile. workerd needs no build step.
- **`Error.stack` has no frames.**

The full table is in [COMPATIBILITY.md](COMPATIBILITY.md).

### Limits

- **Linux only, x86-64 and arm64.** Releases up to 2026.12.14 are x86-64 only; this release publishes
  the arm64 build alongside it. There is no macOS or Windows daemon: compile there, serve on Linux.
- **About 1 MiB of static data per app.** Data compiled into a module (strings, large
  tables, inlined assets) has a 1 MiB region, and the shared runtime uses part of it, so an
  app has 526,128 bytes. An app over it is refused at compile with
  `static data exceeds module ABI region` ([#23](https://github.com/sproutboat/sproutd/issues/23)).
  Files that the daemon serves from `assets.directory` (an app whose worker does not read them through
  `assets.binding` or `run_worker_first`) are not compiled in and do not count: see the table in
  [docs/operations.md](docs/operations.md), "What counts toward the 526,128 bytes of static data".

### Known issues

- **Unknown keys in a Wrangler file are refused.** Wrangler only warns about a key it does not
  know; sproutd refuses it at compile (exit status 2). For an app that is already compiled, `sproutd serve` skips it
  with one `unknown field` line in its log, and the other apps start; when `sproutd serve` has to compile the project,
  it exits 1 before it starts the daemon
  ([#24](https://github.com/sproutboat/sproutd/issues/24)). Workaround: remove the key.

## Memory and speed

Measured on one Hetzner ccx33 (8 vCPUs, server pinned to one core) on 9 Dec 2026, against
workerd 2026-12-03. Each number is the median of 3 trials:

| | sproutd | workerd |
|---|---|---|
| 1 app, idle PSS | 13.9 MiB | 54.4 MiB |
| 100 apps, idle PSS | 146 MiB | 249.6 MiB |
| apps awake in a 1.5 GiB cap | 1,000 | 600 |
| apps awake in a 3 GiB cap | 2,000 | 1,300 |
| cold start p50 (first request to a stopped app) | 13.7 ms | 32.8 ms |
| CPU-heavy code (geometric mean, 18 workloads) | 2.7× workerd's time | 1× |

sproutd is behind workerd on CPU-heavy code, idle CPU with reaping off, wake p99, simple
request latency (by about 0.1 ms at the median), compatibility breadth, supported platforms
and maturity (a young repo on an alpha compiler). It is ahead on apps per server, memory per
app and cold start. The method, every row and where sproutd loses are on the
[benchmarks page](https://sproutboat.com/docs/benchmarks). The compatibility table is in
[COMPATIBILITY.md](COMPATIBILITY.md).

## Building from source

The daemon runs only on Linux (x86-64 and arm64). The build cross-compiles on macOS or Linux
(`SPROUTD_TARGET=aarch64-linux-gnu.2.31` builds the arm64 daemon):

```
bun build/build.ts out/gen
```

This builds the daemon (`native-host`) and the shared runtime into
`out/gen/generation/native-host/` from pinned inputs: Zig, BearSSL, SQLite, uWebSockets (with the toolchain's patches) and the patched
Porffor alpha 28 tree. It checks the result against known hashes.

The build needs the patched Porffor tarball, which comes from the public
`sproutboat/packages` repo. Exact steps are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Open mode runs apps you trust. Each app is native code that runs as your user, and the
limits that confine a worker are rlimits (memory, CPU, file descriptors). There is no
separate user and no kernel sandbox, and no file fence (every app can read your files, the state
directory and the other apps' data and secrets) and no per-app user. Apps are not stopped
from opening their own sockets, so a hostile app can go around the egress rules, including
`egress-deny`. Read [SECURITY.md](SECURITY.md) before you serve code you do not trust.
If you cannot trust the code, run sproutd inside a VM or container of its own.
To put it behind a host name on a server, read [docs/exposing.md](docs/exposing.md): the default bind, a reverse proxy that keeps the Host header, and Cloudflare Access.

## Repository

| Path | What's there |
|---|---|
| `src/` | The daemon |
| `build/` | Building the runtime and compiling app modules |
| `test/` | Smoke tests, security proofs and benchmarks (run on Linux) |
| `docs/` | operations, bindings, websockets, exposing, container, kit, telemetry, prepublish, glossary |
| `conformance/` | JavaScript conformance cases compared with workerd |
| `inputs/`, `vendor/` | Pinned inputs, with origins in `inputs/PROVENANCE.md` |

## Getting help

Questions go to [Discussions](https://github.com/sproutboat/sproutd/discussions). Bugs go to
[Issues](https://github.com/sproutboat/sproutd/issues). Report security problems privately, as
[SECURITY.md](SECURITY.md) describes.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). sproutd is licensed under Apache-2.0. See
[LICENSE](LICENSE).

## Sponsors

Boat sponsors the compute sproutd is built on: our coding agents and release tests run on Boat VMs.

<a href="https://boat.dev" rel="sponsored">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/sponsors/boat-white.svg">
    <img src=".github/sponsors/boat-color.svg" alt="Boat" height="40">
  </picture>
</a>
