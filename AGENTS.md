# AGENTS.md

Orientation for contributors and their agents (code-reading tools, new contributors). Read
this file first.

To report a security problem, read [SECURITY.md](SECURITY.md).

## What this repo is

`sproutd` runs Cloudflare Workers-style JavaScript apps on one Linux server. Each app is
compiled ahead of time to native code with Porffor (a JavaScript-to-C compiler) and a C
toolchain. Apps share one pre-loaded runtime, and each runs in its own process. Idle apps
stop and start again on the next request.

This is the open build. `sproutd serve` runs apps in open mode: every app runs as your
user, confined by rlimits only (memory, CPU, file descriptors). There is no separate user,
cgroup, Landlock profile or seccomp filter. Serve apps you trust. [README.md](README.md)
has the design, and [docs/operations.md](docs/operations.md) section 6 has the details.

Three processes matter:

- **frontend**: single-threaded C++ process that every request passes through. It owns
  routing, queues and budgets. It has no privileges.
- **fork server**: forks workers from a pre-loaded runtime. It never runs app code. In open
  mode it needs no extra privileges.
- **worker**: one per app, the app's compiled module loaded into the runtime, confined by
  its limits. Workers are always forked, never exec'd.

## Layout

| Path | What it holds |
| --- | --- |
| `src/` | The daemon: frontend, fork server, egress, admin socket. `sproutd` is the same executable run under that name (`src/sproutd-serve.h`: serve a wrangler.jsonc or a folder of compiled apps, hostname routing from `routes`, a folder watch that makes hot deploys; `src/sproutd-wrangler.h` reads the file). Docs: `docs/operations.md`, section 6 |
| `build/` | Building a runtime "generation" and compiling app modules (`build.ts`, `compile-app.ts`, `deps.ts` for the pinned inputs). None of it needs Python: the generation build (`build/a21/prepare-dynamic-template.ts`) and the app compile (`build/a21/compile-app.ts`: scan, pack, link) are TypeScript, scan and pack from `@sproutboat/toolchain`, vendored in `vendor/toolchain/a21/compile` |
| `test/` | Unit tests, smoke tests, security proofs and benchmarks (the daemon smokes run on Linux) |
| `conformance/` | JavaScript conformance cases compared with workerd |
| `docs/` | `operations.md` (config, limits, generations), `bindings.md`, `websockets.md` |
| `inputs/`, `vendor/` | Pinned inputs and the vendored toolchain, with origins in `inputs/PROVENANCE.md`. `inputs/shared-prelude.js` is generated, about 25,000 lines: skim it, do not review it line by line |
| `deploy/systemd/` | Unit files for the daemon |
| `docker/` | The container images: `slim.Dockerfile` (serve only), `full.Dockerfile` (with the compiler) and `build.sh`; docs in `docs/container.md` |

Read `README.md` (design and limits) and `docs/operations.md` first.

## Build and test on a clean machine

You need Bun 1.5.0 (the version CI pins), `bash` (the lint step runs `bash -n` on the
build scripts), a C++17 compiler, and network access to fetch the pinned
archives. The daemon runs only on Linux (x86-64 and arm64), but the build cross-compiles on macOS.

The build downloads the patched Porffor tarball from the public `sproutboat/packages` repo at the commit pinned in `build/deps.ts`, and checks it against the SHA-256 in `vendor/toolchain/vendor/porffor-patched.json`, so a fresh checkout needs no extra clone. If you already have a `packages` checkout and want to build offline, point `PACKAGES` at it (default `../sproutboat-packages`) and the build uses its copy instead:

```sh
git clone --depth 1 --filter=blob:none --sparse https://github.com/sproutboat/packages.git ../sproutboat-packages
git -C ../sproutboat-packages sparse-checkout set packages/toolchain/vendor
```

Then, from this repo (set `SPROUTD_CACHE` to move the download cache, default `~/.cache/sproutd`):

```sh
bun install --frozen-lockfile
bun run typecheck
bun run lint:scripts
bun test test/a21-base-inputs.test.ts
bun test test/a21-demand-names.test.ts
bun run build out/ci       # downloads pinned Porffor, Zig, BearSSL and SQLite, SHA-256 checked, then builds
```

`bun run build` compiles the runtime and the daemon into `out/ci/generation/native-host/`
and fails if the four result digests differ from `inputs/expected.json`. On a fresh macOS
arm64 checkout it took about two minutes and used about 0.8 GB (the output is a Linux
x86-64 ELF, so it cannot run on a Mac).

CI then runs, from the repo root, on Linux. On macOS the C++ unit tests work, but the tests
that run the built daemon stop with a message saying to run them on Linux. Each C++ test is
a single file compiled with `c++ -std=c++17 -Wall -Wextra -Werror`; see
`.github/workflows/ci.yml` for the exact lines and the full list: `Build + smoke x86-64` and
`Build + smoke arm64` run the build and smokes, `ASan C++ tests` recompiles the header tests with
sanitizers, `Rust API (fmt, clippy, test)` checks `deploy/api-rs`, `Pre-publish gate` runs the
release checks, and `.github/workflows/release.yml` builds tagged releases. The main tests:

- C++ unit tests in `test/`: `host-routes-test.cpp`, `fork-guard-test.cpp`,
  `config-dropin-test.cpp`, `state-root-test.cpp`, `gate-client-test.cpp`, `not-owner-test.cpp`, `shard-test.cpp`,
  `egress-limit-test.cpp`, `log-stamp-test.cpp`, `isolation-test.cpp`,
  `parent-guard-test.cpp`, `app-copies-test.cpp`, `sproutd-wrangler-test.cpp`,
  `assets-serve-test.cpp`, `app-ports-test.cpp`, `listen-probe-test.cpp`
- Bun tests and smokes against the built daemon:
  `test/fork-server-test.ts out/ci/generation`, `test/log-cap-smoke.ts ...`,
  `test/spin-smoke.ts ... --mode plain`, `test/init-timer-smoke.ts`,
  `test/deploy-drain-smoke.ts`, `test/sproutd-serve-smoke.ts out/ci/generation/native-host`, `test/app-ports-smoke.ts out/ci/generation/native-host`,
  `test/split-unit.test.ts`, `test/compile-levers-gate.ts out/ci/generation`

### Which tests need what

| Test | Needs | Without it |
| --- | --- | --- |
| Everything in the CI list above | the build, Bun, a C++ compiler | n/a |
| Other `test/*-smoke.*` scripts (egress, WebSockets, bindings, density) | Linux, often root, sometimes cgroup v2 delegation, kernel 6.7+ or XFS | Not run by CI. They are scripts, not suites, and do not skip by themselves. Do not run them on a machine you care about |

The tests need no database and no Sproutboat server. They run against a local daemon on
loopback, a fake admin socket and local listeners.

## Out of scope

- The qualification and benchmarking process (the qualification run, kept outside this repository, and the
  benchmark records it reads): it expects access to benchmark machines. Do not run it and
  do not try to reach hosts you do not own.
- Porffor itself, Zig, BearSSL, SQLite, uWebSockets, Landlock and seccomp as software.
  Report those upstream. A way to use them wrongly in our code is in scope.
- Denial of service by raw traffic volume and social engineering.

## House rules

- Never put secrets in tests, logs or reports. If you find a real credential, report it
  privately and do not use it.
- Do not run the daemon, the smokes or the build as root on a machine that holds anything
  you want to keep. The root smokes create users, cgroups and mounts.
- Cap what you start (`ulimit`, `systemd-run --scope -p MemoryMax=...`). A compile of a
  large app uses several hundred MB, and an uncapped one can take a small machine down.
- New scripts are written in Bun (TypeScript) or Rust, not Python. The Python files left in
  `test/` are old and are being ported.
- Do not kill processes you did not start (no `pkill` or `killall`). Record the PIDs you
  start and stop only those.
- Do not hand-edit generated files (`inputs/shared-prelude.js`, `inputs/expected.json`,
  `test/corpus/**/*.generated.js`). Their origin is in `inputs/PROVENANCE.md`.
- A change to native-host source/headers moves the open host digest. Maintainers repair
  `inputs/expected.json` and `inputs/expected-aarch64.json` with `bun run build out/ci --write-pins`
  on both targets or the `.github/workflows/repin-native-host.yml` workflow; see CONTRIBUTING.md.
