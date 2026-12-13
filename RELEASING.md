# Releasing sproutd

`sproutd` ships as a dated version, like workerd: the version is the date,
`YYYY.MM.DD` (for example `2026.12.15`). There is no semver. A release is a
GitHub release with one asset per platform (today, Linux x86-64 only).

## Tag scheme

- A release tag is `vYYYY.MM.DD`, for example `v2026.12.15`.
- The release is named `sproutd YYYY.MM.DD` and the tarball
  `sproutd-YYYY.MM.DD-linux-x64.tar.gz`.
- The version is the UTC date the release ships. The first release of a day is the plain date (`v2026.12.10`); a later release on the same day adds `.1`, `.2` and so on (`v2026.12.10.1`). `sort -V` orders final releases: 2026.12.10 < 2026.12.10.1 < 2026.12.11.
- A release candidate adds `-rc.K` to the version it is a candidate for: `v2026.12.10-rc.1`, `v2026.12.10.3-rc.2`. K is a positive integer without leading zeros, and only the lower-case `-rc.` is a candidate (`-rc.0`, `-rc.01`, `-rc`, `-RC.1`, `-rc.1.2` and `-beta.1` are not versions). A candidate sorts before its own final release, as a semver pre-release does: 2026.12.10-rc.1 < 2026.12.10-rc.2 < 2026.12.10 < 2026.12.10.1-rc.1 < 2026.12.10.1. Do not use `sort -V` to order candidates: it does not implement pre-release ordering.
- A candidate is a GitHub **pre-release** and is never "latest": `SPROUTD_VERSION=latest` and the releases page's latest badge never point at one, and the installer refuses a `latest` that is a candidate. Installing one takes its version, `SPROUTD_VERSION=2026.12.10-rc.1`. Files are named as for a final release (`sproutd-2026.12.10-rc.1-linux-x64.tar.gz`).
- The final release of a candidate is tagged on the **same commit** as its last candidate, with the version of the UTC day it ships: the candidate's version without the suffix when it ships the same day (`v2026.12.12-rc.1` -> `v2026.12.12`), the ship date when it is promoted on a later day (`v2026.12.12-rc.1` promoted on 12-13 -> `v2026.12.13`). The tarballs are not the same bytes (the version is inside them), so the final is built again and the gate runs again on its assets. Everything the release needs, the CHANGELOG entry included, is on that commit before `-rc.1` is tagged.
- Tags are immutable: once a release is published it is never edited or replaced.
  A change is a new date, so a new tag.

## How a release is made

Pushing a tag that matches `vYYYY.MM.DD[.N][-rc.K]` runs `.github/workflows/release.yml`,
which does this automatically, for a candidate and for a final release alike:

1. Builds the open-mode `sproutd` binary for Linux x86-64 on a GitHub-hosted
   runner (`ubuntu-latest`), from the pinned toolchain (the same build `ci.yml`
   runs, verified against `inputs/expected.json`).
2. Runs the `sproutd serve` smoke (`test/sproutd-serve-smoke.ts`): it serves a
   `wrangler.jsonc` app and curls it.
3. Packs `sproutd` and its runtime (`module-a.so`, `module-b.so`,
   `libsprout-native.so`), the front command `bin/sproutd`
   (`scripts/sproutd`), and the licence files (`LICENSE`, `NOTICE`, `THIRD-PARTY.md`) into one tarball and writes its SHA-256.
4. Packs the compile kit (`sproutd-kit-VERSION.tar.gz`, docs/kit.md) and checks it.
5. Writes `sproutd-VERSION-checksums.json`: the SHA-256 and size of both tarballs,
   which `scripts/install.sh` checks each download against.
6. Publishes the GitHub release with the two tarballs, their `.sha256` files and
   the checksums file as its assets. A candidate is published with `--prerelease --latest=false`; a final release as a normal release.
7. Records a SLSA provenance attestation over the tarballs
   (`actions/attest-build-provenance`) in a job of its own. On a private
   repository this job skips the attestation; re-run the job once the repository
   is public.
8. The release gate, in a job of its own on a clean GitHub-hosted Linux x86-64 runner, after the release is published
   (`test/release-gate.sh`, below). It installs the release from its public assets and compiles and serves real apps. A failure fails the run.

The workflow is triggered only by a pushed tag and never by `pull_request`, so a
fork's code cannot run it. It uses the automatic `GITHUB_TOKEN` and one
repository secret, `KIT_PRIVATE_NAMES`. That secret is a list of names and holds no
credential (see "Cutting a release").

## Production generations

The generation a Sproutboat Cloud host runs is not released from this repository: the Cloud's own build produces it, with `SPROUTD_PROVIDER=hardened`.
Releases from this repository are open mode only. What this repository guarantees to that build:

- `SPROUTD_PROVIDER=hardened` fails the build when the hardened provider (outside this repository) is absent, and does not build the open provider in its place, and pins the
  host to the `generation` digests in `inputs/expected.json`.
- The provider is recorded in the generation's `manifest.json` and `native-host/manifest.json`. Without the variable the build follows the tree
  (hardened when the header is there, open otherwise); an open build is pinned to `native-host-open` and records `"provider":"open"`.
- `SPROUTD_REQUIRE_CLOSED=1` makes every smoke that would skip on a missing closed fixture fail instead, and makes the host build fail on a missing
  host-only proof fixture, so a build that lost a closed file cannot pass.

## Cutting a release

The compile-kit check in `release.yml` reads a list of names that must not appear in a kit from the Actions **secret** `KIT_PRIVATE_NAMES`
(a regular expression), and fails when it is not set. Set it once per repository. It must be a secret: GitHub prints a variable's value in a step's
`env:` in the public log, and only a secret is masked. The check prints `file:line` only, never the matched text.
A fork has no such secret, so the release workflow fails there by design.

From a clean `main` that you have verified, tag the commit as the first candidate and push it. The push triggers the workflow:

```sh
VERSION=2026.12.15                    # today's UTC date; .N after it for a later release the same day
git tag "v${VERSION}-rc.1"
git push origin "v${VERSION}-rc.1"
```

Watch the `release` run at
`https://github.com/sproutboat/sproutd/actions/workflows/release.yml`. When it
finishes, the release is at `https://github.com/sproutboat/sproutd/releases`.

The flow, one candidate at a time:

- Cut `v${VERSION}-rc.1`. The workflow builds it and publishes a pre-release, then the gate (below) runs on the published assets.
- If the gate fails, nothing points at the candidate and nothing needs undoing. Fix on `main`, tag `v${VERSION}-rc.2` on the fixed commit, and read the gate again. A fix is a new commit, so the candidate number goes up; a candidate tag is never moved or re-used.
- When a candidate passes, tag the final release, `v${VERSION}`, on **the same commit** as that candidate, and push it:
  `git tag "v${VERSION}" "v${VERSION}-rc.K^{commit}"`. Do not add commits between the candidate and the final.
- The workflow builds the final release again from that commit (it is not the same files: the version is inside them) and the gate runs again on the final release's assets.
- Only when the gate has passed on the final release's assets: move the website installer's `DEFAULT_VERSION`, `scripts/install.sh` and the docs to the new version.

A final release is published as the latest release when its build finishes, before its gate has run. If the gate fails on a final release, mark it a do-not-use pre-release (the last bullet below) before anyone installs it.

### The release gate

`test/release-gate.sh VERSION` is the re-test, automated. It needs a clean Linux x86-64 machine with `curl`, `git`, Node 22 and `npm`; `release.yml` runs it on a GitHub-hosted runner in the `gate` job. It writes nothing outside a scratch directory and runs with a fresh `HOME`. In order:

- It downloads `scripts/install.sh` from the tagged commit and runs it as a user does, with `SPROUTD_VERSION` set to the tag's version. That downloads the public release assets and checks them.
- It checks `sproutd --version` prints `sproutd VERSION`.
- `visits`: a Worker with a KV binding. `sproutd serve` compiles and serves it, and two requests answer `Visit 1.` and `Visit 2.`.
- Three examples at pinned commits, fetched and not edited: `vite-react-template` and `durable-chat-template` from `cloudflare/templates`, and `durable-objects` from `honojs/examples`. Their UIs are built with their own commands (`npm ci && npm run build`; the esbuild command in `wrangler.json` plus `--minify`). `durable-objects` ships only a `wrangler.toml`, so the equivalent `wrangler.jsonc` is written for it. They are served as one folder with `sproutd serve --experimental`, and each is requested by its `NAME.localhost:8787` host: `GET /api/` on the first answers `{"name":"Cloudflare"}`, `GET /` on the second is the chat page and a WebSocket on `/parties/chat/ROOM` echoes a message, and `/increment?name=A` on the third answers count 1, then count 2.
- Any failure fails the script, the job and the run, and prints the tail of the server logs.

By hand, on such a machine, against a published version: `bash test/release-gate.sh 2026.12.15-rc.1`. `GATE_REF` picks the ref the installer is fetched from, `GATE_KEEP=1` keeps the scratch directory, `GATE_DRY_RUN=1` only checks the version and prints the plan, and `GATE_PREPARE_ONLY=1` fetches and builds the apps on any machine and stops. The gate comes from the tagged commit, so a change to it takes effect with the next candidate.

Before the website or the docs point at the new version, it is re-tested on a fresh Linux x86-64 machine. Installing is not enough: the
re-test must compile and serve a real app and answer requests. The gate does this; by hand it is:

- Install it: `curl -fsSL https://sproutboat.com/sproutd/install.sh | SPROUTD_VERSION=${VERSION} sh`.
- Check `sproutd --version` prints `sproutd ${VERSION}`.
- Write a Worker with a KV binding (a `wrangler.jsonc` and a fetch handler that counts visits in KV), run `sproutd serve ./app`, and
  `curl` it twice: the count goes up.
- Only then move the website installer's `DEFAULT_VERSION`, `scripts/install.sh` and the docs to the new version.
- If the re-test fails, the release stays where it is (tags are immutable): mark it a pre-release, put "Do not use" and the
  reason at the top of its notes, so GitHub's latest stays on the last good release, and ship a fixed one as the next version.
  For a final release the `mark-failed-final` job does this by itself when the gate fails; check it ran, then fix and cut the next
  candidate.

## Verifying a download

```sh
curl -LO "https://github.com/sproutboat/sproutd/releases/download/v${VERSION}/sproutd-${VERSION}-linux-x64.tar.gz"
curl -LO "https://github.com/sproutboat/sproutd/releases/download/v${VERSION}/sproutd-${VERSION}-linux-x64.tar.gz.sha256"
sha256sum -c "sproutd-${VERSION}-linux-x64.tar.gz.sha256"
tar -xzf "sproutd-${VERSION}-linux-x64.tar.gz"
```

The tarball expands to a directory holding the daemon as `sproutd` (a symlink to
`native-host`, the same executable under the name that selects the `serve`
front door) plus the runtime libraries it needs (`module-a.so`, `module-b.so`,
`libsprout-native.so`), `bin/sproutd`, the front command users run, and the licence
files `LICENSE`, `NOTICE` and `THIRD-PARTY.md` (the release fails if any is missing or
empty; the binaries embed MIT and BSD code whose notices must travel with them). The
daemon finds its runtime next to itself, so the directory can live anywhere.

`bin/sproutd` (`scripts/sproutd`, POSIX sh) is what the installer links to
`~/.local/bin/sproutd`. For `serve` and `build` it compiles each Wrangler
project whose source changed with the kit into
`PROJECT/.sproutboat/build/sproutd/`, keyed by a hash of the source and the kit,
then runs `../sproutd`; apps compiled already are served with no Bun. Every other
command goes to the daemon unchanged. It is written in sh, so serving prebuilt apps
needs nothing but the release.

The kit runs on Bun. The release does not ship one: `scripts/install.sh` downloads
Bun from Bun's own GitHub release (`oven-sh/bun` `bun-v1.4.5`, `bun-linux-x64.zip`),
checks it against the SHA-256 pinned in the script (`BUN_SHA256`, as Bun's
`SHASUMS256.txt` gives it) and puts it in `<version>/bun/bun`, off `PATH`;
`bin/sproutd` compiles with it. To move to another Bun, change `BUN_VERSION` and
`BUN_SHA256` together, after checking the hash against that release's
`SHASUMS256.txt`, and the `bun-version` the workflows build the kit with.
`--no-bun` installs serve-only; `--use-system-bun` compiles with the `bun` on
`PATH` (1.4.5 or later). The installer needs `curl`, `tar` and `unzip` (`unzip` unpacks
Bun's zip, so `--no-bun` does without it; busybox's `unzip` also works). With no `unzip`, it
stops before downloading anything and names the install command for the distribution
(`/etc/os-release`).

```sh
./sproutd-${VERSION}-linux-x64/bin/sproutd serve /path/to/your/app   # a project, a folder of projects, or apps compiled already
```

### Trying a release before the tag

A practice release from a private scratch repository (a throwaway tag, its own
`KIT_PRIVATE_NAMES` placeholder, the attestation step skipped on a private repo),
installed on a fresh Linux x86-64 VM with `SPROUTD_VERSION=<tag date>`,
`SPROUTD_DOWNLOAD_BASE=<a local copy of the assets>` and the test hatch
`SPROUTD_ALLOW_HTTP=1`, then: `sproutd serve ./visits` (compile, `curl` twice),
a restart (no compile), an edit (a compile), `sproutd build` and `sproutd serve`
of the output with no Bun at all, a deliberate compile error, `--use-system-bun`
with an old Bun refused, and a tampered Bun zip (`SPROUTD_BUN_DOWNLOAD_BASE`)
refused with nothing installed.
Delete the tag, the release, the branch and the secret afterwards.

The tarball is also attested: the build records SLSA provenance with
`actions/attest-build-provenance`, and `gh attestation verify` checks a
download against it:

```sh
gh attestation verify "sproutd-${VERSION}-linux-x64.tar.gz" --repo sproutboat/sproutd
```

## What a release contains

- The release is the **open-mode** binary: `sproutd serve` runs the open sandbox
  provider (rlimits only; no per-app uids, cgroups, Landlock or seccomp). The
  hardened multi-tenant provider ships separately and is not part of the release.
- The daemon never compiles: `bin/sproutd` runs the compile kit, a separate
  tarball of the same release, before it starts the daemon.
