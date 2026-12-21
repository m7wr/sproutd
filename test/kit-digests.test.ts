// generationDigests (build/kit.ts): the release packs the kit from the generation it just built, and an open-mode build's
// native-host is pinned as `native-host-open`, not as the hardened `generation.native-host`. Design 069 adds optional
// buildId/layoutContract provenance and the kit's compileIdentity (the local build-cache key beside the app ABI).
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileIdentity, generationDigests, generationProvenance } from "../build/kit";

const dir = mkdtempSync(join(tmpdir(), "kit-digests-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const interfaceText = '{"format": 1}\n';
const interfaceSha256 = sha(interfaceText);
// The app ABI is the sha256 of app-0/app-abi.json (design 069).
const appAbiText = '{"format":1}\n';
const APP_ABI = sha(appAbiText);

function generation(provider: "open" | "hardened", extra: Record<string, unknown> = {}) {
  const gen = join(dir, provider + (extra.buildId === undefined ? "" : `-${String(extra.buildId).slice(0, 4)}`));
  mkdirSync(join(gen, "native-host"), { recursive: true });
  mkdirSync(join(gen, "app-0"), { recursive: true });
  writeFileSync(join(gen, "manifest.json"), JSON.stringify({ abi: APP_ABI, interfaceSha256, provider, ...extra }));
  writeFileSync(join(gen, "app-0/interface.json"), interfaceText);
  writeFileSync(join(gen, "app-0/app-abi.json"), appAbiText);
  for (const f of ["module-a.so", "libsprout-native.so"]) writeFileSync(join(gen, "native-host", f), f);
  writeFileSync(join(gen, "native-host/native-host"), `host-${provider}`);
  return gen;
}

const expectedFile = join(dir, "expected.json");
writeFileSync(
  expectedFile,
  JSON.stringify({
    generation: { abi: APP_ABI, "module-a.so": sha("module-a.so"), "libsprout-native.so": sha("libsprout-native.so"), "native-host": sha("host-hardened") },
    "native-host-open": sha("host-open"),
  }),
);

test("an open generation is checked against native-host-open", () => {
  expect(generationDigests(generation("open"), expectedFile).matchesExpected).toBe(true);
});

test("a hardened generation is checked against generation.native-host", () => {
  expect(generationDigests(generation("hardened"), expectedFile).matchesExpected).toBe(true);
});

test("an open host that matches only the hardened pin is refused", () => {
  const gen = generation("open");
  writeFileSync(join(gen, "native-host/native-host"), "host-hardened");
  expect(() => generationDigests(gen, expectedFile)).toThrow(/native-host: built/);
});

test("buildId and layoutContract are provenance: carried when present, ignored by an expected file that has none, and pinned when it does", () => {
  const buildA = "1".repeat(64);
  const buildB = "2".repeat(64);
  const gen = generation("hardened", { buildId: buildA, layoutContract: 2 });
  expect(generationProvenance(gen)).toEqual({ abi: APP_ABI, buildId: buildA, layoutContract: 2 });
  // The old expected file (abi + binaries only) still matches; the provenance fields are not checked against it.
  const result = generationDigests(gen, expectedFile);
  expect(result.matchesExpected).toBe(true);
  expect(result.got.buildId).toBe(buildA);
  expect(result.got.layoutContract).toBe(2);
  // A generation manifest with the same app ABI and another build id still matches the old pins: buildId is not the ABI.
  expect(generationDigests(generation("hardened", { buildId: buildB }), expectedFile).matchesExpected).toBe(true);
  // Once the expected file pins buildId, a different one is refused (provenance is reviewed at the freeze).
  const pinned = join(dir, "expected-pinned.json");
  writeFileSync(pinned, JSON.stringify({ generation: { abi: APP_ABI, buildId: buildA, "module-a.so": sha("module-a.so"), "libsprout-native.so": sha("libsprout-native.so"), "native-host": sha("host-hardened") } }));
  expect(generationDigests(gen, pinned).matchesExpected).toBe(true);
  expect(() => generationDigests(generation("hardened", { buildId: buildB }), pinned)).toThrow(/buildId: built 222222222222, expected 111111111111/);
});

test("a malformed buildId or layoutContract in a generation manifest is refused", () => {
  const badBuild = generation("hardened", { buildId: "xyz", layoutContract: 2 });
  expect(() => generationProvenance(badBuild)).toThrow(/buildId is not a 64-hex SHA-256/);
  const badLayout = generation("hardened", { layoutContract: "" });
  expect(() => generationProvenance(badLayout)).toThrow(/layoutContract is not a positive integer/);
  // The spelling is the C header's number: the string "tail-tables-2" or "2" is not the layout contract.
  expect(() => generationProvenance(generation("hardened", { layoutContract: "2" }))).toThrow(/layoutContract is not a positive integer/);
});

test("compileIdentity follows the compiler and driver files, not app-0, the prelude or build provenance", () => {
  const base: Record<string, string> = {
    compile: sha("entry"),
    "build/a21/compile-app.ts": sha("driver"),
    "vendor/toolchain/a21/compile/pack.ts": sha("pack"),
    "runtime/wrap.ts": sha("wrap"),
    "generation/compiler/compiler/render.js": sha("render"),
    "generation/app-0/shared-prelude.js": sha("prelude-1"),
    "generation/manifest.json": sha("manifest-1"),
    "generation/native-host/module-a.so": sha("module-a"),
    LICENSE: sha("license"),
  };
  const id = compileIdentity(base);
  expect(id).toMatch(/^[0-9a-f]{64}$/);
  // A build-id-only release changes the prelude, the generation manifest and the runtime module: same identity.
  const buildIdOnly = { ...base, "generation/app-0/shared-prelude.js": sha("prelude-2"), "generation/manifest.json": sha("manifest-2"), "generation/native-host/module-a.so": sha("module-b") };
  expect(compileIdentity(buildIdOnly)).toBe(id);
  // A driver, entry, runtime wrapper or compiler change gives a new identity.
  for (const rel of ["compile", "build/a21/compile-app.ts", "vendor/toolchain/a21/compile/pack.ts", "runtime/wrap.ts", "generation/compiler/compiler/render.js"]) {
    expect(compileIdentity({ ...base, [rel]: sha(rel + "-changed") })).not.toBe(id);
  }
});

test("the interface file and manifest interfaceSha256 must agree", () => {
  const gen = generation("hardened");
  writeFileSync(join(gen, "app-0/interface.json"), '{"format": 1, "changed": true}\n');
  expect(() => generationDigests(gen, expectedFile)).toThrow(/interface\.json sha256 .* differs from manifest\.json interfaceSha256/);
  writeFileSync(join(gen, "manifest.json"), JSON.stringify({ abi: APP_ABI, provider: "hardened" }));
  expect(() => generationDigests(gen, expectedFile)).toThrow(/has no interfaceSha256/);
});

test("a generation whose app-0/app-abi.json is not its manifest abi is refused", () => {
  const gen = generation("open");
  writeFileSync(join(gen, "app-0/app-abi.json"), '{"format":2}\n');
  expect(() => generationDigests(gen, expectedFile)).toThrow(/app-abi\.json sha256 .* is not the manifest abi/);
});
