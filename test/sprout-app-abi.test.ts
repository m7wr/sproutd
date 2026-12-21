// Unit tests for the SproutAppV1 v2 / load-time bases helpers (design 069, task #550).
// No generation build needed; the producer integration is exercised by test/a21-template-smoke.ts on Linux.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  appBaseDefinitions,
  appInstallBaselines,
  appRelocationExterns,
  appRelocationLines,
  relativeAppNames,
  renumberAppHook,
  SPROUT_APP_LAYOUT_CONTRACT,
  SPROUT_APP_VERSION,
  sproutAppAbiHeader,
  type DataReloc,
} from "../vendor/toolchain/a21/compile/sprout-app-abi";
import { ROOT } from "../build/deps";

test("SproutAppV1 v2 header carries the layout contract, SproutBases and install(const SproutBases*)", () => {
  const header = sproutAppAbiHeader("PORF_CC ", "u64,jsval,jsval");
  expect(header).toContain("#define SPROUT_APP_LAYOUT_CONTRACT 2u");
  expect(header).toContain("typedef struct {\n u32 fnBase;");
  expect(header).toContain("} SproutBases;");
  expect(header).toContain("unsigned version,size,layoutContract; const char* hash;");
  expect(header).toContain("u32 appCount,zeroSize,dataSize,nameSize;");
  expect(header).toContain("void (*install)(const SproutBases*);");
  expect(header).toContain("typedef PORF_CC jsval (*SproutThunk)(u64,jsval,jsval);");
  expect({ version: SPROUT_APP_VERSION, layout: SPROUT_APP_LAYOUT_CONTRACT }).toEqual({ version: 2, layout: 2 });
});

test("both app-module producers use the shared v2 header, bases and hook helpers", () => {
  const template = readFileSync(join(ROOT, "build/a21/prepare-dynamic-template.ts"), "utf8");
  const pack = readFileSync(join(ROOT, "vendor/toolchain/a21/compile/pack.ts"), "utf8");
  for (const source of [template, pack]) {
    expect(source).toContain("sproutAppAbiHeader(");
    expect(source).toContain("appBaseDefinitions(");
    expect(source).toContain("appInstallBaselines(");
    expect(source).toContain("appRelocationExterns(");
    expect(source).toContain("appRelocationLines(");
    expect(source).toContain("relativeAppNames(");
    expect(source).toContain("renumberAppHook(");
  }
  // Both fail closed on a compiler tree without the render relative-addressing draft (0027).
  expect(template).toContain('renderText.includes("const dataRelocs = [];")');
  expect(template).toContain("metadata lacks zeroDataEnd/relocs");
  expect(pack).toContain("metadata lacks zeroDataEnd/relocs");
  // The manifest field is the C header number (checkKit and generationProvenance refuse a string), not the metadata label.
  expect(template).toContain("layoutContract: SPROUT_APP_LAYOUT_CONTRACT,");
  expect(template).not.toContain('layoutContract: "tail-tables-2"');
});

function writeName(image: Uint8Array, address: number, name: string): number {
  const index = address - 16;
  const length = name.length;
  image[index] = length & 0xff;
  image[index + 1] = (length >>> 8) & 0xff;
  image[index + 2] = (length >>> 16) & 0xff;
  image[index + 3] = (length >>> 24) & 0xff;
  for (let i = 0; i < length; i++) image[index + 4 + i] = name.charCodeAt(i);
  return (4 + length + 7) & ~7;
}

test("app tail names are relative+1 from nameBase, 0 stays empty, shared common names get private copies", () => {
  // Names occupy [16, 80): common "start" at 32 (ends 48, the commonNameEnd), app "alpha" at 48, app "beta" at 64.
  const image = new Uint8Array(80 - 16);
  writeName(image, 32, "start");
  writeName(image, 48, "alpha");
  writeName(image, 64, "beta");
  // Common functions use offsets 32; app tail: alpha (at commonNameEnd), empty, shared "start", beta.
  const { blob, names } = relativeAppNames(image, 48, 80, [32, 32, 48, 0, 32, 64], 2);
  expect(names).toEqual([1, 0, 33, 17]);
  expect(names[0]).toBe(1); // the first app name is not mistaken for the empty name
  expect(blob.length).toBe(32 + 16); // original app tail [48, 80) plus one private copy of "start"
  // The private copy at relative offset 32 (encoded 33) is the common name bytes.
  expect(Array.from(blob.subarray(32, 32 + 9))).toEqual(Array.from(image.subarray(32 - 16, 32 - 16 + 9)));
});

test("app base definitions and install baselines shift an app's units by its compile-time offsets", () => {
  const meta = { fnBase: { app: 10 }, dbase: { app: 500 }, zbase: { app: 4200 } };
  expect(appBaseDefinitions(["app"])).toBe("u32 porf_fnbase_app = 0u;\nu32 porf_dbase_app = 0u;\nu32 porf_zbase_app = 0u;\n");
  const bases = appInstallBaselines(meta, ["app"], 9, 400, 4000);
  expect(bases).toBe("porf_fnbase_app=b->fnBase+1u;porf_dbase_app=b->dataBase+100u;porf_zbase_app=b->zeroBase+200u;");
  expect(() => appInstallBaselines({ fnBase: { app: 1 }, dbase: { app: 500 }, zbase: { app: 4200 } }, ["app"], 9, 400, 4000)).toThrow();
});

test("relocation externs and lines cover app and common target units and bounds-check slots", () => {
  const meta = { fnBase: { app: 10 }, dbase: { app: 500 }, zbase: { app: 4200 } };
  const relocs: DataReloc[] = [
    { at: 404, unit: "app", zero: false },
    { at: 408, unit: "builtins", zero: false },
    { at: 412, unit: "app", zero: true },
  ];
  const appUnits = new Set(["app"]);
  expect(appRelocationExterns(relocs, appUnits)).toBe("extern u32 porf_dbase_builtins;\n");
  const lines = appRelocationLines(relocs, meta, appUnits, 400, 4000);
  expect(lines).toContain("*(u32*)(MEM+b->dataBase+4u)+=(b->dataBase+100u);");
  expect(lines).toContain("*(u32*)(MEM+b->dataBase+8u)+=porf_dbase_builtins;");
  expect(lines).toContain("*(u32*)(MEM+b->dataBase+12u)+=(b->zeroBase+200u);");
  expect(() => appRelocationLines([{ at: 4, unit: "app", zero: false }], meta, appUnits, 400, 4000)).toThrow();
  expect(() => appRelocationLines([{ at: 404, unit: "bad-name", zero: false }], meta, appUnits, 400, 4000)).toThrow();
});

test("app hooks drop common cases, renumber app cases to app-local offsets and index tables by app_fn_base", () => {
  const invokeTables = `jsval porf_invoke(u32 idx, jsval callee) {\n  const u32 slot = porf_invoke_slot[idx];\n  return porf_thk[idx]((u64)(u32)callee.val, 0);\n}\n`;
  expect(renumberAppHook("porf_invoke", invokeTables, 10, true)).toBe(
    `jsval porf_invoke(u32 idx, jsval callee) {\n  const u32 slot = app_invoke_slot[idx - app_fn_base];\n  return porf_thk[idx]((u64)(u32)callee.val, 0);\n}\n`,
  );
  const oldInvoke = `jsval porf_invoke(u32 idx) {\n  switch (idx) {\n    case 3: return 1;\n    case 12: return 2;\n  }\n}\n`;
  expect(renumberAppHook("porf_invoke", oldInvoke, 10, false)).toBe(
    `jsval porf_invoke(u32 idx) {\n  switch (idx - app_fn_base) {\n\n    case 2: return 2;\n  }\n}\n`,
  );
  const dispatch = `jsval porf_coro_dispatch(porf_coro_call* call) {\n  switch (call->idx) {\n    case 8: return 0;\n    case 11: return 1;\n  }\n}\n`;
  expect(renumberAppHook("porf_coro_dispatch", dispatch, 10, false)).toBe(
    `jsval porf_coro_dispatch(porf_coro_call* call) {\n  switch (call->idx - app_fn_base) {\n\n    case 1: return 1;\n  }\n}\n`,
  );
  const frames = `u32 porf_coro_frame_bytes(u32 idx) {\n  switch (idx) {\n    case 9: return 8;\n    case 11: return 40;\n  }\n  return 0;\n}\n`;
  expect(renumberAppHook("porf_coro_frame_bytes", frames, 10, false)).toBe(
    `u32 porf_coro_frame_bytes(u32 idx) {\n  switch (idx - app_fn_base) {\n\n    case 1: return 40;\n  }\n  return 0;\n}\n`,
  );
});
