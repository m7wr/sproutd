// generationDigests (build/kit.ts): the release packs the kit from the generation it just built, and an open-mode build's
// native-host is pinned as `native-host-open`, not as the hardened `generation.native-host`.
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generationDigests } from "../build/kit";

const dir = mkdtempSync(join(tmpdir(), "kit-digests-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const interfaceText = '{"format": 1}\n';
const interfaceSha256 = sha(interfaceText);

function generation(provider: "open" | "hardened") {
  const gen = join(dir, provider);
  mkdirSync(join(gen, "native-host"), { recursive: true });
  mkdirSync(join(gen, "app-0"), { recursive: true });
  writeFileSync(join(gen, "manifest.json"), JSON.stringify({ abi: "a".repeat(64), interfaceSha256, provider }));
  writeFileSync(join(gen, "app-0/interface.json"), interfaceText);
  for (const f of ["module-a.so", "libsprout-native.so"]) writeFileSync(join(gen, "native-host", f), f);
  writeFileSync(join(gen, "native-host/native-host"), `host-${provider}`);
  return gen;
}

const expectedFile = join(dir, "expected.json");
writeFileSync(
  expectedFile,
  JSON.stringify({
    generation: { abi: "a".repeat(64), "module-a.so": sha("module-a.so"), "libsprout-native.so": sha("libsprout-native.so"), "native-host": sha("host-hardened") },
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

test("the interface file and manifest interfaceSha256 must agree", () => {
  const gen = generation("hardened");
  writeFileSync(join(gen, "app-0/interface.json"), '{"format": 1, "changed": true}\n');
  expect(() => generationDigests(gen, expectedFile)).toThrow(/interface\.json sha256 .* differs from manifest\.json interfaceSha256/);
  writeFileSync(join(gen, "manifest.json"), JSON.stringify({ abi: "a".repeat(64), provider: "hardened" }));
  expect(() => generationDigests(gen, expectedFile)).toThrow(/has no interfaceSha256/);
});
