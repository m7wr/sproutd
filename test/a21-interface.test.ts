// Design 069 / 11 interface.json: canonical sorted JSON, schema validation and the admission key edge.
// Cheap: no compiler run, no generation built. The dump hook itself is a Porffor patch (exact owner approval
// pending); the template integration is exercised by the full integration run recorded in the task report.
import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INTERFACE_FORMAT, canonicalInterface, interfaceBytes } from "../build/a21/interface";
import { admissionKey } from "../vendor/toolchain/a21/compile/index";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function rawInterface() {
  return {
    format: INTERFACE_FORMAT,
    codegen: {
      mayHaveBigInt: true,
      globalObjectUsed: true,
      usedTypes: [7, 1, 2, 2],
      moduleClosureSlots: 16,
      definedKeys: ["map", "then", "map"],
      memberDemands: ["get", "set"],
      globalDemands: ["Response", "fetch"],
      objectHackAssigned: ["__L_count", "__L_head"],
      objectHackShadowed: [],
      objectHackers: ["Array", "Map"],
      globalInfer: { "z#m1": null, "a#m1": 6 },
    },
    builtins: { __Math_abs: 42, __Porffor_add: 7 },
    globals: ["Response", "Request", "Response"],
  };
}

test("canonicalInterface sorts sets and map keys, so variant dumps canonicalise to identical bytes", () => {
  const one = rawInterface();
  const two = rawInterface();
  two.codegen.usedTypes = [1, 2, 7];
  two.codegen.definedKeys = ["map", "then"];
  two.codegen.memberDemands = ["set", "get"];
  two.codegen.globalDemands = ["fetch", "Response"];
  two.codegen.objectHackAssigned = ["__L_head", "__L_count"];
  two.codegen.objectHackers = ["Map", "Array"];
  two.codegen.globalInfer = { "a#m1": 6, "z#m1": null };
  two.builtins = { __Porffor_add: 7, __Math_abs: 42 };
  two.globals = ["Request", "Response"];
  // Object key order differs too.
  const reordered = { globals: two.globals, builtins: two.builtins, codegen: two.codegen, format: two.format };
  expect(interfaceBytes(one)).toBe(interfaceBytes(two));
  expect(interfaceBytes(reordered)).toBe(interfaceBytes(two));
  expect(interfaceBytes(one)).toBe(interfaceBytes(one));
  expect(canonicalInterface(one).codegen.usedTypes).toEqual([1, 2, 7]);
  expect(canonicalInterface(one).codegen.globalInfer).toEqual({ "a#m1": 6, "z#m1": null });
  expect(Object.keys(canonicalInterface(one).builtins)).toEqual(["__Math_abs", "__Porffor_add"]);
});

test("a codegen state change changes the canonical bytes and the app ABI hash input", () => {
  const base = interfaceBytes(rawInterface());
  const variants = [
    { ...rawInterface(), codegen: { ...rawInterface().codegen, mayHaveBigInt: false } },
    { ...rawInterface(), codegen: { ...rawInterface().codegen, moduleClosureSlots: 17 } },
    { ...rawInterface(), codegen: { ...rawInterface().codegen, usedTypes: [1, 2, 7, 8] } },
    { ...rawInterface(), codegen: { ...rawInterface().codegen, objectHackers: ["Array", "Map", "Set"] } },
    { ...rawInterface(), codegen: { ...rawInterface().codegen, globalInfer: { "a#m1": 6, "z#m1": 7 } } },
    { ...rawInterface(), builtins: { __Math_abs: 42, __Porffor_add: 8 } },
    { ...rawInterface(), globals: ["Request", "Response", "fetch"] },
  ];
  const hashes = new Set([sha(base)]);
  for (const variant of variants) {
    const bytes = interfaceBytes(variant);
    expect(bytes).not.toBe(base);
    hashes.add(sha(bytes));
  }
  expect(hashes.size).toBe(variants.length + 1);
});

test("canonicalInterface refuses unknown fields and implementation data (no timestamps, paths or common ranges)", () => {
  const withTop = { ...rawInterface(), timestamp: "2026-12-19T00:00:00Z" };
  expect(() => interfaceBytes(withTop)).toThrow(/unknown key "timestamp"/);
  const withPath = { ...rawInterface(), sourcePath: "/home/runner/worker.js" };
  expect(() => interfaceBytes(withPath)).toThrow(/unknown key "sourcePath"/);
  const withCodegenPrelude = { ...rawInterface(), codegen: { ...rawInterface().codegen, prelude: "abc" } };
  expect(() => interfaceBytes(withCodegenPrelude)).toThrow(/codegen has an unknown key "prelude"/);
  const withCommon = { ...rawInterface(), commonDataEnd: 634536 };
  expect(() => interfaceBytes(withCommon)).toThrow(/unknown key "commonDataEnd"/);
  const missing = rawInterface() as Record<string, any>;
  delete missing.codegen.objectHackers;
  expect(() => interfaceBytes(missing)).toThrow(/codegen has no "objectHackers"/);
});

test("definedKeys is narrowed to the markers and method names: a dump of every prelude string is refused", () => {
  const withKeys = (definedKeys: string[]) => ({ ...rawInterface(), codegen: { ...rawInterface().codegen, definedKeys } });
  // What the narrowed hook writes: the three markers and builtin prototype method names.
  expect(canonicalInterface(withKeys(["#arrayIterator", "#hasInstance", "Proxy", "push", "$charAt", "getUTCDate"])).codegen.definedKeys).toEqual([
    "#arrayIterator",
    "#hasInstance",
    "$charAt",
    "Proxy",
    "getUTCDate",
    "push",
  ]);
  // The wide dump of draft v1 (every string literal, template chunk and property name) would move the app ABI on an ordinary prelude edit.
  for (const wide of ["invalid request body", "/runtime-extra", "independent-0", "", "a b", "x-forwarded-for", "#other"]) {
    expect(() => interfaceBytes(withKeys(["push", wide]))).toThrow(/not a marker or a method name: the dump hook is not the narrowed one/);
  }
});

test("canonicalInterface refuses the wrong format and wrong field types", () => {
  expect(() => interfaceBytes({ ...rawInterface(), format: 2 })).toThrow(/format 2 is not 1/);
  expect(() => interfaceBytes({ ...rawInterface(), builtins: {} })).toThrow(/builtins is empty/);
  expect(() => interfaceBytes({ ...rawInterface(), globals: [] })).toThrow(/globals is empty/);
  expect(() => interfaceBytes({ ...rawInterface(), globals: ["Response", 7] })).toThrow(/globals\[1\] is not a string/);
  expect(() => interfaceBytes({ ...rawInterface(), builtins: { __Math_abs: -1 } })).toThrow(/builtins\.__Math_abs is not a non-negative integer/);
  expect(() => interfaceBytes({ ...rawInterface(), codegen: { ...rawInterface().codegen, mayHaveBigInt: "yes" } })).toThrow(/codegen\.mayHaveBigInt is not a boolean/);
  expect(() => interfaceBytes({ ...rawInterface(), codegen: { ...rawInterface().codegen, globalInfer: { "a#m1": "number" } } })).toThrow(/codegen\.globalInfer\.a#m1 is not a non-negative integer/);
});

function frozenTree(root: string, interfaceText: string): string {
  const frozen = join(root, "generation");
  mkdirSync(join(frozen, "app-0"), { recursive: true });
  const files: Record<string, string> = {
    "manifest.json": JSON.stringify({ abi: "a".repeat(64) }),
    "app-0/shared-prelude.js": "// prelude\n",
    "app-0/anchor-ns.js": "// anchor\n",
    "app-0/app.js": 'import "./worker.js";\n',
    "app-0/worker.js": "// worker\n",
    "app-0/metadata.json": "{}\n",
    "app-0/interface.json": interfaceText,
  };
  for (const [rel, body] of Object.entries(files)) writeFileSync(join(frozen, rel), body);
  return frozen;
}

test("admissionKey covers app-0/interface.json and refuses a generation without it", () => {
  const a = mkdtempSync(join(tmpdir(), "interface-key-"));
  const b = mkdtempSync(join(tmpdir(), "interface-key-"));
  dirs.push(a, b);
  const frozenA = frozenTree(a, '{"format": 1}\n');
  const frozenB = frozenTree(b, '{"format": 1, "changed": true}\n');
  const keyA = admissionKey(frozenA);
  expect(keyA).toMatch(/^[0-9a-f]{64}$/);
  expect(admissionKey(frozenA)).toBe(keyA);
  expect(admissionKey(frozenB)).not.toBe(keyA);
  rmSync(join(frozenA, "app-0/interface.json"));
  expect(() => admissionKey(frozenA)).toThrow(/has no app-0\/interface\.json/);
});
