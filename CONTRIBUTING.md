# Contributing to sproutd

Thanks for contributing. sproutd is a Workers-compatible runtime: JavaScript is compiled ahead of time to native code with Porffor, and each app runs in its own process. This file covers how to build and test it, and what a good pull request looks like. Read [SECURITY.md](SECURITY.md) for the limits of open mode.

## Getting the code

```sh
git clone https://github.com/sproutboat/sproutd.git
cd sproutd
```

You need [Bun](https://bun.sh) 1.4.5 (the version CI pins), a C++17 compiler, `bash`, `python3` (only for the lint script and the generation build's template step) and network access to fetch the pinned archives. The daemon runs only on Linux (x86-64 and arm64); the build cross-compiles on macOS.

## Building

```sh
bun install --frozen-lockfile   # install pinned dependencies
bun run typecheck               # tsc -p .
bun run lint:scripts            # bash -n and py_compile over the build and test scripts
bun run build out/gen           # build the runtime and daemon, SHA-256 checked
```

`bun run build out/gen` downloads pinned versions of Porffor, Zig, BearSSL and SQLite, builds the daemon (`native-host`) and the shared runtime into `out/gen/generation/native-host/`, and fails if the result digests differ from `inputs/expected.json`.

The patched Porffor tarball comes from the public [`sproutboat/packages`](https://github.com/sproutboat/packages) repo; the build fetches it at a pinned commit and checks its SHA-256. To build offline, seed it from a sparse checkout next to this one:

```sh
git clone --depth 1 --filter=blob:none --sparse https://github.com/sproutboat/packages.git ../sproutboat-packages
git -C ../sproutboat-packages sparse-checkout set packages/toolchain/vendor
```

Then rebuild; the build finds the tarball at `../sproutboat-packages`. Set `PACKAGES=/path/to/sproutboat-packages` if you cloned it elsewhere, and `SPROUTD_CACHE` to move the download cache (default `~/.cache/sproutd`).

## Testing

```sh
bun test test/a21-base-inputs.test.ts              # template base inputs, no build output needed
bun test test/fork-server-test.ts out/gen/generation
bun test test/split-unit.test.ts
```

The C++ unit tests are single files compiled with `c++ -std=c++17 -Wall -Wextra -Werror`:

```sh
c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/host-routes-test test/host-routes-test.cpp
/tmp/host-routes-test
```

The smoke tests that run the built daemon need Linux and the built generation; several of them also need root, cgroups or a loop device. They are scripts rather than test suites and do not skip by themselves. Do not run them on a machine you care about. `.github/workflows/ci.yml` has the exact commands that run on every pull request.

## Pull requests

- Open a **draft** pull request and mark it ready for review when it is done.
- One logical change per PR. Link the issue it fixes, if there is one.
- Run the checks above locally before you push, and say in the description what you changed and what you verified. Do not claim tests pass unless you ran them.
- Do not edit generated files by hand (`inputs/shared-prelude.js`, `inputs/expected*.json`, `test/corpus/**/*.generated.js`); their origin is in `inputs/PROVENANCE.md`. If your change moves the native-host digest, you do not need to update `inputs/expected.json` or `inputs/expected-aarch64.json`: a maintainer repins them with the `.github/workflows/repin-native-host.yml` workflow.
- Do not include secrets or other people's data in code, tests, logs or issue reports.
- This is a small project, and review can take a few days.

### Maintainers: repinning the native-host digests

When `Build + smoke x86-64` or `Build + smoke arm64` fails because `native-host-open` differs, run the `.github/workflows/repin-native-host.yml` workflow for the PR:

```sh
gh workflow run repin-native-host.yml -f pr=<number>
```

It builds the PR ref on both runners read-only; download the `repin-pr-<number>` artifact and commit `expected.json` to `inputs/expected.json` and `expected-aarch64.json` to `inputs/expected-aarch64.json` on the PR branch (or apply its `repin.patch`). The workflow never commits or pushes.

## Developer Certificate of Origin

By contributing you certify the [Developer Certificate of Origin](https://developercertificate.org/) (DCO). Add a sign-off line to every commit:

```sh
git commit -s
```

This appends a `Signed-off-by: Your Name <you@example.com>` trailer with your commit's author. Maintainers check the sign-off during review; it is not enforced by CI.

## Code of conduct

Read [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). It applies to issues, pull requests and all other project spaces.
