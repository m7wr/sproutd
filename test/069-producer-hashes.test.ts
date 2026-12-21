// Design 069: the app ABI must come out identical from every tree that builds a generation. The files that produce it are
// hashed here against test/069-producer-hashes.json, and the same JSON is committed with the same files wherever
// generations are built: a change to one of them changes the JSON in the same commit, and a tree that has not taken
// the change fails this test until it does.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "../build/deps";

const PRODUCERS = [
  "build/a21/prepare-dynamic-template.ts",
  "build/a21/interface.ts",
  "vendor/toolchain/a21/compile/app-abi.ts",
  "vendor/toolchain/a21/compile/sprout-app-abi.ts",
] as const;

const sha = (file: string) => createHash("sha256").update(readFileSync(join(ROOT, file))).digest("hex");

test("the app ABI producers are the committed ones", () => {
  const pinned = JSON.parse(readFileSync(join(ROOT, "test/069-producer-hashes.json"), "utf8")) as Record<string, string>;
  expect(Object.keys(pinned).sort()).toEqual([...PRODUCERS].sort());
  const got = Object.fromEntries(PRODUCERS.map((file) => [file, sha(file)]));
  expect(got).toEqual(pinned);
});

test("the template and pack.ts take the app ABI from the one shared module", () => {
  const template = readFileSync(join(ROOT, "build/a21/prepare-dynamic-template.ts"), "utf8");
  const pack = readFileSync(join(ROOT, "vendor/toolchain/a21/compile/pack.ts"), "utf8");
  expect(template).toContain('from "../../vendor/toolchain/a21/compile/app-abi"');
  expect(pack).toContain('from "./app-abi"');
  // Neither keeps a producer of its own: the only app ABI hash is appAbiOf over the shared spec.
  expect(template).toContain("const abi = appAbi.abi;");
  expect(pack).not.toMatch(/abi\s*=\s*sha256Hex\(/);
});
