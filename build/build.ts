// One generation from pinned inputs:  bun build/build.ts [OUT] [--porffor=alpha-28] [--allow-new] [--host-only] [--write-pins]
//   SPROUTD_PROVIDER=hardened|open: which sandbox provider the host compiles in. `hardened` is the way a production
//     generation is built: it fails when src/sandbox-hardened.h is missing instead of quietly building open. Without
//     the switch the tree decides (the header's presence), as before.
//   SPROUTD_REQUIRE_CLOSED=1: a host-only proof fixture that is missing fails the build instead of being skipped.
//   --porffor=alpha-28 (the default, and the only channel): Porffor alpha 28 with the toolchain's patch series
//     applied, on the alpha 21 line (build/a21/, src/a21/; the directories keep the a21 name). The compiler is the
//     patched tarball @sproutboat/toolchain ships (build/deps.ts porfforPatched), unpacked as it is. Its expected
//     digests are inputs/expected.json; a different generation builds only with --allow-new.
//   Alpha 19 and 21 to 27 are not buildable from this tree: the toolchain keeps one alpha, so their pristine
//     archives, patch chains and the alpha 19 tree are gone. Rebuild an older generation from an older sproutd
//     commit (the live generation is a deployed bundle, not a rebuild).
//   --host-only: OUT exists and only src/ (the host, bridge or ABI header) changed: keep
//   base and generation, recompile only what is newer than its object, relink.
//   OUT/base        patched compiler + the two template apps compiled (build/a21/base.ts)
//   OUT/generation  frozen runtime ABI, native-host, module-a.so, libsprout-native.so
//   SPROUTD_TARGET=aarch64-linux-gnu.2.31: build for aarch64 Linux (default x86_64-linux-gnu.2.31, build/deps.ts), checked
//     against inputs/expected-aarch64.json.
// Then checks the runtime's four digests against the channel's expected file (when it has one) and exits 1 on a
// difference unless --allow-new. A Porffor or prelude change is expected to differ: update the
// pins and the expected file together (the archived Porffor upgrade notes).
// --write-pins (maintainer repin workflow only): with an open build, if only native-host-open
// moved, rewrites that field in the channel's expected file and exits 0; refuses any other difference.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { A21_LINE_CHANNEL } from "./a21/base";
import { ROOT, TARGET, TARGET_ARCH } from "./deps";
import { generationProvenance } from "./kit";
import { chooseProvider, recordedProvider } from "./provider";
import { repinNativeHostOpen } from "./repin";

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const out = resolve(args[0] ?? join(ROOT, "out", `gen-${Date.now()}`));
const hostOnly = process.argv.includes("--host-only");
const allowNew = process.argv.includes("--allow-new");
const writePins = process.argv.includes("--write-pins");
// The expected digests of each channel's generation (the archived Porffor upgrade notes, "Generations and channels"); null: none yet.
// Per target (build/deps.ts TARGET): x86-64 is inputs/expected.json, aarch64 (SPROUTD_TARGET=aarch64-linux-gnu.2.31) its own file.
const EXPECTED = { "alpha-28": TARGET_ARCH === "aarch64" ? "inputs/expected-aarch64.json" : "inputs/expected.json" } as const;
type Channel = keyof typeof EXPECTED;
const channelArg = (process.argv.find((a) => a.startsWith("--porffor=")) ?? `--porffor=${A21_LINE_CHANNEL}`).slice("--porffor=".length);
if (!(channelArg in EXPECTED))
  throw new Error(
    `--porffor=${channelArg}: no longer supported, the toolchain keeps one Porffor alpha (${A21_LINE_CHANNEL}); build older generations from an older sproutd commit`,
  );
// SAFETY: checked against the keys of EXPECTED above.
const channel = channelArg as Channel;
const step = (name: string, command: string[]) => {
  console.error(`== ${name}`);
  const run = Bun.spawnSync(command, { stdout: "inherit", stderr: "inherit", cwd: ROOT });
  if (run.exitCode !== 0) throw new Error(`${name} failed (exit ${run.exitCode})`);
};
const generation = join(out, "generation");
if (hostOnly && !existsSync(join(generation, "manifest.json"))) throw new Error(`--host-only needs an existing generation in ${out}`);
/**
 * Print the four digests with matchesExpected (null: the channel has no expected file); exit 1 on a difference unless --allow-new.
 * `abi` is the app ABI; `buildId` and `layoutContract` are printed and pinned when the generation manifest carries them
 * (provenance only, never compared against modules).
 */
function verify(): never {
  const provenance = generationProvenance(generation);
  const sha = (f: string) => createHash("sha256").update(readFileSync(join(generation, "native-host", f))).digest("hex");
  const got: { abi: string; buildId?: string; layoutContract?: number; "module-a.so": string; "libsprout-native.so": string; "native-host": string } = {
    abi: provenance.abi,
    ...(provenance.buildId !== undefined ? { buildId: provenance.buildId } : {}),
    ...(provenance.layoutContract !== undefined ? { layoutContract: provenance.layoutContract } : {}),
    "module-a.so": sha("module-a.so"),
    "libsprout-native.so": sha("libsprout-native.so"),
    "native-host": sha("native-host"),
  };
  const file = EXPECTED[channel];
  // The private build compiles the closed sandbox provider in (src/sandbox-hardened.h, build/a21/build-native-host.ts passes
  // -DSPROUTD_PROVIDER_HEADER) and its native-host is the pinned `generation` one. The open build links the open provider alone, so its
  // native-host differs by design and has its own pin, `native-host-open`; the other three artifacts are the same. The provider comes
  // from the switch, never from the header's presence, and the generation must record the provider it was built with.
  const provider = chooseProvider(ROOT, "build");
  const openBuild = provider === "open";
  const recorded = recordedProvider(generation);
  if (recorded !== provider) {
    console.error(`the generation records provider ${recorded ?? "none"} but this build chose ${provider}: rebuild the host (SPROUTD_PROVIDER=${provider})`);
    process.exit(1);
  }
  const pins = file && existsSync(join(ROOT, file)) ? (JSON.parse(readFileSync(join(ROOT, file), "utf8")) as { generation?: Record<string, string | number>; "native-host-open"?: string }) : null;
  const expected = pins?.generation ?? null;
  const want = expected ? { ...expected } : null;
  if (want && openBuild) want["native-host"] = pins?.["native-host-open"] ?? "unpinned-open-build";
  const same = want ? Object.entries(want).every(([k, v]) => got[k as keyof typeof got] === v) : null;
  console.log(JSON.stringify({ out: generation, channel, target: TARGET, provider, ...got, matchesExpected: same }, null, 2));
  if (writePins) {
    if (!openBuild) {
      console.error("--write-pins only updates the open build's native-host-open pin (SPROUTD_PROVIDER=open)");
      process.exit(1);
    }
    if (!file || !pins || !existsSync(join(ROOT, file))) {
      console.error("--write-pins needs an existing expected file for this channel and target");
      process.exit(1);
    }
    try {
      const text = readFileSync(join(ROOT, file), "utf8");
      const updated = repinNativeHostOpen(text, got, file);
      if (updated === null) {
        console.error(`${file}: native-host-open is already ${got["native-host"]}; nothing to write`);
        process.exit(0);
      }
      writeFileSync(join(ROOT, file), updated);
      console.error(`updated ${file}: native-host-open = ${got["native-host"]}`);
      process.exit(0);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  }
  if (same !== true && !allowNew) {
    const onlyOpenHostMoved =
      openBuild &&
      file &&
      expected &&
      got.abi === expected.abi &&
      got["module-a.so"] === expected["module-a.so"] &&
      got["libsprout-native.so"] === expected["libsprout-native.so"] &&
      got["native-host"] !== pins?.["native-host-open"];
    if (onlyOpenHostMoved) {
      console.error(
        `the generation differs from ${file}: only native-host-open moved (${pins?.["native-host-open"] ?? "unset"} -> ${got["native-host"]}). Do not edit expected files by hand; a maintainer updates this pin with the repin-native-host workflow.`,
      );
    } else {
      console.error(file ? `the generation differs from ${file}: rebuild with --allow-new to accept a new one${openBuild ? ` (the open build's native-host is pinned as "native-host-open")` : ""}` : `${channel} has no expected file: build it with --allow-new`);
    }
    process.exit(1);
  }
  process.exit(0);
}
if (!hostOnly) {
  const { buildBaseA21 } = await import("./a21/base");
  console.error(`== base (${channel})`);
  const base = await buildBaseA21(join(out, "base"), channel);
  step(`generation (${channel})`, [process.execPath, join(ROOT, "build/a21/prepare-dynamic-template.ts"), base, "3", `--out=${generation}`]);
}
step(`host (${channel})`, [process.execPath, join(ROOT, "build/a21/build-native-host.ts"), generation, ...(hostOnly ? ["--relink"] : [])]);
verify();
