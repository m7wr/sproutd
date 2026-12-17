// Pinned third-party inputs, fetched once into SPROUTD_CACHE (default ~/.cache/sproutd)
// and verified by SHA-256. Extracted trees are never patched in place: the build copies
// them first. An archive already on disk (the sproutboat CLI cache, the toolchain's
// vendored patched Porffor tarball) is reused when its digest matches, so builds work offline.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dir, "..");
export const CACHE = process.env.SPROUTD_CACHE || join(homedir(), ".cache/sproutd");
const CLI_CACHE = join(homedir(), ".cache/sproutboat");

// The Linux target every native artifact is built for (zig cc/c++ -target): the host, the runtime, the
// app modules and the test fixtures. x86-64 unless SPROUTD_TARGET says otherwise, whatever machine builds:
// the Mac is arm64 and still cross-compiles the x86-64 generation by default. aarch64 is the open-mode
// port; its digests are inputs/expected-aarch64.json.
const TARGETS = { "x86_64-linux-gnu.2.31": "x86_64", "aarch64-linux-gnu.2.31": "aarch64" } as const;
const targetEnv = process.env.SPROUTD_TARGET || "x86_64-linux-gnu.2.31";
if (!(targetEnv in TARGETS)) throw new Error(`SPROUTD_TARGET=${targetEnv}: expected one of ${Object.keys(TARGETS).join(", ")}`);
export const TARGET = targetEnv as keyof typeof TARGETS;
export const TARGET_ARCH = TARGETS[TARGET];

// The Porffor compiler is ONE tree: the patched alpha 28 that @sproutboat/toolchain ships (the upstream commit
// with the toolchain's patch series applied, packages/toolchain/porffor-patches/; PATCHES.md there). Nothing is
// patched here: the tarball is unpacked as it is. Its pin is read from the manifest the toolchain vendors beside it
// (vendor/toolchain/vendor/porffor-patched.json, copied by the qualification run), so this file has no copy of the
// hashes to drift. The tarball is downloaded from the public sproutboat/packages repo at PORFFOR_PACKAGES_COMMIT
// (the commit whose packages/toolchain/vendor/porffor-patched.tar.gz matches the manifest; bump it when a re-vendor
// changes the manifest). The sibling checkout (PACKAGES, default ../sproutboat-packages), vendor/toolchain-vendor/
// (the qualification run puts it there; not committed) and SPROUTD_PORFFOR_PATCHED_TARBALL stay as offline/dev seeds,
// tried before the download, so a developer who has a checkout builds without the network.
type PatchedManifest = {
  upstream: { commit: string; channel: string; npmVersion: string };
  series: { sha256: string };
  tarball: { file: string; sha256: string };
};
// Read on first use, not on import: the control plane's builder tree ships build/deps.ts for
// compile-app.ts (BearSSL, Zig) without vendor/, and a read at import time made every prebuild die with ENOENT on this file.
let manifest: PatchedManifest | undefined;
const loadManifest = () => (manifest ??= JSON.parse(readFileSync(join(ROOT, "vendor/toolchain/vendor/porffor-patched.json"), "utf8")) as PatchedManifest);
export const PORFFOR_MANIFEST: PatchedManifest = new Proxy({} as PatchedManifest, { get: (_target, key) => loadManifest()[key as keyof PatchedManifest] });
// The sproutboat/packages commit whose packages/toolchain/vendor/porffor-patched.tar.gz matches the vendored
// manifest's tarball.sha256 (inputs/PROVENANCE.md). The file is a regular git blob there, so an outsider builds
// without a sibling checkout; the sha256 check in archive() fails loudly if this commit no longer holds the bytes.
// Also the commit the compile kit takes the runtime's wrap.ts and source.ts from, so both come from the tree the
// generation was built with (build/kit.ts imports this pin; it does not keep one of its own).
export const PORFFOR_PACKAGES_COMMIT = "0445b7fac1267d891d7bd86051ff10a95edc2715";
export const PORFFOR = {
  get channel() { return loadManifest().upstream.channel; },
  /** The upstream commit the series is applied to. */
  get commit() { return loadManifest().upstream.commit; },
  get seriesSha256() { return loadManifest().series.sha256; },
  /** sha256 of the patched tarball. */
  get sha256() { return loadManifest().tarball.sha256; },
  /** The public download: the tarball as committed to sproutboat/packages (a regular blob, not LFS). */
  get url() {
    return `https://raw.githubusercontent.com/sproutboat/packages/${PORFFOR_PACKAGES_COMMIT}/packages/toolchain/vendor/${loadManifest().tarball.file}`;
  },
  get seeds() {
    const file = loadManifest().tarball.file;
    return [
      ...(process.env.SPROUTD_PORFFOR_PATCHED_TARBALL ? [process.env.SPROUTD_PORFFOR_PATCHED_TARBALL] : []),
      join(process.env.PACKAGES || join(ROOT, "../sproutboat-packages"), "packages/toolchain/vendor", file),
      join(ROOT, "vendor/toolchain-vendor", file),
    ];
  },
};
// BearSSL master, as the CLI pins it (src/bearssl.ts): 0.6 has no ec_p256_m64. There is no release
// after 0.6, so the source is the bearssl.org gitweb snapshot of this commit.
const BEARSSL_COMMIT = "7bea48e5e850ab4cafbe68d3765cdaba13a86d6f";
const BEARSSL_SHORT = BEARSSL_COMMIT.slice(0, 7);
const BEARSSL = {
  url: `https://bearssl.org/gitweb/?p=BearSSL;a=snapshot;h=${BEARSSL_COMMIT};sf=tgz`,
  sha256: "ed397832b1613582737d9c1ce01c1af74ad6a9e9c52a341e24433987cda0f372",
  seeds: [join(CLI_CACHE, `bearssl-${BEARSSL_SHORT}/bearssl.tar.gz`)],
};
const SQLITE = {
  url: "https://sqlite.org/2025/sqlite-amalgamation-3500400.zip",
  sha256: "1d3049dd0f830a025a53105fc79fd2ab9431aea99e137809d064d8ee8356b032",
  seeds: [] as string[],
};
const ZIG_VERSION = "0.16.0";
const ZIG_SHA256: Record<string, string> = {
  "x86_64-linux": "70e49664a74374b48b51e6f3fdfbf437f6395d42509050588bd49abe52ba3d00",
  "aarch64-linux": "ea4b09bfb22ec6f6c6ceac57ab63efb6b46e17ab08d21f69f3a48b38e1534f17",
  "x86_64-macos": "0387557ed1877bc6a2e1802c8391953baddba76081876301c522f52977b52ba7",
  "aarch64-macos": "b23d70deaa879b5c2d486ed3316f7eaa53e84acf6fc9cc747de152450d401489",
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

// A download may not hang a compile forever: five minutes by default (the Zig tarball is the
// largest pinned input, ~55 MB), SPROUTD_DOWNLOAD_TIMEOUT_MS to change it. The whole transfer
// counts, not just connecting, so a stalled body also gives up.
export function downloadTimeoutMs(value: string | undefined = process.env.SPROUTD_DOWNLOAD_TIMEOUT_MS): number {
  if (value === undefined) return 300_000;
  if (!/^[0-9]+$/.test(value) || Number(value) === 0) {
    throw new Error(`SPROUTD_DOWNLOAD_TIMEOUT_MS=${value}: expected a positive number of milliseconds`);
  }
  return Number(value);
}

// Where the Zig tarball comes from: ziglang.org, or SPROUTD_ZIG_MIRROR, a base that serves
// <mirror>/<version>/<archive> as ziglang.org/download does. The pinned SHA-256 is checked
// either way, so a mirror needs no trust beyond availability. A base with userinfo
// (user:password@host) is refused: the download line prints the URL, so credentials in it
// would end up in logs. A query or fragment is refused too, since the version and archive
// name are appended to the base and either would break the download URL. A refused value is
// never echoed back, for the same reason as the userinfo refusal.
export function zigDownloadUrl(name: string, mirror: string | undefined = process.env.SPROUTD_ZIG_MIRROR): string {
  const base = mirror?.trim().replace(/\/+$/, "");
  if (base) {
    let url: URL | undefined;
    try {
      url = new URL(base);
    } catch {
      // Refused by the check below.
    }
    if (!url || !/^https?:\/\/[^/]/.test(base) || (url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) {
      throw new Error("SPROUTD_ZIG_MIRROR: expected an http(s) base such as https://mirror.example/zig/download");
    }
    const authority = base.slice(base.indexOf("://") + 3).split("/")[0] ?? "";
    if (url.username || url.password || authority.includes("@")) {
      throw new Error(
        "SPROUTD_ZIG_MIRROR: expected a base without userinfo (user:password@host); " +
          "the download URL is printed, so credentials in it would end up in logs",
      );
    }
    if (base.includes("?") || base.includes("#")) {
      throw new Error(
        "SPROUTD_ZIG_MIRROR: expected a base without a query (?) or fragment (#); " +
          "the version and archive name are appended to it",
      );
    }
  }
  return `${base || "https://ziglang.org/download"}/${ZIG_VERSION}/${name}.tar.xz`;
}

// One pinned-input download: it says what it is fetching, and gives up after timeoutMs
// (downloadTimeoutMs() unless the caller says otherwise) instead of waiting with no output.
export async function downloadPinnedArchive(
  name: string,
  url: string,
  timeoutMs: number = downloadTimeoutMs(),
): Promise<Uint8Array> {
  console.error(`downloading ${name} from ${url} (giving up after ${timeoutMs} ms; SPROUTD_DOWNLOAD_TIMEOUT_MS changes that)`);
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`${name}: HTTP ${response.status} from ${url}`);
    return new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      throw new Error(
        `${name}: downloading ${url} did not finish within ${timeoutMs} ms; check the connection, ` +
          `raise SPROUTD_DOWNLOAD_TIMEOUT_MS, or seed the archive in ${join(CACHE, "archives")}`,
      );
    }
    throw error;
  }
}

async function archive(name: string, pin: { url?: string; sha256: string; seeds: string[] }): Promise<string> {
  const path = join(CACHE, "archives", name);
  if (existsSync(path) && sha256(readFileSync(path)) === pin.sha256) return path;
  mkdirSync(join(CACHE, "archives"), { recursive: true });
  let bytes: Uint8Array | undefined = pin.seeds.filter(existsSync).map((s) => readFileSync(s)).find((b) => sha256(b) === pin.sha256);
  if (!bytes && !pin.url) throw new Error(`${name}: not in the cache and no download for it; seed it from one of:\n  ${pin.seeds.join("\n  ")}\n(the qualification run vendors it; SPROUTD_PORFFOR_PATCHED_TARBALL names a file)`);
  if (!bytes && pin.url) bytes = await downloadPinnedArchive(name, pin.url);
  if (!bytes) throw new Error(`${name}: no bytes`);
  const digest = sha256(bytes);
  if (digest !== pin.sha256) throw new Error(`${name}: sha256 ${digest}, pinned ${pin.sha256}`);
  writeFileSync(path + ".tmp", bytes);
  renameSync(path + ".tmp", path);
  return path;
}

// Extract into DEST atomically; ROOT_IN_ARCHIVE is the archive's single top directory.
function extract(file: string, dest: string, rootInArchive: string) {
  if (existsSync(join(dest, ".complete"))) return dest;
  const stage = dest + ".stage";
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const command = file.endsWith(".zip") ? ["unzip", "-q", file, "-d", stage] : ["tar", "xf", file, "-C", stage];
  const run = Bun.spawnSync(command);
  if (run.exitCode !== 0) throw new Error(`extract ${file}: ${run.stderr.toString()}`);
  rmSync(dest, { recursive: true, force: true });
  renameSync(join(stage, rootInArchive), dest);
  rmSync(stage, { recursive: true, force: true });
  writeFileSync(join(dest, ".complete"), "");
  return dest;
}

/**
 * The patched Porffor tree (the toolchain's alpha 28 with its series applied), extracted once into the cache. The
 * archive's top directory is `porffor`. Copy it before building: the base copies it into its own directory.
 */
export async function porfforPatched(): Promise<string> {
  const file = await archive(`porffor-patched-${PORFFOR.sha256.slice(0, 12)}.tar.gz`, PORFFOR);
  return extract(file, join(CACHE, `porffor-patched-${PORFFOR.seriesSha256.slice(0, 12)}`), "porffor");
}

// `bun build/deps.ts` fetches and unpacks the patched Porffor tree alone and prints where it landed. On a fresh
// machine it is the quickest check that the public download works; the generation build fetches Zig, BearSSL and
// SQLite when it needs them.
if (import.meta.main) console.log(await porfforPatched());

/** BearSSL master tree (inc/, src/). */
export async function bearssl(): Promise<string> {
  return extract(await archive(`bearssl-${BEARSSL_SHORT}.tar.gz`, BEARSSL), join(CACHE, `bearssl-${BEARSSL_SHORT}`), `BearSSL-${BEARSSL_SHORT}`);
}

/** Directory holding sqlite3.c 3.50.4. */
export async function sqlite(): Promise<string> {
  return extract(await archive("sqlite-amalgamation-3500400.zip", SQLITE), join(CACHE, "sqlite-3.50.4"), "sqlite-amalgamation-3500400");
}

/** Zig 0.16.0 for this machine; SPROUTD_ZIG overrides, SPROUTD_ZIG_MIRROR moves the download. */
export async function zig(): Promise<string> {
  if (process.env.SPROUTD_ZIG) return process.env.SPROUTD_ZIG;
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  const os = process.platform === "darwin" ? "macos" : "linux";
  const key = `${arch}-${os}`;
  const name = `zig-${key}-${ZIG_VERSION}`;
  const file = await archive(`${name}.tar.xz`, {
    url: zigDownloadUrl(name),
    sha256: ZIG_SHA256[key],
    seeds: [join(CLI_CACHE, `zig-archive-${ZIG_VERSION}-${key}.tar.xz`)],
  });
  return join(extract(file, join(CACHE, name), name), "zig");
}

/** The CA roots compiled into every runtime (vendor/PROVENANCE.md). */
export const TRUST_ANCHORS = join(ROOT, "vendor/trust-anchors.c");
