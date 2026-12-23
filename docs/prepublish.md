# Pre-publish gate

`build/prepublish-check.ts` runs in CI on every pull request (drafts included) and every push to `main` (the `Pre-publish gate` job in `.github/workflows/ci.yml`). It runs
five checks on the **working tree** (not history; the repository starts from a
fresh first commit) and prints a short report. It never edits product code and never prints a matched secret:
gitleaks findings are printed as `file:line` and rule id only.

```sh
bun build/prepublish-check.ts
# skip the Rust licence check on a machine without cargo-deny
bun build/prepublish-check.ts --skip-deny
# also check a list of moved paths (the Cloud repository's MOVED.json)
bun build/prepublish-check.ts --moved-json path/to/MOVED.json
```

Exit codes: `0` all checks pass, `1` at least one check failed, `2` only when `--moved-json` is
given without a file argument (a missing tool is reported as a failed check so the report is
uniform).

## What it checks

1. **Closed paths.** The tree must not hold a file that moved to the Cloud
   repository, the `deploy/adapter-rs/` directory, `prototype/`, `history/`, the
   archived notes and `benchmarks/` (only a `benchmarks/release/` harness may be
   there, at any depth). The moved files are listed in the script by the sha256
   of their lower-case path and of their content, so a renamed copy, a case
   variant or a file in a deeper or `out/` directory is caught too. Names such
   as `*hostile*`, `*quota*`, `proof-native-*`, `data-helper-*`,
   `sandbox-hardened*`, `NNN-*.md`, `architecture-review*` and `*red-team*` fail
   in any case, and so does a symlink. Only the top-level `.git/`, `out/`,
   `node_modules/` and `deploy/api-rs/target/` are skipped. With `--moved-json` the gate also fails when a
   path in that file exists or its hashes are missing from the script's lists,
   so the lists cannot drift. `test/prepublish-check.test.ts` covers these cases;
   CI runs both on every pull request (the `Pre-publish gate` job).
2. **Secrets (`gitleaks`).** Scans the tree with `.gitleaks.toml`, which extends
   the upstream rule set and adds the Sproutboat token prefixes (`sbk_`,
   `sbcloud_`, `sproutboat_`, `boat_`). Test fixtures and generated corpus
   files are allowlisted by path; product paths are not. The report is written,
   redacted, to `out/prepublish/gitleaks.json` (git-ignored).
3. **Rust licences (`cargo deny`).** Runs `cargo deny check licenses` in
   `deploy/api-rs` with `deploy/api-rs/deny.toml`. The allow-list is
   MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, Unicode-3.0, Zlib and
   MPL-2.0 (file-level weak copyleft). Anything else is a finding to review and
   record. Do not add it to the list silently. The full output is in
   `out/prepublish/cargo-deny.log`.
4. **Licence fields.** `package.json` and every tracked `Cargo.toml` must say
   `license = "Apache-2.0"` (`license-file` does not satisfy the check).
5. **Corpora.** The Cloudflare Workers examples must be fetched at the pinned
   commit in `test/fetch-examples.ts`, with no vendored copy under
   `test/corpus/`. `test/corpus/NOTICE.md` and `test/corpus/THIRD-PARTY.md`
   must exist, record the Cloudflare CC-BY-4.0 licence and the second corpus's
   MIT licences, and describe every entry under `test/corpus/`. A `benchmarks/release/` harness must
   not carry copied handlers.

## Installing the tools

The gate expects both tools on `PATH` (or `GITLEAKS=/path/to/gitleaks`):

```sh
# gitleaks 8.19 or newer; verified with 8.30.1
curl -sSL https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz | tar -xz -C /usr/local/bin gitleaks
# cargo-deny; version 0.16 or newer for licenses.version = 2; verified with 0.22.3
curl -sSL https://github.com/EmbarkStudios/cargo-deny/releases/download/0.22.3/cargo-deny-0.22.3-x86_64-unknown-linux-musl.tar.gz | tar -xz -C /tmp
install -m755 /tmp/cargo-deny-0.22.3-x86_64-unknown-linux-musl/cargo-deny /usr/local/bin/cargo-deny
```

On macOS the same release is `gitleaks_8.30.1_darwin_arm64.tar.gz` (or
`darwin_x64`). CI installs both at these versions in the `Pre-publish gate` job, each checked against its SHA-256.

## Limits

- History is not scanned. Run gitleaks over history separately if a branch is
  ever published in place (the fresh-repo cut has no history).
- `cargo deny` runs the licence check only. Advisories and duplicate-version
  bans are outside the pre-publish gate and no CI job runs them (run `cargo deny check` by hand); `deny.toml` still records
  the ban policy so a full `cargo deny check` behaves the same way.
- The corpora check verifies the fetch-and-pin design and the recorded
  licences; it cannot read the upstream licence at the pin. That stays a
  review step when a pin is bumped.
