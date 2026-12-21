// Pack the sproutd compile kit from a built generation: one tarball for every host,
// with the entry `compile` inside (the layout, the file set and the contract are
// in docs/kit.md).
//
//   bun build/kit.ts GENERATION VERSION [--out DIR] [--allow-new]
//     GENERATION  a built generation (`bun run build out/ci` writes OUT/generation)
//     VERSION     the release's date version, YYYY.MM.DD, YYYY.MM.DD.N for a later release that day, and -rc.K after either for a release candidate (tag v<version>)
//     --out DIR    where the kit tarball and its .sha256 go (default: the current directory)
//     --allow-new  pack a generation whose four digests differ from the target's expected file
//   The kit is for the target the generation was built for (SPROUTD_TARGET, build/deps.ts; the same variable must be set when the kit is
//   packed): x86-64 is sproutd-kit-<version>.tar.gz and checks inputs/expected.json, aarch64 is sproutd-kit-<version>-linux-arm64.tar.gz
//   and checks inputs/expected-aarch64.json. The kit links modules for the target it was packed for (manifest.json "target").
//
// What goes in, and nothing else:
//   generation/  the frozen runtime ABI, the template app and the compiler the app
//                is compiled with (`app-0/`, `compiler/compiler/`, `compiler/runtime/`,
//                `manifest.json`, `native-host/manifest.json`): about 45 MB, never
//                `native-host` itself, the hardened sandbox, `deploy/`, `benchmarks/`,
//                `prototype/` or `history/`;
//   build/       the existing compile driver and its deps (build/a21/compile-app.ts,
//                build/a21/build-dynamic-apps.ts, build/link-app.ts, build/split-unit.ts,
//                build/deps.ts), copied as they are; the kit's pin file is the build's;
//   vendor/toolchain/a21/compile/  the admission scanner and packer those use;
//   bearssl/     the pinned BearSSL archive (deps.ts extracts its headers for the link);
//   compile      kit/compile.ts, the entry (run it with bun);
//   LICENSE      sproutd's Apache-2.0 text;  NOTICE  the third-party notices of what is inside;
//   THIRD-PARTY.md  the long form of NOTICE (copyright lines, licence texts, pins);
//   manifest.json  { version, abi, interfaceSha256, buildId?, layoutContract?, target, compileIdentity, generationDigests, runtime, hostTargets, files }.
//   `abi` is the 64-hex app ABI; `interfaceSha256` is the sha256 of the generation's app-0/interface.json
//   (required); `buildId` and `layoutContract` are provenance passed through from the
//   generation manifest when present (never compared against modules); `compileIdentity` is the
//   compiler/driver identity the local build cache keys on beside `abi` (docs/kit.md).
//
// The generation's app-0 files and native-host/manifest.json are copied with the build machine
// taken out (absolute paths become placeholders, createdUTC becomes a fixed value), so the pack is
// reproducible: two packs of one generation give the same tarball.
//
// Zig is not inside: the first `compile` fetches the pinned Zig for the running
// host into the kit's `.zig/` (pins: build/deps.ts, verified against ziglang.org),
// and the link targets the kit's own target (Linux x86-64 or aarch64) from every host, so one tarball per target serves all hosts.
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { CACHE, PORFFOR_PACKAGES_COMMIT, ROOT, TARGET, TARGET_ARCH } from "./deps";
import { recordedProvider } from "./provider";

/** The hosts one tarball serves: the compile is a link for the kit's own target (manifest.json "target") on every one of them. */
export const HOST_TARGETS = ["linux-x64", "linux-arm64", "macos-arm64", "macos-x64"];

/** The lane the entry runs in: Bun, at the version the compiler and Bun.build need (release.yml pins 1.5.0). */
export const RUNTIME = "bun>=1.3";

/** The compile driver, copied into the kit as it is in this repo (no fork of the logic, see docs/kit.md). */
export const DRIVER_FILES = [
  "build/a21/compile-app.ts",
  "build/a21/build-dynamic-apps.ts",
  "build/link-app.ts",
  "build/split-unit.ts",
  "build/deps.ts",
  "vendor/toolchain/a21/compile/app-abi.ts",
  "vendor/toolchain/a21/compile/c-text.ts",
  "vendor/toolchain/a21/compile/common-identity.ts",
  "vendor/toolchain/a21/compile/index.ts",
  "vendor/toolchain/a21/compile/pack.ts",
  "vendor/toolchain/a21/compile/python-json.ts",
  "vendor/toolchain/a21/compile/scan.ts",
  "vendor/toolchain/a21/compile/sprout-app-abi.ts",
];

// The source pipeline the kit compiles with is the runtime's own, not a copy: `@sproutboat/runtime`'s
// `wrapNativeFetchHandler` (cloudflare:workers, dynamic import, import.meta, the node dynamic-import rewrite and
// the whole wrapper), at the sproutboat/packages commit this generation was built from. That commit is not a
// second pin: it is build/deps.ts's PORFFOR_PACKAGES_COMMIT, the commit the generation's patched Porffor tarball
// comes from, so the kit's wrap.ts and the generation's shared prelude can never come from different commits.
// The SHA-256s below pin the two files.
export const RUNTIME_PACKAGES_COMMIT = PORFFOR_PACKAGES_COMMIT;
export const RUNTIME_WRAP = {
  path: "packages/runtime/src/wrap.ts",
  sha256: "24e5ceed8b4eebe20baff62a1a8f4bb02ad027e31d69aa4d1ff37558b38f9bd4",
  url: `https://raw.githubusercontent.com/sproutboat/packages/${RUNTIME_PACKAGES_COMMIT}/packages/runtime/src/wrap.ts`,
  seeds: [
    ...(process.env.SPROUTD_RUNTIME_WRAP ? [process.env.SPROUTD_RUNTIME_WRAP] : []),
    join(process.env.PACKAGES || join(ROOT, "../sproutboat-packages"), "packages/runtime/src/wrap.ts"),
  ],
};

// The two dates the kit follows, read from the pinned sources that define them (never copied by hand): the
// runtime's SOCKETS_DATE and the CLI's WORKERS_COMPAT_FLOOR.
export const RUNTIME_SOURCE = {
  path: "packages/runtime/src/source.ts",
  sha256: "ae59d8767a0d4745d40cc1ed04cab04a71f91392355378f25ae931d05da92c7d",
  url: `https://raw.githubusercontent.com/sproutboat/packages/${RUNTIME_PACKAGES_COMMIT}/packages/runtime/src/source.ts`,
  seeds: [join(process.env.PACKAGES || join(ROOT, "../sproutboat-packages"), "packages/runtime/src/source.ts")],
};

/** The CLI's `WORKERS_COMPAT_FLOOR` lives here; the file is pinned like `bundle.ts`. */
export const CLI_CONFIG = {
  path: "src/wrangler-config.ts",
  sha256: "87ae3ea5f39272e14d3fabe2b420a17973398c9296f090b8e5059225ff66421b",
  url: `https://raw.githubusercontent.com/sproutboat/cli/${"df40ff2ed6ac05b72a1c78a66a493ce6a84c09ac"}/src/wrangler-config.ts`,
  seeds: [join(process.env.SPROUTBOAT_CLI_SRC || join(ROOT, "../sproutboat-cli"), "src/wrangler-config.ts")],
};

/** `export const NAME = "value";` out of a pinned source file: the kit never carries its own copy of a date. */
export function pinnedConstant(source: string, name: string): string {
  const match = new RegExp(`^export const ${name} = "([^"]+)";$`, "m").exec(source);
  if (match === null) throw new Error(`${name} is not defined in the pinned source`);
  return match[1]!;
}

/**
 * The runtime's \`wrap.ts\` for the kit: a seed on disk first (a sibling packages checkout, for offline
 * builds), else the pinned commit, checked against the SHA-256 above either way.
 */
export async function runtimeWrap(): Promise<Uint8Array> {
  const source = await pinnedFile(RUNTIME_WRAP);
  return source;
}

// The CLI's bundler (`bundleHandler`) and its node built-in shims: `sproutboat build`'s own code, so
// an Alchemy bundle compiles the way it does through the CLI (no Bun browser polyfills in the app).
const CLI_COMMIT = "adbd533819f9db421bc4c71da58e17b0da78a040";
export const BUNDLER_FILES = [
  { path: "src/bundle.ts", sha256: "784024a148748011309232e60d3d1d0224dfa4b99b80596138990091fae995dd" },
  { path: "src/node-shims.ts", sha256: "d40e0c1e51e67b613c791c98a4b0fee9988cec7d70a5f37bdd5715a80b3606a0" },
];

/**
 * The two constants the kit reads out of their pinned sources, so neither can drift:
 * `SOCKETS_DATE` (the runtime's `source.ts`) and `WORKERS_COMPAT_FLOOR` (the CLI's
 * `wrangler-config.ts`). Returns the file contents to ship beside the kit's entry.
 */
export async function compatSources(): Promise<Array<{ path: string; text: string }>> {
  const runtime = new TextDecoder().decode(await pinnedFile(RUNTIME_SOURCE));
  const cli = new TextDecoder().decode(await pinnedFile(CLI_CONFIG));
  const sockets = pinnedConstant(runtime, "SOCKETS_DATE");
  const floor = pinnedConstant(cli, "WORKERS_COMPAT_FLOOR");
  return [
    {
      path: "runtime/sockets-date.ts",
      text: `/** SOCKETS_DATE from @sproutboat/runtime, read from its source (see PROVENANCE.md). */\nexport const SOCKETS_DATE = "${sockets}";\n`,
    },
    {
      path: "runtime/compat.ts",
      text:
        `/** WORKERS_COMPAT_FLOOR from sproutboat/cli's wrangler-config.ts, read from its source (see PROVENANCE.md).\n` +
        ` * A Wrangler file's older or missing compatibility_date is raised to it, as the CLI raises it. */\n` +
        `export const WORKERS_COMPAT_FLOOR = "${floor}";\n`,
    },
  ];
}

/** One file at a pinned commit of a public sproutboat repo: a seed beside this checkout first, else the raw URL; SHA-256 checked either way. */
async function pinnedFile(pin: { path: string; sha256: string; url: string; seeds: string[] }): Promise<Uint8Array> {
  for (const seed of pin.seeds) {
    if (!existsSync(seed)) continue;
    const bytes = readFileSync(seed);
    if (sha256(bytes) === pin.sha256) return bytes;
  }
  const response = await fetch(pin.url);
  if (!response.ok) throw new Error(`${pin.url}: HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const got = sha256(bytes);
  if (got !== pin.sha256) throw new Error(`${pin.path}: sha256 ${got}, pinned ${pin.sha256}`);
  return bytes;
}

/** The CLI's bundler files, with the same seed-then-download rule. */
export async function bundlerFiles(): Promise<Array<{ path: string; bytes: Uint8Array }>> {
  const cli = process.env.SPROUTBOAT_CLI_SRC || join(ROOT, "../sproutboat-cli");
  const out: Array<{ path: string; bytes: Uint8Array }> = [];
  for (const file of BUNDLER_FILES) {
    out.push({
      path: file.path,
      bytes: await pinnedFile({
        ...file,
        url: `https://raw.githubusercontent.com/sproutboat/cli/${CLI_COMMIT}/${file.path}`,
        seeds: [join(cli, file.path)],
      }),
    });
  }
  return out;
}

/** What the kit says about the runtime pipeline it carries. */
export function runtimeProvenance(): string {
  return [
    "# The source pipeline the kit compiles with",
    "",
    "The kit does not carry a copy of the pipeline: it carries the runtime's and the CLI's own",
    "files, at pinned commits, and calls them.",
    "",
    "## runtime/wrap.ts",
    "",
    "`@sproutboat/runtime`'s `wrapNativeFetchHandler`: cloudflare:workers imports, dynamic",
    "`import()`, `import.meta`, `node:` dynamic imports and the wrapper the prelude dispatches to.",
    "",
    `- source: ${RUNTIME_WRAP.url}`,
    `- commit: ${RUNTIME_PACKAGES_COMMIT} (the sproutboat/packages commit this generation was built from)`,
    `- sha256: ${RUNTIME_WRAP.sha256}`,
    "- package: @sproutboat/runtime, MIT, https://github.com/sproutboat/packages",
    "",
    "## runtime/bundle.ts, runtime/node-shims.ts",
    "",
    "`bundleHandler` from sproutboat/cli: the bundler `sproutboat build` uses. Its node built-in",
    "shims keep an app from pulling Bun's browser polyfills (and the globals they declare) into the",
    "module the ABI check compiles.",
    "",
    `- source: https://github.com/sproutboat/cli/blob/${CLI_COMMIT}/src/bundle.ts`,
    `- commit: ${CLI_COMMIT}`,
    ...BUNDLER_FILES.map((file) => `- ${file.path}: sha256 ${file.sha256}`),
    "- package: sproutboat, MIT, https://github.com/sproutboat/cli",
    "",
    "`runtime/sockets-date.ts` and the `node_modules/@sproutboat/runtime` entry beside it are the",
    "one value the CLI's bundler imports from the runtime package (`SOCKETS_DATE`), so the file",
    "itself stays byte-identical to upstream.",
    "",
    "## runtime/compat.ts",
    "",
    "`WORKERS_COMPAT_FLOOR`, read from the CLI's own config (a Wrangler file's older or missing",
    "`compatibility_date` is raised to it, as the CLI raises it):",
    "",
    `- source: ${CLI_CONFIG.url}`,
    `- commit: ${CLI_COMMIT}`,
    `- sha256: ${CLI_CONFIG.sha256}`,
    "",
    "Both dates are read out of those files when the kit is packed, so they cannot drift from the",
    "runtime and the CLI they belong to.",
    "",
  ].join("\n");
}


/**
 * The kit's NOTICE: sproutd's Apache-2.0 code, then every third-party component the kit actually carries,
 * with its copyright line, and the MIT text those notices require. `LICENSE` at the kit root is Apache-2.0.
 * Nothing here is a guess: the files named are the ones `pack()` writes (docs/kit.md has the file set).
 */
export function kitNotice(): string {
  return [
    "sproutd compile kit",
    "Copyright 2026 Sproutboat contributors",
    "",
    "The code taken from sproutd — the entry `compile`, `build/`, `vendor/toolchain/a21/compile/`,",
    "`generation/manifest.json` and the template app under `generation/app-0/` — is licensed under the",
    "Apache License, Version 2.0. `LICENSE` at the root of this kit is its full text.",
    "",
    "----------------------------------------------------------------------------",
    "Third-party components in this kit",
    "----------------------------------------------------------------------------",
    "",
    "Porffor — the patched alpha-28 tree in `generation/compiler/`, which compiles the app.",
    "  Licence:   MIT",
    "  Copyright: Copyright (c) 2023-2025 Oliver Medhurst",
    "  Source:    https://github.com/CanadaHonk/porffor",
    "  Its licence text travels with the tree: `generation/compiler/LICENSE`.",
    "",
    "BearSSL — the archive in `bearssl/`, extracted at compile time for the headers the link reads.",
    "  Licence:   MIT",
    "  Copyright: Copyright (c) 2016 Thomas Pornin <pornin@bolet.org>",
    "  Source:    https://bearssl.org",
    "  The archive carries its own `LICENSE`.",
    "",
    "The source pipeline in `runtime/` — `wrap.ts` from @sproutboat/runtime (sproutboat/packages), and",
    "`bundle.ts` and `node-shims.ts` from sproutboat/cli, taken byte-for-byte at the commits",
    "`runtime/PROVENANCE.md` names.",
    "  Licence:   MIT",
    "  Copyright: Copyright (c) 2026 Sproutboat (sproutboat/packages)",
    "             Copyright (c) 2026 Sproutboat contributors (sproutboat/cli)",
    "  Source:    https://github.com/sproutboat/packages, https://github.com/sproutboat/cli",
    "",
    "The generation also carries third-party code that is not a separate file: the shared prelude and the",
    "template app embed Monocypher (BSD-2-Clause), web-streams-polyfill (MIT), the Porffor runtime (MIT) and",
    "Mozilla CA certificate data (MPL-2.0). Their copyright lines and full licence texts are in",
    "`THIRD-PARTY.md` at the root of this kit (also https://github.com/sproutboat/sproutd/blob/main/THIRD-PARTY.md).",
    "",
    "Zig is not in this kit: the first compile fetches the pinned Zig for the host, and Zig's licence files",
    "come with it.",
    "",
    "----------------------------------------------------------------------------",
    "The MIT licence text for the components above",
    "----------------------------------------------------------------------------",
    "",
    "Permission is hereby granted, free of charge, to any person obtaining a copy of this software and",
    "associated documentation files (the \"Software\"), to deal in the Software without restriction,",
    "including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense,",
    "and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so,",
    "subject to the following conditions:",
    "",
    "The above copyright notice and this permission notice shall be included in all copies or substantial",
    "portions of the Software.",
    "",
    "THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT",
    "LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.",
    "IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER",
    "LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION",
    "WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.",
    "",
  ].join("\n");
}

/**
 * A generation carries what built it: absolute paths, command lines and a timestamp. The kit must not ship
 * those (they name the machine, and two packs of one commit would differ), so the generated files it copies
 * are normalised here: the build's own roots become placeholders and `createdUTC` becomes a fixed value.
 * `generation/compiler/` is not touched: it is Porffor's tree, byte-for-byte.
 */
export function normaliseBuildDetail(text: string, generation: string): string {
  const roots: Array<[string, string]> = [
    [resolve(generation), "<generation>"],
    [resolve(ROOT), "<sproutd>"],
    [resolve(CACHE), "<cache>"],
    [resolve(tmpdir()), "<tmp>"],
  ];
  let out = text.replace(/"createdUTC"\s*:\s*"[^"]*"/g, '"createdUTC":"1970-01-01T00:00:00.000Z"');
  for (const [root, token] of roots) if (root !== "/" && root !== "") out = out.replaceAll(root, token);
  return out;
}

/** A packed text file still naming a home directory: the pack fails (it would ship the build machine). */
export function buildPathsIn(text: string): string[] {
  return [...text.matchAll(/[A-Za-z]:\\Users\\|\/(?:Users|home)\/[^\s"',;)\]]*/g)].map((m) => m[0]);
}

const isText = (bytes: Uint8Array) => !bytes.subarray(0, 8192).includes(0);

/** The expected digests of a target's generation: inputs/expected.json (x86-64) or inputs/expected-aarch64.json. */
export function expectedFileFor(arch: "x86_64" | "aarch64"): string {
  return join(ROOT, arch === "aarch64" ? "inputs/expected-aarch64.json" : "inputs/expected.json");
}

/** The kit's name (tarball and top directory) for a version and a target: the x86-64 name is the one every earlier release used. */
export function kitName(version: string, arch: "x86_64" | "aarch64" = TARGET_ARCH): string {
  return arch === "aarch64" ? `sproutd-kit-${version}-linux-arm64` : `sproutd-kit-${version}`;
}

/** What the compile reads from a generation: the template app, the frozen ABI, the module it links against and the compiler. */
export const GENERATION_REQUIRED = [
  "manifest.json",
  "app-0/interface.json",
  "app-0/app-abi.json",
  "app-0/metadata.json",
  "app-0/metadata.json.bin",
  "app-0/worker.js",
  "app-0/shared-prelude.js",
  "app-0/c/porf.h",
  "compiler/compiler/render.js",
  "compiler/runtime/index.js",
  "native-host/manifest.json",
  // compile-app.ts guards on this file to know a generation is built; it is the app module linked against, not a daemon binary.
  "native-host/module-a.so",
];

/** Paths that must never be in a kit: the daemon and its runtime libraries, the hardened sandbox, and the trees no compile reads. */
export const FORBIDDEN = [
  "native-host/native-host",
  "native-host/module-b.so",
  "native-host/libsprout-native.so",
  "src/sandbox-hardened.h",
  "deploy",
  "benchmarks",
  "prototype",
  "history",
];

/** Whether a generation-relative path is part of the kit's `generation/` (docs/kit.md lists why each is read). */
export function generationFile(rel: string): boolean {
  if (rel === "manifest.json") return true;
  if (rel === "native-host/manifest.json" || rel === "native-host/module-a.so") return true;
  if (rel.startsWith("app-0/")) return true;
  if (rel.startsWith("compiler/compiler/")) return true;
  // The compiler's own runtime: index.js, the node shims it imports (`runtime/node/`), the repl.
  if (rel.startsWith("compiler/runtime/")) return true;
  // Porffor's licence travels with its tree.
  if (rel === "compiler/LICENSE") return true;
  return false;
}

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

function listFiles(dir: string, into: string[], rel = ""): void {
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) listFiles(dir, into, path);
    else into.push(path);
  }
}

/**
 * The generation files the kit carries, by generation-relative path. Only
 * `app-0/` and `compiler/` are walked, so the 97 MB `native-host` tree is never
 * read; the forbidden paths are asserted absent whether or not they exist.
 */
export function generationFiles(generation: string): string[] {
  for (const rel of GENERATION_REQUIRED) {
    if (!existsSync(join(generation, rel))) throw new Error(`${generation} is not a built generation: ${rel} is missing (run \`bun run build\`)`);
  }
  const all: string[] = [];
  for (const start of ["app-0", "compiler"]) listFiles(generation, all, start);
  all.push("manifest.json", "native-host/manifest.json", "native-host/module-a.so");
  const files = all.filter(generationFile).sort();
  for (const rel of files) {
    for (const forbidden of FORBIDDEN) {
      if (rel === forbidden || rel.startsWith(`${forbidden}/`)) throw new Error(`refusing to pack ${rel}: ${forbidden} is never part of the kit`);
    }
  }
  return files;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** The generation's app ABI, build id and layout contract, as its manifest records them (old manifests have no buildId/layoutContract). */
export type GenerationProvenance = { abi: string; buildId?: string; layoutContract?: number };

/** Read and validate generation/manifest.json: `abi` is required (64 hex, the app ABI); `buildId` and `layoutContract` are optional provenance. */
export function generationProvenance(generation: string): GenerationProvenance {
  const manifest = JSON.parse(readFileSync(join(generation, "manifest.json"), "utf8")) as Record<string, unknown>;
  if (!isRecord(manifest)) throw new Error(`${generation}/manifest.json is not a JSON object`);
  if (typeof manifest.abi !== "string" || !SHA256_HEX.test(manifest.abi)) throw new Error(`${generation}/manifest.json has no abi`);
  const out: GenerationProvenance = { abi: manifest.abi };
  if (manifest.buildId !== undefined) {
    if (typeof manifest.buildId !== "string" || !SHA256_HEX.test(manifest.buildId))
      throw new Error(`${generation}/manifest.json: buildId is not a 64-hex SHA-256`);
    out.buildId = manifest.buildId;
  }
  if (manifest.layoutContract !== undefined) {
    const layout = manifest.layoutContract;
    if (typeof layout !== "number" || !Number.isInteger(layout) || layout < 1)
      throw new Error(`${generation}/manifest.json: layoutContract is not a positive integer (the SPROUT_APP_LAYOUT_CONTRACT number)`);
    out.layoutContract = layout;
  }
  return out;
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && Object(value) === value && !Array.isArray(value);

/** Files whose hashes shape what the compiler emits, beyond the app ABI: the driver, kit entry, runtime pipeline and compiler tree. */
export const COMPILE_IDENTITY_PREFIXES = ["build/", "vendor/", "runtime/", "generation/compiler/"];
export function isCompileIdentityFile(rel: string): boolean {
  return rel === "compile" || COMPILE_IDENTITY_PREFIXES.some((prefix) => rel.startsWith(prefix));
}

/**
 * The compiler/driver identity of a packed kit: sha256 over the sorted [path, sha256] pairs of the files that shape what a
 * compile emits besides the app ABI. A build-id-only change (prelude, shared C, common data) leaves it and the app ABI
 * unchanged, so the local build cache can reuse a kit's compiled app across that change (docs/kit.md).
 */
export function compileIdentity(files: Record<string, string>): string {
  const picked = Object.keys(files).filter(isCompileIdentityFile).sort();
  return sha256(JSON.stringify(picked.map((rel) => [rel, files[rel]])));
}

/**
 * The generation's four digests, checked against the release's inputs/expected.json (the build's own acceptance), plus the
 * optional buildId/layoutContract provenance fields when the generation manifest carries them. An open
 * generation (the provider its manifest records) checks native-host against `native-host-open`, as build/build.ts does: the open
 * host differs from the hardened one by design, and the other three digests are the same.
 */
export function generationDigests(generation: string, expectedFile = expectedFileFor(TARGET_ARCH), allowNew = false) {
  const provenance = generationProvenance(generation);
  const manifest = JSON.parse(readFileSync(join(generation, "manifest.json"), "utf8")) as { interfaceSha256?: unknown };
  if (typeof manifest.interfaceSha256 !== "string" || !SHA256_HEX.test(manifest.interfaceSha256)) {
    throw new Error(`${generation}/manifest.json has no interfaceSha256 (069 interface dump)`);
  }
  const declaredInterfaceSha256 = manifest.interfaceSha256;
  const interfaceFile = join(generation, "app-0/interface.json");
  if (!existsSync(interfaceFile)) throw new Error(`${generation} has no app-0/interface.json (069 interface dump)`);
  const interfaceSha256 = sha256(readFileSync(interfaceFile));
  if (interfaceSha256 !== declaredInterfaceSha256) {
    throw new Error(`${generation}/app-0/interface.json sha256 ${interfaceSha256.slice(0, 12)} differs from manifest.json interfaceSha256 ${declaredInterfaceSha256.slice(0, 12)}`);
  }
  // Design 069: the app ABI is the sha256 of app-0/app-abi.json (its spec and export table, which pack.ts checks imports against).
  const appAbiFile = join(generation, "app-0/app-abi.json");
  if (!existsSync(appAbiFile)) throw new Error(`${generation} has no app-0/app-abi.json (069 app ABI spec)`);
  const appAbiSha256 = sha256(readFileSync(appAbiFile));
  if (appAbiSha256 !== provenance.abi) throw new Error(`${generation}/app-0/app-abi.json sha256 ${appAbiSha256.slice(0, 12)} is not the manifest abi ${provenance.abi.slice(0, 12)}`);
  const got: Record<string, string | number> = { abi: provenance.abi, interfaceSha256 };
  if (provenance.buildId !== undefined) got.buildId = provenance.buildId;
  if (provenance.layoutContract !== undefined) got.layoutContract = provenance.layoutContract;
  Object.assign(got, {
    "module-a.so": sha256(readFileSync(join(generation, "native-host/module-a.so"))),
    "libsprout-native.so": sha256(readFileSync(join(generation, "native-host/libsprout-native.so"))),
    "native-host": sha256(readFileSync(join(generation, "native-host/native-host"))),
  });
  const pins = JSON.parse(readFileSync(expectedFile, "utf8")) as { generation: Record<string, string | number>; "native-host-open"?: string };
  const expected = { ...pins.generation };
  if (recordedProvider(generation) === "open") expected["native-host"] = pins["native-host-open"] ?? "unpinned-open-build";
  const differs = Object.entries(expected).filter(([key, want]) => got[key] !== want);
  if (differs.length > 0 && !allowNew) {
    const lines = differs.map(([key, want]) => `${key}: built ${String(got[key] ?? "?").slice(0, 12)}, expected ${String(want).slice(0, 12)}`);
    throw new Error(`the generation differs from ${relative(ROOT, expectedFile)} (update the pins and that file together, the archived Porffor upgrade notes):\n  ${lines.join("\n  ")}`);
  }
  return { got, expected, matchesExpected: differs.length === 0 };
}

export type PackOptions = { generation: string; version: string; outDir?: string; allowNew?: boolean };

/** Build the kit directory in `staging`, then tar it; returns the tarball's path, size and sha256. */
export async function pack(options: PackOptions) {
  // The build's output directory (out/ci, holding generation/) or the generation itself.
  const given = resolve(options.generation);
  const generation = existsSync(join(given, "generation/manifest.json")) ? join(given, "generation") : given;
  const version = options.version;
  if (!/^\d{4}\.\d{2}\.\d{2}(\.[1-9]\d*)?(-rc\.[1-9]\d*)?$/.test(version)) throw new Error(`version "${version}" is not a date version (YYYY.MM.DD[.N][-rc.K])`);
  const outDir = resolve(options.outDir ?? process.cwd());
  const name = kitName(version);
  const { got, matchesExpected } = generationDigests(generation, undefined, options.allowNew === true);
  const files = generationFiles(generation);

  const staging = mkdtempSync(join(tmpdir(), "sproutd-kit-"));
  const kit = join(staging, name);
  const copied: string[] = [];
  const put = (from: string, rel: string) => {
    mkdirSync(dirname(join(kit, rel)), { recursive: true });
    copyFileSync(from, join(kit, rel));
    copied.push(rel);
  };
  try {
    // The generation's slice, then the compiler where the compile expects it. The app-0 files and the host
    // manifest are normalised on the way in: what built the generation (paths, commands, the timestamp) stays
    // on the build machine, and two packs of one commit come out identical.
    for (const rel of files) {
      const dest = join(kit, "generation", rel);
      mkdirSync(dirname(dest), { recursive: true });
      const bytes = readFileSync(join(generation, rel));
      if ((rel.startsWith("app-0/") || rel === "native-host/manifest.json") && isText(bytes)) {
        const text = normaliseBuildDetail(bytes.toString("utf8"), generation);
        const leaked = buildPathsIn(text);
        if (leaked.length > 0) throw new Error(`refusing to pack generation/${rel}: it names a build-machine path (${leaked[0]})`);
        writeFileSync(dest, text);
      } else copyFileSync(join(generation, rel), dest);
      copied.push(join("generation", rel));
    }
    // The driver as it is: the kit's `build/` and `vendor/` are the repo's files, not a rewrite.
    for (const rel of DRIVER_FILES) put(join(ROOT, rel), rel);
    // The licence the kit's own code ships under, and the notice the third-party components require.
    put(join(ROOT, "LICENSE"), "LICENSE");
    // The long form of NOTICE (every component's licence text and pin), as the repo ships it.
    put(join(ROOT, "THIRD-PARTY.md"), "THIRD-PARTY.md");
    mkdirSync(dirname(join(kit, "NOTICE")), { recursive: true });
    writeFileSync(join(kit, "NOTICE"), kitNotice());
    copied.push("NOTICE");
    // BearSSL's archive (its headers are what the link reads); deps.ts extracts it, checking its pin.
    const bear = readdirSync(join(CACHE, "archives")).filter((file) => /^bearssl-[0-9a-f]{7}\.tar\.gz$/.test(file)).sort();
    if (bear.length === 0) throw new Error(`no BearSSL archive in ${join(CACHE, "archives")}: run \`bun run build\` once so build/deps.ts fetches it`);
    put(join(CACHE, "archives", bear[0]!), join("bearssl", bear[0]!));
    // The entry, executable, under the name the contract gives it.
    put(join(ROOT, "kit/compile.ts"), "compile");
    chmodSync(join(kit, "compile"), 0o755);
    // The runtime's own source pipeline (wrap.ts), so the kit compiles what the CLI compiles: same code, not a copy.
    const wrapPath = join(kit, "runtime/wrap.ts");
    mkdirSync(dirname(wrapPath), { recursive: true });
    writeFileSync(wrapPath, await runtimeWrap());
    copied.push("runtime/wrap.ts");
    // The CLI's bundler and its node built-in shims: the app is bundled the way `sproutboat build` bundles it.
    for (const file of await bundlerFiles()) {
      const rel = `runtime/${file.path.replace(/^src\//, "")}`;
      mkdirSync(dirname(join(kit, rel)), { recursive: true });
      writeFileSync(join(kit, rel), file.bytes);
      copied.push(rel);
    }
    // The two dates, read from the pinned sources that define them (the CLI's bundler imports SOCKETS_DATE
    // from the runtime package; the compile applies WORKERS_COMPAT_FLOOR as the CLI does).
    for (const file of await compatSources()) {
      mkdirSync(dirname(join(kit, file.path)), { recursive: true });
      writeFileSync(join(kit, file.path), file.text);
      copied.push(file.path);
    }
    mkdirSync(join(kit, "runtime/node_modules/@sproutboat/runtime"), { recursive: true });
    writeFileSync(
      join(kit, "runtime/node_modules/@sproutboat/runtime/package.json"),
      `${JSON.stringify({ name: "@sproutboat/runtime", version: "0.51.5", type: "module", exports: { ".": "./index.ts" } }, null, 2)}\n`,
    );
    copied.push("runtime/node_modules/@sproutboat/runtime/package.json");
    writeFileSync(
      join(kit, "runtime/node_modules/@sproutboat/runtime/index.ts"),
      '// The kit ships the runtime\'s wrap.ts; the CLI\'s bundler imports one value from its package entry.\nexport { SOCKETS_DATE } from "../../../sockets-date.ts";\n',
    );
    copied.push("runtime/node_modules/@sproutboat/runtime/index.ts");
    writeFileSync(join(kit, "runtime/PROVENANCE.md"), runtimeProvenance());
    copied.push("runtime/PROVENANCE.md");
    // One mode for every file the packer did not make executable, so the tar does not record the umask of the
    // machine that packed it (`compile` stays 0755).
    for (const rel of copied) if (rel !== "compile") chmodSync(join(kit, rel), 0o644);
    const normaliseDirs = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        normaliseDirs(join(dir, entry.name));
        chmodSync(join(dir, entry.name), 0o755);
      }
    };
    normaliseDirs(kit);
    chmodSync(kit, 0o755);
    // `porffor/` is the same tree the generation compiled with, named where the contract expects it.
    try {
      symlinkSync("generation/compiler", join(kit, "porffor"), "dir");
    } catch {
      // A filesystem without symlinks still has the tree in generation/compiler; nothing reads porffor/.
    }

    // Every file, by SHA-256: the compile refuses a kit that does not match.
    const packedFiles = Object.fromEntries(copied.map((rel) => [rel, sha256(readFileSync(join(kit, rel)))]));
    const manifest = {
      version,
      abi: got.abi,
      interfaceSha256: got.interfaceSha256,
      ...(got.buildId !== undefined ? { buildId: got.buildId } : {}),
      ...(got.layoutContract !== undefined ? { layoutContract: got.layoutContract } : {}),
      target: TARGET,
      compileIdentity: compileIdentity(packedFiles),
      generationDigests: got,
      runtime: RUNTIME,
      hostTargets: HOST_TARGETS,
      files: packedFiles,
    };
    writeFileSync(join(kit, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

    mkdirSync(outDir, { recursive: true });
    const tarball = join(outDir, `${name}.tar.gz`);
    rmSync(tarball, { force: true });
    const tar = (flags: string[]) => Bun.spawnSync(["tar", ...flags, "-czf", tarball, "-C", staging, name]);
    // Reproducible where the tar allows it (GNU tar on the release runner); plain otherwise (macOS bsdtar).
    let run = tar(["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner"]);
    if (run.exitCode !== 0) run = tar([]);
    if (run.exitCode !== 0) throw new Error(`tar failed: ${run.stderr.toString().slice(-800)}`);
    const digest = sha256(readFileSync(tarball));
    writeFileSync(`${tarball}.sha256`, `${digest}  ${name}.tar.gz\n`);
    return {
      out: tarball,
      checksum: `${tarball}.sha256`,
      bytes: statSync(tarball).size,
      sha256: digest,
      version,
      abi: got.abi,
      interfaceSha256: got.interfaceSha256,
      matchesExpected,
      files: copied.length + 1,
    };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const allowNew = argv.includes("--allow-new");
  const positional: string[] = [];
  let outDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--allow-new") continue;
    if (arg === "--out") {
      outDir = argv[++i];
      if (outDir === undefined) throw new Error("--out needs a directory");
      continue;
    }
    if (arg.startsWith("--")) throw new Error(`unknown argument ${arg}: bun build/kit.ts GENERATION VERSION [--out DIR] [--allow-new]`);
    positional.push(arg);
  }
  const [generation, version] = positional;
  if (!generation || !version || positional.length !== 2) throw new Error("usage: bun build/kit.ts GENERATION VERSION [--out DIR] [--allow-new]");
  const result = await pack({ generation, version: version!, outDir, allowNew });
  console.log(JSON.stringify(result, null, 2));
}
