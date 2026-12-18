# Releasing sproutd

`sproutd` ships as a dated version, like workerd: the version is the date,
`YYYY.MM.DD` (for example `2026.12.15`). There is no semver. A release is a
GitHub release with the runtime and the compile kit for each platform (Linux x86-64 and Linux arm64), and the release publishes a
container image for both (docs/container.md).

## Tag scheme

- A release tag is `vYYYY.MM.DD`, for example `v2026.12.15`.
- The release is named `sproutd YYYY.MM.DD`. Its runtime tarballs are `sproutd-YYYY.MM.DD-linux-x64.tar.gz` and
  `sproutd-YYYY.MM.DD-linux-arm64.tar.gz`, and its compile kits `sproutd-kit-YYYY.MM.DD.tar.gz` (x86-64, the name every release has had) and
  `sproutd-kit-YYYY.MM.DD-linux-arm64.tar.gz`. The images are `ghcr.io/sproutboat/sproutd:YYYY.MM.DD` (with the compiler) and
  `:YYYY.MM.DD-slim` (serve only). Releases before the one that added arm64 have the x86-64 files only.
- The version is the UTC date the release ships. The first release of a day is the plain date (`v2026.12.10`); a later release on the same day adds `.1`, `.2` and so on (`v2026.12.10.1`). `sort -V` orders final releases: 2026.12.10 < 2026.12.10.1 < 2026.12.11.
- A release candidate adds `-rc.K` to the version it is a candidate for: `v2026.12.10-rc.1`, `v2026.12.10.3-rc.2`. K is a positive integer without leading zeros, and only the lower-case `-rc.` is a candidate (`-rc.0`, `-rc.01`, `-rc`, `-RC.1`, `-rc.1.2` and `-beta.1` are not versions). A candidate sorts before its own final release, as a semver pre-release does: 2026.12.10-rc.1 < 2026.12.10-rc.2 < 2026.12.10 < 2026.12.10.1-rc.1 < 2026.12.10.1. Do not use `sort -V` to order candidates: it does not implement pre-release ordering.
- A candidate is a GitHub **pre-release** and is never "latest": the installer's lookup of the latest release (no version given, or `--version latest`) and the releases page's latest badge never point at one, and the installer refuses a latest that is a candidate. Installing one takes its version, `--version 2026.12.10-rc.1` or `SPROUTD_VERSION=2026.12.10-rc.1`. Files are named as for a final release (`sproutd-2026.12.10-rc.1-linux-x64.tar.gz`).
- The final release of a candidate is tagged on the **same commit** as its last candidate, with the version of the UTC day it ships: the candidate's version without the suffix when it ships the same day (`v2026.12.12-rc.1` -> `v2026.12.12`), the ship date when it is promoted on a later day (`v2026.12.12-rc.1` promoted on 12-13 -> `v2026.12.13`). The tarballs are not the same bytes (the version is inside them), so the final is built again and the gate runs again on its assets. Everything the release needs, the CHANGELOG entry included, is on that commit before `-rc.1` is tagged.
- Tags are immutable: once a release is published it is never edited or replaced.
  A change is a new date, so a new tag.

## How a release is made

Pushing a tag that matches `vYYYY.MM.DD[.N][-rc.K]` runs `.github/workflows/release.yml`,
which does this automatically, for a candidate and for a final release alike:

1. Builds the open-mode `sproutd` binary for Linux x86-64 on a GitHub-hosted runner (`ubuntu-latest`) and for Linux arm64 on one
   (`ubuntu-24.04-arm`), each natively and from the pinned toolchain (the same build `ci.yml` runs, verified against
   `inputs/expected.json` and `inputs/expected-aarch64.json`).
2. Runs the `sproutd serve` smoke (`test/sproutd-serve-smoke.ts`) on each: it serves a `wrangler.jsonc` app and curls it.
3. Packs `sproutd` and its runtime (`module-a.so`, `module-b.so`, `libsprout-native.so`), the front command `bin/sproutd`
   (`scripts/sproutd`), and the licence files (`LICENSE`, `NOTICE`, `THIRD-PARTY.md`) into one tarball per architecture, and writes its SHA-256
   (`scripts/stage-release.sh`, the script `ci.yml` packs with too).
4. Packs each architecture's compile kit (docs/kit.md) from its own generation: the x86-64 kit links x86-64 modules and the arm64 kit links aarch64 ones.
5. In a job that cannot write anything, checks every file (`scripts/check-release.sh`: checksums, the layout, that each daemon is built for its
   architecture, that each kit's manifest names every file it holds and carries its target and holds no daemon, and that no kit carries an
   internal name) and writes `sproutd-VERSION-checksums.json`: the SHA-256 and size of all four tarballs, which `scripts/install.sh`
   checks each download against.
6. Publishes the GitHub release with the four tarballs, their `.sha256` files and the checksums file as its assets. (No installer is attached: `scripts/install.sh` has no version in it, so a copy per release
   would be the same script. The release's own copy is the file at its tag: `https://raw.githubusercontent.com/sproutboat/sproutd/vVERSION/scripts/install.sh`,
   which the gate runs.) A candidate is published with `--prerelease --latest=false`; a final release as a normal release with `--latest=false`, made latest by the `mark-latest` job once its gates pass.
7. Records a SLSA provenance attestation (`actions/attest-build-provenance`) in a job of its own, over the four tarballs, the checksums file and
   `scripts/install.sh` as the tagged commit holds it. The tarballs and the checksums file are the published
   release assets; the installer is not an asset, so it is attested by its digest. On a private
   repository this job skips the attestation; re-run the job once the repository
   is public. Only the checksums file and the installer are new in the release after 2026.12.10.2: earlier releases attest the
   two tarballs only.
8. The release gate, in a job of its own on a clean GitHub-hosted Linux runner of each architecture, after the release is published
   (`test/release-gate.sh`, below). It installs the release from its public assets and compiles and serves real apps. A failure fails the run.
9. The container images (below): built from the release's own tarball and kit on a runner of each architecture, smoke-tested, pushed by digest, joined
   into one multi-arch tag, and tested again as pulled from the registry. `:latest` and `:slim` move only when a final release's gates have passed.

The workflow is triggered only by a pushed tag and never by `pull_request`, so a
fork's code cannot run it. It uses the automatic `GITHUB_TOKEN` (with `packages: write` only in the jobs that push images) and one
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

From a clean `main` that you have verified, with the CHANGELOG heading already cut for the ship date, tag the commit as the first candidate and push it. The heading is cut in a pull request on `main` before `-rc.1`: move the entries under `## [Unreleased]` to a new `## [VERSION] - YYYY-MM-DD` below it (the UTC ship date, the release's own version) and leave `## [Unreleased]` empty above it. Everything the release needs, the CHANGELOG heading included, is on that commit before `-rc.1`; if the ship date changes, re-cut the heading on a new commit and tag the next candidate. The push triggers the workflow:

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
- Nothing else points at the new version: once the gate has passed on the final release's assets, the release is already what the installer installs (see "The website and the installer" below). Update the docs that name a version, if any.
- **Release day, after the gate passed and the release is latest:** merge the release post on sproutboat.com (a blog post with `release: "VERSION"` in its front matter, prepared as a draft PR in sproutboat/site; merging it publishes the post and lights up the release line on /sproutd), set its real version and date first, and check it is live. Then post on X linking the post.
  - The post's title is only the version, `sproutd VERSION`; the features go in its dek (`description`), biggest first, e.g. "Server deploys with automatic rollback, sproutd service install, wrangler.toml, and rebuilds about 2× faster". The /sproutd release line reads "sproutd VERSION: <dek up to its first comma>".
  - The CHANGELOG heading was cut on the candidate commit before `-rc.1`; the release post's changelog link points at that heading's anchor (`CHANGELOG.md#VERSION---YYYY-MM-DD` with the dots of VERSION removed, as GitHub builds it).
  - The post's "Thanks to N contributors!" list comes from `bun scripts/contributors.ts vPREVIOUS...vVERSION --write` in the site repository.
  - Its address is `/blog/sproutd-<VERSION with dashes>` (`sproutd-2026-12-15`). The draft uses a placeholder version; on release day set the real one in `release`, `title`, the file and transcript folder names and `run_sprout_first` (the site's AGENTS.md, "Release posts", lists them; its tests check the title and file name).

A final release is published with `--latest=false`, so the installer (which installs GitHub's latest release) keeps installing the previous release while the final's gates run. When both gates (the release gate and the image gate, below) pass, the `mark-latest` job makes it latest and `mark-latest-images` moves `:latest` and `:slim` to it. If a gate fails, `mark-failed-final` marks the release a do-not-use pre-release and it never becomes latest (the last bullet below). To make a final latest by hand (for example after re-running a flaky gate): `gh release edit vVERSION -R sproutboat/sproutd --latest`.

### The release gate

`test/release-gate.sh VERSION` is the re-test, automated. It needs a clean Linux machine (x86-64 or arm64) with `curl`, `git`, Node 22 and `npm`; `release.yml` runs it on a GitHub-hosted runner of each architecture in the `gate` job. It writes nothing outside a scratch directory and runs with a fresh `HOME`. In order:

- It downloads `scripts/install.sh` from the tagged commit and runs it as a user does, with `SPROUTD_VERSION` set to the tag's version. That downloads the public release assets for the machine's architecture and checks them.
- It checks `sproutd --version` prints `sproutd VERSION`.
- `visits`: a Worker with a KV binding. `sproutd serve` compiles and serves it, and two requests answer `Visit 1.` and `Visit 2.`.
- Three examples at pinned commits, fetched and not edited: `vite-react-template` and `durable-chat-template` from `cloudflare/templates`, and `durable-objects` from `honojs/examples`. Their UIs are built with their own commands (`npm ci && npm run build`; the esbuild command in `wrangler.json` plus `--minify`). `durable-objects` ships only a `wrangler.toml`, so the equivalent `wrangler.jsonc` is written for it. They are served as one folder with `sproutd serve --experimental`, and each is requested by its `NAME.localhost:8787` host: `GET /api/` on the first answers `{"name":"Cloudflare"}`, `GET /` on the second is the chat page and a WebSocket on `/parties/chat/ROOM` echoes a message, and `/increment?name=A` on the third answers count 1, then count 2.
- Any failure fails the script, the job and the run, and prints the tail of the server logs.

By hand, on such a machine, against a published version: `bash test/release-gate.sh 2026.12.15-rc.1`. `GATE_REF` picks the ref the installer is fetched from, `GATE_KEEP=1` keeps the scratch directory, `GATE_DRY_RUN=1` only checks the version and prints the plan, and `GATE_PREPARE_ONLY=1` fetches and builds the apps on any machine and stops. The gate comes from the tagged commit, so a change to it takes effect with the next candidate.

Before the docs point at the new version, it is re-tested on a fresh Linux machine of each architecture. Installing is not enough: the
re-test must compile and serve a real app and answer requests. The gate does this; by hand it is:

- Install it: `curl -fsSL https://sproutboat.com/sproutd/install.sh | SPROUTD_VERSION=${VERSION} sh`.
- Check `sproutd --version` prints `sproutd ${VERSION}`.
- Write a Worker with a KV binding (a `wrangler.jsonc` and a fetch handler that counts visits in KV), run `sproutd serve ./app`, and
  `curl` it twice: the count goes up.
- If the re-test fails, the release stays where it is (tags are immutable): mark it a pre-release, put "Do not use" and the
  reason at the top of its notes, so GitHub's latest stays on the last good release, and ship a fixed one as the next version.
  For a final release the `mark-failed-final` job does this by itself when the gate fails; check it ran, then fix and cut the next
  candidate.

### The container images

Each release publishes two images to `ghcr.io/sproutboat/sproutd` (docs/container.md; the recipe is `docker/slim.Dockerfile`, `docker/full.Dockerfile` and `docker/build.sh`):

- `:VERSION` is the full image (daemon, compile kit, Bun) and `:VERSION-slim` the serve-only one, each a multi-arch index of `linux/amd64` and `linux/arm64`.
- Each architecture is built on a runner of that architecture, from the release's own runtime tarball and kit (the bytes the release publishes), tested
  with `test/container-smoke.sh` (the full image compiles an app, both images serve it, the slim one on a read-only root file system as uid 65532, a clean
  `docker stop`, state kept across a restart), and only then pushed, by digest. `images-manifest` joins the two digests under the version tags.
- The image gate pulls the published tags on a runner of each architecture and runs the same smoke test against them.
- `:latest` and `:slim` move in `mark-latest-images`, only for a final release and only after both gates passed. A release candidate has its version tags only.
- A package GitHub creates is private until it is made public: after the first release that publishes it, set `sproutd` public as an org owner
  with `gh api --method PATCH /orgs/sproutboat/packages/container/sproutd -f visibility=public` (or open
  `https://github.com/orgs/sproutboat/packages/container/sproutd/settings`, Danger zone, Change visibility, Public). Check
  `gh api /orgs/sproutboat/packages/container/sproutd --jq .visibility` prints `public` and that an anonymous GHCR token can read the tag.
  Nothing in the workflow can change the visibility; the release and image gates use `GITHUB_TOKEN`, so they pass while it is still private.
- On pull requests `ci.yml` builds both images for both architectures from the packed release files and runs the same smoke test, with nothing pushed.
- The Dockerfiles pin their base images (`debian:bookworm-slim`, `gcr.io/distroless/base-debian12:nonroot`) by the digest of the multi-arch index, and Bun by the version and SHA-256 in
  `scripts/install.sh`. To move a base, change the digest in both Dockerfiles; `docker buildx imagetools inspect IMAGE:TAG` prints it.

### The website and the installer

`sproutboat.com/sproutd/install.sh` is a copy of `scripts/install.sh` that the site repository keeps. It names no version: when a user runs it, it asks GitHub which release is the latest final one and installs that (`--version X` or `SPROUTD_VERSION=X` pins one). So a release needs nothing from the site: no dispatch, no sync workflow, no credential, and no release asset for the installer.

- **How it finds the latest.** It reads the redirect of `https://github.com/sproutboat/sproutd/releases/latest`, which GitHub points at the newest release that is not a pre-release and not a draft. That is a web page, not the API, so the API's 60 requests an hour per address does not apply (a shared office or CI address would hit it). If the redirect gives no answer it asks the API's `releases/latest`, and it says so in plain words when GitHub is unreachable or rate-limiting, with `--version X` as the way out.
- **What makes a release "latest".** The `mark-latest` job, after a final release's gate passes (finals are published with `--latest=false`). A candidate is never latest, and `mark-failed-final` marks a final whose gate failed a pre-release. To stop users getting a release, mark it a pre-release.
- **When the site's copy changes.** Only when the installer's logic changes, by a pull request to `scripts/install.sh` here and then a copy to `web/public/sproutd/install.sh` in the site repository, byte for byte. Both repositories pin the script's SHA-256 in a test (`test/install-script.test.ts` here, `test/sproutd-installer.test.js` there), so a change to the script fails the test until the hash is updated, and the site's test fails until the copy is. A release does not change it.
- **Pinned copy of a release.** `https://raw.githubusercontent.com/sproutboat/sproutd/vVERSION/scripts/install.sh` is the installer as that release was tagged; the gate runs it.

## Verifying a download

```sh
curl -LO "https://github.com/sproutboat/sproutd/releases/download/v${VERSION}/sproutd-${VERSION}-linux-x64.tar.gz"
curl -LO "https://github.com/sproutboat/sproutd/releases/download/v${VERSION}/sproutd-${VERSION}-linux-x64.tar.gz.sha256"
sha256sum -c "sproutd-${VERSION}-linux-x64.tar.gz.sha256"
tar -xzf "sproutd-${VERSION}-linux-x64.tar.gz"
```

On arm64, take `sproutd-${VERSION}-linux-arm64.tar.gz` and its `.sha256` file instead (and the kit `sproutd-kit-${VERSION}-linux-arm64.tar.gz`).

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
Bun from Bun's own GitHub release (`oven-sh/bun` `bun-v1.5.0`, `bun-linux-x64.zip`),
checks it against the SHA-256 pinned in the script (`BUN_SHA256`, as Bun's
`SHASUMS256.txt` gives it) and puts it in `<version>/bun/bun`, off `PATH`;
`bin/sproutd` compiles with it. To move to another Bun, change `BUN_VERSION` and
`BUN_SHA256` together, after checking the hash against that release's
`SHASUMS256.txt`, and the `bun-version` the workflows build the kit with.
`--no-bun` installs serve-only; `--use-system-bun` compiles with the `bun` on
`PATH` (1.5.0 or later). The installer needs `curl`, `tar` and `unzip` (`unzip` unpacks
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

The install-and-serve part of that is also run on every ready pull request, on both architectures and with no tag: `ci.yml` packs the release files
(`scripts/stage-release.sh`, `build/kit.ts`), checks them (`scripts/check-release.sh`), and `test/release-pack-smoke.ts` installs them with
`scripts/install.sh` from a local web server, compiles an app with the installed kit and serves it with the installed daemon, on a runner of the architecture of the files.

The release files are also attested: the build records SLSA provenance with
`actions/attest-build-provenance`, and `gh attestation verify` (GitHub CLI, signed in to GitHub) checks a
download against it (the arm64 files the same way):

```sh
gh attestation verify "sproutd-${VERSION}-linux-x64.tar.gz" -R sproutboat/sproutd
gh attestation verify "sproutd-kit-${VERSION}.tar.gz" -R sproutboat/sproutd
gh attestation verify "sproutd-${VERSION}-checksums.json" -R sproutboat/sproutd
```

The installer is attested too, though it is not a release asset. The attestation is by the file's digest, so it verifies a copy of
`scripts/install.sh` that is byte-for-byte the one at the tag, such as the raw file at the tag, or `https://sproutboat.com/sproutd/install.sh`
once the site's copy has been updated to that release's script (it changes only on release day, see "The website and the installer"):

```sh
curl -fsSL "https://raw.githubusercontent.com/sproutboat/sproutd/v${VERSION}/scripts/install.sh" -o install.sh
gh attestation verify install.sh -R sproutboat/sproutd
```

`scripts/install.sh` does not run this check itself: it checks the SHA-256 files and the checksums file, and a `curl | sh` script
cannot decide what to do when `gh` is missing, signed out, or the release is older than the attestation of its files.

## What a release contains

- The release has the runtime and the compile kit for Linux x86-64 and Linux arm64 (glibc, `linux-x64` and `linux-arm64` in the file names), and the
  container images for both.
- The release is the **open-mode** binary: `sproutd serve` runs the open sandbox
  provider (rlimits only; no per-app uids, cgroups, Landlock or seccomp). The
  hardened multi-tenant provider ships separately and is not part of the release.
- The daemon never compiles: `bin/sproutd` runs the compile kit, a separate
  tarball of the same release, before it starts the daemon.
