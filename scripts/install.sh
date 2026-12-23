#!/bin/sh
# Install sproutd, the open-source Workers-compatible runtime (Linux x86-64 and arm64).
#   curl -fsSL https://sproutboat.com/sproutd/install.sh | sh
#   curl -fsSL https://sproutboat.com/sproutd/install.sh | sh -s -- --prefix DIR
#   curl -fsSL https://sproutboat.com/sproutd/install.sh | sh -s -- --version 2026.12.10    (pin a release instead of the latest)
#   curl -fsSL https://sproutboat.com/sproutd/install.sh | sh -s -- --no-bun     (serve-only: no compiler)
# Docs: https://sproutboat.com/docs/get-started/sproutd
#
# Installs the newest FINAL release of sproutboat/sproutd, found when the script runs (nothing in this file names a version; a
# release candidate is a GitHub pre-release and is never the latest). --version X or SPROUTD_VERSION=X pins one instead.
# Downloads the daemon and the compile kit from the GitHub release over https, checks both against the
# release's published SHA-256 files, downloads the pinned Bun the kit compiles with from Bun's own GitHub
# release and checks it against its pinned SHA-256, and installs them under PREFIX (default ~/.local):
#   PREFIX/share/sproutd/<version>/{daemon,kit,bun}   PREFIX/share/sproutd/current -> <version>
#   PREFIX/bin/sproutd -> current/daemon/bin/sproutd, the front command: it compiles a project with the kit when its
#   source changed, with current/bun/bun (sproutd's own Bun, never put on PATH), and runs the daemon,
#   current/daemon/sproutd. The binaries need glibc Linux, x86-64 or arm64 (not Alpine/musl, not NixOS without nix-ld).
#   On arm64 it takes the release's arm64 files (sproutd-VERSION-linux-arm64.tar.gz and sproutd-kit-VERSION-linux-arm64.tar.gz) and Bun's
#   aarch64 build; a release that has no arm64 files is refused with a message that says so.
# Needs curl, tar and unzip (not unzip with --no-bun). No sudo, no telemetry. Nothing is written outside PREFIX and a
# temp directory. To run sproutd as a service on a server afterwards: sproutd service install (a systemd user unit; no sudo).
#
#   --version X                           same as SPROUTD_VERSION=X (the flag wins)
#   SPROUTD_VERSION=<YYYY.MM.DD[.N][-rc.K]>|latest  release to install (default and `latest`: the newest final release, looked up on
#                                         GitHub when the script runs, never a release candidate)
#   SPROUTD_DOWNLOAD_BASE=<url>           directory that holds the release files, for a mirror (default: the GitHub release
#                                         download URL of the version). A mirror is not asked what is latest: it needs a version.
#   SPROUTD_NO_BUN=1                      same as --no-bun: no Bun, so no compiling; apps compiled already still serve
#   SPROUTD_BUN_DOWNLOAD_BASE=<url>       directory that holds bun-linux-x64.zip (bun-linux-aarch64.zip on arm64), for a mirror (default: Bun's GitHub release)
#   SPROUTD_ALLOW_HTTP=1                  TEST HATCH: with SPROUTD_DOWNLOAD_BASE / SPROUTD_BUN_DOWNLOAD_BASE, allow plain http
#   SPROUTD_GITHUB_WEB=<url>, SPROUTD_GITHUB_API=<url>   TEST HATCHES: stand-ins for https://github.com and https://api.github.com
#                                         (plain http only with SPROUTD_ALLOW_HTTP=1)
set -eu

REPO=sproutboat/sproutd
# The Bun the compile kit runs on: oven-sh/bun bun-v1.4.5, assets bun-linux-x64.zip and bun-linux-aarch64.zip, their SHA-256 as the
# release's SHASUMS256.txt gives them.
BUN_VERSION=1.4.5
BUN_SHA256_X64=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb
BUN_SHA256_ARM64=18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84

die() { printf 'sproutd install: %s\n' "$*" >&2; exit 1; }
# A version is the UTC date it shipped, plus .N (N = 1, 2, ...) for a later release on the same day, plus -rc.K (K = 1, 2, ...) for
# a release candidate: YYYY.MM.DD[.N][-rc.K]. N and K are positive integers without leading zeros.
date_version() {
  dv=$1
  case $dv in
    *-rc.*)
      case ${dv#*-rc.} in "" | 0* | *[!0-9]*) return 1 ;; esac
      dv=${dv%%-rc.*}
      ;;
  esac
  case $dv in
    [0-9][0-9][0-9][0-9].[0-9][0-9].[0-9][0-9]) return 0 ;;
    [0-9][0-9][0-9][0-9].[0-9][0-9].[0-9][0-9].[1-9]*) case ${dv#????.??.??.} in *[!0-9]*) return 1 ;; esac; return 0 ;;
  esac
  return 1
}

say() { printf '%s\n' "$*"; }

# How to install unzip here, by /etc/os-release ID and ID_LIKE (SPROUTD_OS_RELEASE: TEST HATCH, another os-release file).
unzip_hint() {
  f=${SPROUTD_OS_RELEASE:-/etc/os-release}
  ids=$(sed -n 's/^ID\(_LIKE\)\{0,1\}=//p' "$f" 2>/dev/null | tr -d '"\047' | tr '\n' ' ') || ids=
  case " $ids " in
    *" debian "* | *" ubuntu "*) echo "sudo apt install unzip" ;;
    *" fedora "* | *" rhel "* | *" centos "*) echo "sudo dnf install unzip" ;;
    *" arch "*) echo "sudo pacman -S unzip" ;;
    *" suse "* | *" opensuse "* | *" sles "*) echo "sudo zypper install unzip" ;;
    *) echo "install unzip with your package manager" ;;
  esac
}

# The version of the newest final release of REPO, asked of GitHub now. Prints it, or dies saying why.
# The answer comes from the redirect of https://github.com/REPO/releases/latest: GitHub points it at the newest release that is
# not a pre-release and not a draft, so a release candidate is never it. That is a web page and not the API, so it has no
# rate limit of 60 requests an hour per address (a shared office, CI or NAT address hits that), and it needs no token. Only the
# Location header is read, nothing is followed. If it gives no answer, the API's releases/latest is asked, which says the same
# in JSON, and its rate-limit answer gets its own message.
latest_version() {
  web=${SPROUTD_GITHUB_WEB:-https://github.com}; web=${web%/}
  api=${SPROUTD_GITHUB_API:-https://api.github.com}; api=${api%/}
  gproto='=https'
  for u in "$web" "$api"; do
    case $u in
      https://*) ;;
      http://*) [ "${SPROUTD_ALLOW_HTTP:-}" = 1 ] || die "refusing a plain http GitHub URL: sproutd looks up its release over https only"; gproto='=http,https' ;;
      *) die "the GitHub URL must start with https://" ;;
    esac
  done
  lv=
  out=$(curl -sS --connect-timeout 15 --max-time 30 --proto "$gproto" -o /dev/null -w '%{http_code} %{redirect_url}' "$web/$REPO/releases/latest" 2>/dev/null) || out=
  wcode=${out%% *}; loc=${out#* }
  case $loc in */releases/tag/*) lv=${loc##*/releases/tag/}; lv=${lv#v} ;; esac
  if [ -z "$lv" ]; then
    out=$(curl -sS --connect-timeout 15 --max-time 30 --proto "$gproto" -H 'Accept: application/vnd.github+json' -w '\n%{http_code}' "$api/repos/$REPO/releases/latest" 2>/dev/null) || out=
    acode=$(printf '%s\n' "$out" | sed -n '$p')
    case $acode in
      200) lv=$(printf '%s\n' "$out" | tr ',' '\n' | sed -n 's/.*"tag_name" *: *"v\{0,1\}\([^"]*\)".*/\1/p' | sed -n '1p') ;;
      403 | 429) die "GitHub is rate-limiting this address (the release page answered ${wcode:-nothing}, the API answered $acode), so the latest release cannot be looked up. Wait a while, or pass --version X to install one without the lookup (releases: https://github.com/$REPO/releases)." ;;
      404) die "github.com/$REPO has no published release to install (the API answered 404). Pass --version X if you know one." ;;
      "" | 000) die "cannot reach GitHub ($web) to look up the latest release. Check the network and any proxy, or pass --version X to install one without the lookup (releases: https://github.com/$REPO/releases)." ;;
      *) die "GitHub answered HTTP $acode when asked for the latest release. Try again, or pass --version X to install one without the lookup." ;;
    esac
    [ -n "$lv" ] || die "GitHub's answer for the latest release has no tag_name. Pass --version X to install one without the lookup."
  fi
  printf '%s\n' "$lv"
}

main() {
  prefix=${HOME:+$HOME/.local}
  with_bun=1
  [ "${SPROUTD_NO_BUN:-}" = 1 ] && with_bun=0
  version_flag=''
  while [ $# -gt 0 ]; do
    case $1 in
      --prefix) [ $# -ge 2 ] || die "--prefix needs a directory"; prefix=$2; shift 2 ;;
      --prefix=*) prefix=${1#--prefix=}; shift ;;
      --no-bun) with_bun=0; shift ;;
      --version) [ $# -ge 2 ] || die "--version needs a version (YYYY.MM.DD[.N][-rc.K]) or latest"; version_flag=$2; shift 2 ;;
      --version=*) version_flag=${1#--version=}; shift ;;
      -h|--help) say "usage: install.sh [--version X] [--prefix DIR] [--no-bun]"
        say "  default: the newest final release, looked up on GitHub when this runs; --version X (or SPROUTD_VERSION=X) pins one"
        say "  default prefix: ~/.local; --no-bun: serve-only, no compiler"
        say "  to run it as a service on a server afterwards: sproutd service install"
        exit 0 ;;
      *) die "unknown option $1" ;;
    esac
  done
  case $prefix in /*) ;; *) die "pass an absolute --prefix DIR (HOME is not set, or the path is relative)" ;; esac

  [ "$(uname -s)" = Linux ] || die "sproutd runs on Linux x86-64 and arm64 only, and this is $(uname -s) $(uname -m)."
  # The architecture decides the release files, Bun's build, and the glibc loader to look for.
  case $(uname -m) in
    x86_64|amd64) arch=x64; archname=x86-64; bun_zip=bun-linux-x64.zip; bun_dir=bun-linux-x64; bun_sha=$BUN_SHA256_X64; loader=/lib64/ld-linux-x86-64.so.2 ;;
    aarch64|arm64) arch=arm64; archname=arm64; bun_zip=bun-linux-aarch64.zip; bun_dir=bun-linux-aarch64; bun_sha=$BUN_SHA256_ARM64; loader=/lib/ld-linux-aarch64.so.1 ;;
    *) die "sproutd runs on Linux x86-64 and arm64 only, and this is Linux $(uname -m)." ;;
  esac
  for t in curl tar tr sed; do command -v "$t" >/dev/null 2>&1 || die "$t is required"; done
  # unzip unpacks the Bun the compiler runs on (busybox's, when that is what the system has). Checked before anything is
  # downloaded or created; a serve-only install (--no-bun) does not need it.
  if [ "$with_bun" = 1 ]; then
    if command -v unzip >/dev/null 2>&1; then unzip_to() { unzip -q -o "$1" -d "$2"; }
    elif command -v busybox >/dev/null 2>&1 && busybox --list 2>/dev/null | grep -qx unzip; then unzip_to() { busybox unzip -q -o "$1" -d "$2"; }
    else die "unzip is required to unpack the Bun sproutd compiles with. Install it: $(unzip_hint), then run this again (or install serve-only, with no compiler: --no-bun)"; fi
  fi
  if command -v sha256sum >/dev/null 2>&1; then sha() { sha256sum "$1" | cut -d' ' -f1; }
  elif command -v shasum >/dev/null 2>&1; then sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
  else die "sha256sum or shasum is required to check the download"; fi

  # A mirror and the GitHub test hatch: plain http only with the test hatch. Checked before any lookup.
  base=${SPROUTD_DOWNLOAD_BASE:-}; base=${base%/}; proto='=https'
  case $base in
    "" | https://*) ;;
    http://*) [ "${SPROUTD_ALLOW_HTTP:-}" = 1 ] || die "refusing a plain http URL: sproutd installs over https only"; proto='=http,https' ;;
    *) die "the download URL must start with https://" ;;
  esac
  if [ -z "$base" ] && [ -n "${SPROUTD_GITHUB_WEB:-}" ]; then
    case $SPROUTD_GITHUB_WEB in
      https://*) ;;
      http://*) [ "${SPROUTD_ALLOW_HTTP:-}" = 1 ] || die "refusing a plain http URL: sproutd installs over https only"; proto='=http,https' ;;
      *) die "the GitHub URL must start with https://" ;;
    esac
  fi

  # The release: --version, else SPROUTD_VERSION, else the newest final release as GitHub says today.
  ver=${version_flag:-${SPROUTD_VERSION:-}}
  if [ -z "$ver" ] || [ "$ver" = latest ]; then
    [ -z "$base" ] || die "SPROUTD_DOWNLOAD_BASE (a mirror) cannot say which release is the latest: pass --version X"
    ver=$(latest_version) || exit 1
    # GitHub's latest release is never a pre-release; refuse one anyway rather than install a candidate by accident.
    case $ver in *-rc.*) die "the latest release is '$ver', a release candidate: pass --version <version> to install one on purpose" ;; esac
    date_version "$ver" || die "GitHub's latest release is tagged '$ver', which is not a sproutd version (YYYY.MM.DD[.N]). Pass --version X to install one."
    say "Latest release: $ver (looked up on GitHub just now; --version X installs another)"
  fi
  date_version "$ver" || die "'$ver' is not a sproutd version (expected YYYY.MM.DD, YYYY.MM.DD.N, or either with -rc.K)"

  [ -n "$base" ] || base=${SPROUTD_GITHUB_WEB:-https://github.com}/$REPO/releases/download/v$ver; base=${base%/}
  bun_base=${SPROUTD_BUN_DOWNLOAD_BASE:-https://github.com/oven-sh/bun/releases/download/bun-v$BUN_VERSION}; bun_base=${bun_base%/}; bun_proto='=https'
  case $bun_base in
    https://*) ;;
    http://*) [ -n "${SPROUTD_BUN_DOWNLOAD_BASE:-}" ] && [ "${SPROUTD_ALLOW_HTTP:-}" = 1 ] || die "refusing a plain http URL: sproutd installs over https only"; bun_proto='=http,https' ;;
    *) die "the Bun download URL must start with https://" ;;
  esac

  # The daemon and Bun are glibc programs: they start through the glibc loader, which musl systems (Alpine) and NixOS
  # without nix-ld do not have.
  if [ ! -e "$loader" ] || { command -v ldd >/dev/null 2>&1 && ldd --version 2>&1 | grep -qi musl; }; then
    die "sproutd needs glibc Linux $archname, and this system has no glibc loader ($loader): Alpine and other musl systems, and NixOS without nix-ld, are not supported."
  fi

  share=$prefix/share/sproutd; dest=$share/$ver; bin=$prefix/bin
  # A version that is installed completely is not downloaded or replaced again, so the files of a running daemon (a service
  # started by sproutd service install) are never pulled out from under it. To repair an install, delete its folder and run this again.
  reuse=0
  if [ -x "$dest/daemon/sproutd" ] && [ -x "$dest/daemon/bin/sproutd" ] && [ -f "$dest/kit/compile" ] &&
    { [ "$with_bun" = 0 ] || [ -x "$dest/bun/bun" ]; }; then reuse=1; fi

  if [ "$reuse" = 0 ]; then
    tmp=$(mktemp -d "${TMPDIR:-/tmp}/sproutd-install.XXXXXX") || die "cannot make a temp directory"
    stage=
    trap 'rm -rf "$tmp" ${stage:+"$stage"}' EXIT
    trap 'exit 1' INT TERM HUP

    # x86-64 keeps the names every release has used; the arm64 files carry -linux-arm64 in both names.
    if [ "$arch" = arm64 ]; then tgz=sproutd-$ver-linux-arm64.tar.gz; kit=sproutd-kit-$ver-linux-arm64.tar.gz
    else tgz=sproutd-$ver-linux-x64.tar.gz; kit=sproutd-kit-$ver.tar.gz; fi
    sums=sproutd-$ver-checksums.json
    say "Downloading sproutd $ver ..."
    for f in "$tgz" "$tgz.sha256" "$kit" "$kit.sha256" "$sums"; do
      # The status is read, so that a release with no arm64 files (the ones before arm64 was released) says so and not just "could not download".
      code=$(curl -sSL --proto "$proto" --proto-redir '=https' -o "$tmp/$f" -w '%{http_code}' "$base/$f" 2>/dev/null) || code=000
      if [ "$code" != 200 ]; then
        [ "$f" = "$tgz" ] && [ "$arch" = arm64 ] && [ "$code" = 404 ] && die "sproutd $ver has no Linux arm64 build (there is no $tgz in it): sproutd ran on Linux x86-64 only before arm64 was released. Install a release that has arm64 files, or use an x86-64 machine."
        die "could not download $base/$f"
      fi
    done
    if [ "$with_bun" = 1 ]; then
      say "Downloading Bun $BUN_VERSION (the compiler runs on it; it stays inside sproutd's folder) ..."
      curl -fsSL --proto "$bun_proto" --proto-redir '=https' -o "$tmp/$bun_zip" "$bun_base/$bun_zip" || die "could not download $bun_base/$bun_zip"
    fi

    # Each tarball must match its .sha256 file (hash and file name) and the checksums file. Nothing is installed before this passes.
    json=$(tr -d ' \n\r\t' < "$tmp/$sums")
    for f in "$tgz" "$kit"; do
      got=$(sha "$tmp/$f"); want=; name=; read -r want name < "$tmp/$f.sha256" || :
      [ "${name#\*}" = "$f" ] && [ "$want" = "$got" ] || die "checksum mismatch for $f (.sha256 file). Nothing was installed."
      pinned=$(printf '%s' "$json" | sed -n "s/.*\"$f\":{\"sha256\":\"\([0-9a-f]\{64\}\)\".*/\1/p")
      [ "$pinned" = "$got" ] || die "checksum mismatch for $f (checksums file). Nothing was installed."
    done
    if [ "$with_bun" = 1 ]; then
      [ "$(sha "$tmp/$bun_zip")" = "$bun_sha" ] || die "checksum mismatch for $bun_zip (Bun $BUN_VERSION). Nothing was installed."
      say "Checked the downloads against the release checksums and Bun's pinned checksum."
    else
      say "Checked both downloads against the release checksums."
    fi

    mkdir -p "$share" "$bin" || die "cannot create $share and $bin"
    stage=$(mktemp -d "$share/.stage.XXXXXX") || die "cannot write to $share"
    chmod 755 "$stage"; mkdir "$stage/daemon" "$stage/kit"
    tar -xzf "$tmp/$tgz" -C "$stage/daemon" --strip-components=1 || die "could not unpack $tgz"
    tar -xzf "$tmp/$kit" -C "$stage/kit" --strip-components=1 || die "could not unpack $kit"
    [ -x "$stage/daemon/sproutd" ] && [ -x "$stage/daemon/bin/sproutd" ] && [ -f "$stage/kit/compile" ] || die "the release files do not have the expected layout"
    if [ "$with_bun" = 1 ]; then
      mkdir "$tmp/bunzip" "$stage/bun"
      unzip_to "$tmp/$bun_zip" "$tmp/bunzip" || die "could not unpack $bun_zip"
      [ -f "$tmp/bunzip/$bun_dir/bun" ] || die "$bun_zip does not have the expected layout"
      mv "$tmp/bunzip/$bun_dir/bun" "$stage/bun/bun"; chmod 755 "$stage/bun/bun"
      got=$("$stage/bun/bun" --version 2>/dev/null) || got=
      [ "$got" = "$BUN_VERSION" ] || die "the downloaded Bun does not run here (expected $BUN_VERSION, got '${got:-nothing}'): sproutd needs glibc Linux $archname"
    fi
    rm -rf "$dest"; mv "$stage" "$dest"; stage=
    ln -sfn "$dest" "$share/current"
    ln -sf "$share/current/daemon/bin/sproutd" "$bin/sproutd"
  else
    say "sproutd $ver is already installed in $dest (nothing downloaded)."
    ln -sfn "$dest" "$share/current"
    mkdir -p "$bin" && ln -sf "$share/current/daemon/bin/sproutd" "$bin/sproutd"
  fi

  [ "$reuse" = 1 ] || say "Installed sproutd $ver in $dest"
  case ":${PATH:-}:" in *":$bin:"*) ;; *) say; say "$bin is not on your PATH. Add it:"; say "  export PATH=\"$bin:\$PATH\"" ;; esac
  say
  if [ "$with_bun" = 1 ]; then
    say "Next: write an app (a wrangler.jsonc and a handler) and serve it. sproutd compiles it first, with its own Bun"
    say "(nothing else to install; the first compile downloads Zig). A start with unchanged source compiles nothing."
  else
    say "Installed serve-only (--no-bun): sproutd serves apps compiled already (sproutd build elsewhere, then copy the output)."
    say "To compile here, re-run the installer without --no-bun, or give sproutd a Bun of your own: sproutd serve --use-system-bun (and sproutd build --use-system-bun)"
    say "compile with the bun on your PATH, and say which version they need if that one is too old."
  fi
  say
  if [ "$with_bun" = 1 ]; then say "  sproutd serve ./hello"; else say "  sproutd serve ./release      (a folder of apps from sproutd build --out)"; fi
  say "  curl http://hello.localhost:8787/"
  say
  say "To run it as a service on a server (a systemd user unit, no sudo, starts at boot once linger is on):"
  case ":${PATH:-}:" in *":$bin:"*) say "  sproutd service install" ;; *) say "  $bin/sproutd service install" ;; esac
  say
  say "Docs: https://sproutboat.com/docs/get-started/sproutd"
}

main "$@"
