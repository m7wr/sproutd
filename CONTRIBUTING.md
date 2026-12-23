# Contributing to sproutd

Thanks for contributing. sproutd compiles Workers-style JavaScript to native code with Porffor and runs each app in its own process. Read [SECURITY.md](SECURITY.md) for the limits of open mode; the full test list and internals are in [AGENTS.md](AGENTS.md).

## Quick start checklist

You need [Bun](https://bun.sh) 1.4.5 (the version CI pins), a C++17 compiler, `bash` and network access for the pinned archives. The daemon runs on Linux (x86-64 and arm64); the build cross-compiles on macOS.

- [ ] Clone and install: `git clone https://github.com/sproutboat/sproutd.git && cd sproutd && bun install --frozen-lockfile`
- [ ] Typecheck and lint: `bun run typecheck && bun run lint:scripts`
- [ ] Build runtime and daemon: `bun run build out/ci` (downloads pinned Porffor, Zig, BearSSL and SQLite; fails if the result digests differ from `inputs/expected.json`)
- [ ] Run tests: `bun test test/a21-base-inputs.test.ts`; `bun test test/split-unit.test.ts`; a C++ header test with `c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/host-routes-test test/host-routes-test.cpp && /tmp/host-routes-test`. The exact CI list is in `.github/workflows/ci.yml`; more smoke tests are in [AGENTS.md](AGENTS.md). Daemon smokes need Linux, and some need root, cgroups or a loop device: do not run them on a machine you care about.
- [ ] Rust changes (`deploy/api-rs`): `(cd deploy/api-rs && cargo fmt && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked)`
- [ ] Generated files stay untouched: do not hand-edit `inputs/shared-prelude.js`, `inputs/expected*.json` or `test/corpus/**/*.generated.js` (origins are in `inputs/PROVENANCE.md`). If your change moves the native-host digest, leave `inputs/expected.json` and `inputs/expected-aarch64.json` alone: a maintainer updates them with the `.github/workflows/repin-native-host.yml` workflow.
- [ ] Open a **draft** pull request, one logical change per PR, and link the issue it fixes. Say in the description what you ran and what you saw; do not claim tests pass unless you ran them.
- [ ] Leave **Allow edits from maintainers** ticked on your pull request. A maintainer may push small fixes (a changelog line, wrapped lines, typos) to your branch, and will say in a comment what was changed. Larger changes stay with you.
- [ ] Keep secrets and other people's private data out of code, tests, logs and issues.
- [ ] Add a sign-off line to each commit with `git commit -s` (certifies the [Developer Certificate of Origin](https://developercertificate.org/)). Maintainers review sign-offs; CI does not enforce them.

## Pull request checks

The required checks are `Changed files`, `Pre-publish gate`, `Build + smoke x86-64`, `Build + smoke arm64`, `Rust API (fmt, clippy, test)` (when `deploy/**` changes) and `ASan C++ tests` (when native C++ changes). `Release install smoke *` and `Container images *` run on release-path changes and pushes to main. If checks wait for approval on a first pull request, a maintainer will approve the workflow run.

### Maintainers: repinning native-host digests

When `Build + smoke x86-64` or `Build + smoke arm64` fails because `native-host-open` differs, run the `.github/workflows/repin-native-host.yml` workflow for the PR:

```sh
gh workflow run repin-native-host.yml -f pr=<number>
```

It builds the PR ref read-only on both runners; download the `repin-pr-<number>` artifact and commit `expected.json` to `inputs/expected.json` and `expected-aarch64.json` to `inputs/expected-aarch64.json` on the PR branch (or apply `repin.patch`). The workflow never commits or pushes.

## Code of conduct

Read [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). It applies to issues, pull requests and all other project spaces.
