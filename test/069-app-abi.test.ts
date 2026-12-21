// Design 069 F1/F2/F3 (vendor/toolchain/a21/compile/app-abi.ts): the app ABI holds only what app machine code binds to,
// a prelude-only change keeps it and moves the build id, and the pack-time import check refuses an app that binds to
// anything outside the export table. Fixture metadata only; the generation build runs the producer on Linux.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  APP_ABI_FILE,
  APP_LAYOUT,
  AppImportError,
  type AppAbiMeta,
  appAbiExports,
  appAbiOf,
  appAbiSpec,
  buildIdOf,
  canonicalJson,
  checkAppImports,
  normalisePrototype,
  readAppAbi,
} from "../vendor/toolchain/a21/compile/app-abi";
import { ROOT } from "../build/deps";

const sha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const f = (sym: string, unit: string, proto: string, flags = 0, length = 0) => ({ sym, unit, proto, flags, length });

/**
 * A generation's first variant: builtins (3 functions), a prelude module unit `pre1` (2), intl (2), the entry `ent`, then the
 * app unit `app1`. Data: builtins at 16..64, pre1 64..96, intl 96..112, app 112.. . Zero: builtins 4194304.., pre1, intl, app.
 */
function fixture(): { meta: AppAbiMeta & { funcs: ReturnType<typeof f>[] }; image: Uint8Array; commonCount: number } {
  const funcs = [
    f("p_builtins__get_Array", "builtins", "u32 p_builtins__get_Array(void);"),
    f("p_builtins_Error", "builtins", "jsval p_builtins_Error(jsval, jsval, jsval, jsval);", 1, 1),
    f("p_builtins___Porffor_object_get_ic", "builtins", "jsval p_builtins___Porffor_object_get_ic(jsval, jsval, i32, i32);"),
    f("p_pre1__helper", "pre1", "jsval p_pre1__helper(jsval);"),
    f("p_pre1__other", "pre1", "jsval p_pre1__other(jsval, jsval);"),
    f("p_intl___Date_prototype_toLocaleString", "intl", "jsval p_intl___Date_prototype_toLocaleString(jsval, jsval);", 0, 2),
    f("p_intl__anonymous_10", "intl", "jsval p_intl__anonymous_10(u32, jsval);"),
    f("p_ent__mod_ent", "ent", "void p_ent__mod_ent(void);"),
    f("p_app1__handler", "app1", "jsval p_app1__handler(jsval);"),
  ];
  const meta = {
    appUnit: "app1",
    fnBase: { builtins: 0, pre1: 3, intl: 5, ent: 7, app1: 8 },
    dbase: { builtins: 16, pre1: 64, intl: 96, ent: 112, app1: 112 },
    zbase: { builtins: 4194304, pre1: 4194400, intl: 4194500, ent: 4194600, app1: 4194600 },
    funcs,
    globals: [
      { name: "g_Response", type: "jsval" },
      { name: "g_getptr_Array", type: "u32" },
      { name: "g___forkHandler", type: "jsval" },
      { name: "g_cache_mpre1", type: "jsval" },
      { name: "g_env_mapp1", type: "jsval" },
    ],
  };
  const image = new Uint8Array(200);
  for (let i = 0; i < image.length; i++) image[i] = (i * 7) & 0xff;
  return { meta, image, commonCount: 8 };
}

/** The same generation after a prelude-only change: a function inserted mid-prelude, prelude data and zero data grown, a module-suffixed global added. */
function preludeOnlyChange() {
  const base = fixture();
  const funcs = [...base.meta.funcs];
  funcs.splice(4, 0, f("p_pre1__inserted", "pre1", "jsval p_pre1__inserted(jsval);"));
  const meta = {
    ...base.meta,
    funcs,
    fnBase: { builtins: 0, pre1: 3, intl: 6, ent: 8, app1: 9 },
    dbase: { builtins: 16, pre1: 64, intl: 104, ent: 120, app1: 120 },
    zbase: { builtins: 4194304, pre1: 4194400, intl: 4194520, ent: 4194620, app1: 4194620 },
    globals: [...base.meta.globals, { name: "g_newcache_mpre1", type: "f64" }],
  };
  const image = new Uint8Array(220);
  image.set(base.image.subarray(0, 48)); // the builtins data range [16, 64) is the same bytes
  for (let i = 48; i < image.length; i++) image[i] = (i * 13) & 0xff; // everything after it moved
  return { meta, image, commonCount: 9 };
}

const inputs = (exports: ReturnType<typeof appAbiExports>, over: Partial<Parameters<typeof appAbiSpec>[0]> = {}) =>
  appAbiSpec({
    interfaceSha256: "1".repeat(64),
    series: { sha256: "2".repeat(64), upstreamCommit: "3".repeat(40) },
    porfHeader: "// porf.h\n",
    sproutAppAbiHeader: "// sprout-app-abi.h\n",
    sproutAppVersion: 2,
    layoutContract: 2,
    dynRegs: 6,
    prefix: "PORF_CC ",
    thunkParameters: "u64,jsval,jsval,jsval,jsval,jsval,jsval,jsval",
    exports,
    ...over,
  });

describe("F2: the export table", () => {
  test("holds the compiler units' link surface, the builtins data and every global an app can name, with C types", () => {
    const { meta, image, commonCount } = fixture();
    const exports = appAbiExports(meta, image, commonCount);
    expect(exports.units).toEqual(["builtins", "intl"]);
    expect(exports.functions.map((x) => x.sym)).toEqual([
      "p_builtins__get_Array",
      "p_builtins_Error",
      "p_builtins___Porffor_object_get_ic",
      "p_intl___Date_prototype_toLocaleString",
      "p_intl__anonymous_10",
    ]);
    expect(exports.functions[1]).toEqual({ sym: "p_builtins_Error", unit: "builtins", proto: "jsval p_builtins_Error(jsval, jsval, jsval, jsval);", flags: 1, length: 1 });
    // Module-suffixed globals (the prelude's own, the app's) are not nameable by an app; the rest are, sorted, with their C type.
    expect(exports.globals).toEqual([
      { name: "g_Response", type: "jsval" },
      { name: "g___forkHandler", type: "jsval" },
      { name: "g_getptr_Array", type: "u32" },
    ]);
    expect(exports.builtinsData).toEqual({ sha256: sha(image.subarray(0, 48)), size: 48 });
    expect(exports.builtinsZeroSize).toBe(96);
  });

  test("a unit whose function count disagrees with its base is refused", () => {
    const { meta, image, commonCount } = fixture();
    meta.funcs.splice(1, 1);
    expect(() => appAbiExports(meta, image, commonCount - 1)).toThrow(/unit builtins has 2 functions/);
  });
});

describe("F1: app ABI and build id", () => {
  test("a prelude-only change keeps the app ABI and moves the build id", () => {
    const g1 = fixture();
    const g2 = preludeOnlyChange();
    const e1 = appAbiExports(g1.meta, g1.image, g1.commonCount);
    const e2 = appAbiExports(g2.meta, g2.image, g2.commonCount);
    expect(canonicalJson(e2)).toBe(canonicalJson(e1));
    expect(appAbiOf(inputs(e2)).abi).toBe(appAbiOf(inputs(e1)).abi);
    // The build id hashes the whole common spec (which the template builds from the moved bases and units), the Bun version,
    // the compiler tree and the preludes.
    const common1 = JSON.stringify({ funcs: g1.meta.funcs.slice(0, 8), bases: g1.meta.dbase });
    const common2 = JSON.stringify({ funcs: g2.meta.funcs.slice(0, 9), bases: g2.meta.dbase });
    const built = { bunVersion: "1.5.0", porffor: "c".repeat(40), porfforSeriesSha256: "d".repeat(64), preludeSha256: "e".repeat(64), workerPreludeSha256: "f".repeat(64) };
    const id = buildIdOf(common1, built);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(buildIdOf(common2, built)).not.toBe(id);
    for (const key of Object.keys(built) as (keyof typeof built)[]) expect(buildIdOf(common1, { ...built, [key]: built[key] + "0" })).not.toBe(id);
  });

  test("every app ABI input moves the app ABI", () => {
    const g = fixture();
    const base = appAbiExports(g.meta, g.image, g.commonCount);
    const abi = appAbiOf(inputs(base)).abi;
    const moved = (spec: ReturnType<typeof inputs>) => expect(appAbiOf(spec).abi).not.toBe(abi);
    moved(inputs(base, { interfaceSha256: "4".repeat(64) }));
    moved(inputs(base, { series: { sha256: "5".repeat(64), upstreamCommit: "3".repeat(40) } }));
    moved(inputs(base, { series: { sha256: "2".repeat(64), upstreamCommit: "6".repeat(40) } }));
    moved(inputs(base, { porfHeader: "// porf.h changed\n" }));
    moved(inputs(base, { sproutAppAbiHeader: "// changed\n" }));
    moved(inputs(base, { dynRegs: 4 }));
    moved(inputs(base, { prefix: "" }));
    moved(inputs(base, { layoutContract: 3 }));
    // A builtin's prototype, flags or length.
    const proto = fixture();
    proto.meta.funcs[2] = f("p_builtins___Porffor_object_get_ic", "builtins", "jsval p_builtins___Porffor_object_get_ic(jsval, i32, jsval, i32, i32);");
    moved(inputs(appAbiExports(proto.meta, proto.image, proto.commonCount)));
    const flags = fixture();
    flags.meta.funcs[1] = { ...flags.meta.funcs[1]!, flags: 3 };
    moved(inputs(appAbiExports(flags.meta, flags.image, flags.commonCount)));
    // One byte of the builtins data image (string keys are shared by pointer into it).
    const data = fixture();
    data.image[10] = data.image[10]! ^ 1;
    moved(inputs(appAbiExports(data.meta, data.image, data.commonCount)));
    // The C type of a global an app can name.
    const typed = fixture();
    typed.meta.globals[0] = { name: "g_Response", type: "f64" };
    moved(inputs(appAbiExports(typed.meta, typed.image, typed.commonCount)));
    // A new global an app can name.
    const added = fixture();
    added.meta.globals.push({ name: "g_newGlobal", type: "jsval" });
    moved(inputs(appAbiExports(added.meta, added.image, added.commonCount)));
  });

  test("the spec file round-trips: readAppAbi accepts its own bytes and refuses a mismatch", () => {
    const g = fixture();
    const { text, abi } = appAbiOf(inputs(appAbiExports(g.meta, g.image, g.commonCount)));
    expect(abi).toBe(sha(text));
    expect(readAppAbi(text, { abi, interfaceSha256: "1".repeat(64) }, "gen").exports.units).toEqual(["builtins", "intl"]);
    expect(() => readAppAbi(text, { abi: "0".repeat(64), interfaceSha256: "1".repeat(64) }, "gen")).toThrow(/is not the manifest abi/);
    expect(() => readAppAbi(text, { abi, interfaceSha256: "9".repeat(64) }, "gen")).toThrow(/interfaceSha256 differs/);
    const pretty = JSON.stringify(JSON.parse(text), null, 2);
    expect(() => readAppAbi(pretty, { abi: sha(pretty), interfaceSha256: "1".repeat(64) }, "gen")).toThrow(/not canonical/);
    expect(APP_ABI_FILE).toBe("app-0/app-abi.json");
    expect(JSON.parse(text).layout).toEqual({ ...APP_LAYOUT });
  });
});

describe("F3: the pack-time import check", () => {
  const g = fixture();
  const exports = appAbiExports(g.meta, g.image, g.commonCount);
  const appUnits = new Set(["app1"]);
  const owns = (name: string) => name.endsWith("_mapp1");
  const unit = (body: string) => `#define PORF_SET_ONCE const\n#include "porf.h"\n${body}\n`;

  test("an app that binds only to the export table passes", () => {
    const text = unit(
      [
        "extern const u32 porf_fnbase_builtins;",
        "extern const u32 porf_fnbase_app1;",
        "extern const u32 porf_dbase_builtins;",
        "extern const u32 porf_dbase_app1;",
        "extern const u32 porf_zbase_app1;",
        "extern const u32 porf_fnrecs;",
        "extern jsval g_Response;",
        "extern u32 g_getptr_Array;",
        "extern jsval g_env_mapp1;",
        "PORF_CC u32 p_builtins__get_Array(void);",
        "PORF_CC jsval p_builtins_Error(jsval, jsval, jsval, jsval);",
        "PORF_CC jsval p_intl___Date_prototype_toLocaleString(jsval, jsval);",
        "PORF_CC jsval p_app1__handler(jsval);",
        "PORF_CC jsval p_app1_json__(u32, jsval);",
        "PORF_CC jsval p_app1__handler(jsval x) {",
        "\treturn p_builtins__get_Array();",
        "}",
      ].join("\n"),
    );
    expect(checkAppImports([text], exports, appUnits, owns)).toEqual([]);
  });

  test("anything outside the table is refused, by kind", () => {
    const text = unit(
      [
        "extern jsval g_missing;",
        "extern f64 g_Response;",
        "PORF_CC jsval p_builtins_Error(jsval, jsval);",
        "PORF_CC jsval p_builtins__notThere(jsval);",
        "PORF_CC jsval p_pre1__helper(jsval);",
        "extern const u32 porf_fnbase_pre1;",
        "extern const u32 porf_dbase_intl;",
        "\tx = MEM + porf_zbase_pre1 + 8u;",
      ].join("\n"),
    );
    const got = checkAppImports([text], exports, appUnits, owns).map((r) => `${r.kind} ${r.symbol}`);
    expect(got).toEqual([
      "global g_missing",
      "global g_Response",
      "function p_builtins_Error",
      "function p_builtins__notThere",
      "unit p_pre1__helper",
      "base porf_fnbase_pre1",
      "base porf_dbase_intl",
      "base porf_zbase_pre1",
    ]);
  });

  test("it fails closed: unknown top-level shapes, foreign definitions and block-scope externs are refused", () => {
    const passing = unit(
      [
        "PORF_CC u32 p_builtins__get_Array(void);",
        "static inline __attribute__((always_inline)) PORF_CC u32 guard_p_builtins__get_Array(void) {",
        "\treturn p_builtins__get_Array();",
        "}",
        "typedef struct { jsval v_body; u32 tenv; } porf_frame_p_app1_fetch;",
        '_Static_assert(sizeof(porf_frame_p_app1_fetch) <= 40u, "coroutine frame layout");',
        "jsval p_app1_fetch(porf_coro_call* porf_fr) {",
        "_porf_save:;",
        "}",
      ].join("\n"),
    );
    const counts = { externs: 0, prototypes: 0, definitions: 0 };
    expect(checkAppImports([passing], exports, appUnits, owns, counts)).toEqual([]);
    expect(counts).toEqual({ externs: 0, prototypes: 1, definitions: 2 });
    const text = unit(
      [
        "jsval g_Response = 0;",
        "PORF_CC u32 p_builtins__get_Array(void) {",
        "}",
        "typedef struct { jsval a; } porf_frame_p_builtins_x;",
        "extern struct sneaky *s;",
        "PORF_CC jsval p_app1__f(jsval x) {",
        "\textern jsval g_missing;",
        "\t#include <sys/wait.h>",
        "}",
      ].join("\n"),
    );
    const got = checkAppImports([text], exports, appUnits, owns).map((r) => `${r.kind} ${r.symbol}`);
    expect(got).toEqual([
      "line jsval g_Response = 0;",
      "function p_builtins__get_Array",
      "line p_builtins_x",
      "line extern struct sneaky *s;",
      "global g_missing",
      "line #include <sys/wait.h>",
    ]);
  });

  test("prototypes compare without the calling-convention macro or spacing", () => {
    expect(normalisePrototype("PORF_CC jsval  p_builtins_Error( jsval,jsval ) ;")).toBe("jsval p_builtins_Error(jsval, jsval);");
    expect(normalisePrototype("u32 p_builtins__get_Array(void);")).toBe("u32 p_builtins__get_Array(void);");
  });
});

describe("the producers", () => {
  const template = readFileSync(join(ROOT, "build/a21/prepare-dynamic-template.ts"), "utf8");
  const pack = readFileSync(join(ROOT, "vendor/toolchain/a21/compile/pack.ts"), "utf8");
  test("the template hashes the app ABI spec and records the build id, Bun and layout contract number in the manifest", () => {
    expect(template).toContain("appAbiOf(");
    expect(template).toContain("writeText(join(OUT, APP_ABI_FILE), appAbi.text);");
    expect(template).toContain("const buildId = buildIdOf(pyJson(common_spec, null, true), {");
    for (const field of ["      abi,\n", "      interfaceSha256,\n", "      buildId,\n", "      bunVersion,\n", "      layoutContract: SPROUT_APP_LAYOUT_CONTRACT,\n"]) expect(template).toContain(field);
    // The old whole-spec hash is the build id now, never the app ABI.
    expect(template).not.toContain("const abi = sha(pyJson(common_spec");
  });
  test("pack.ts reads the same spec, checks its own contract against it and runs the import check on every app", () => {
    expect(pack).toContain("readAppAbi(");
    expect(pack).toContain("checkAppImports(unitTexts, appAbi.exports");
    expect(pack).toContain("does not describe this packer");
    expect(pack).toContain("canonicalJson(appAbiExports(meta, image, commonCount)) !== canonicalJson(appAbi.exports)");
    expect(pack).toContain("isAppUnitFile(file)");
    expect(pack).toContain("throw new AppImportError(index, abi, refusals)");
  });
  test("an import refusal reaches the kit as a typed verdict, not a crash", () => {
    const error = new AppImportError(0, "a".repeat(64), [{ kind: "global", symbol: "g_x", reason: "not an exported global" }]);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("app 0 imports outside the app ABI aaaaaaaa (1): g_x: not an exported global");
    const compileApp = readFileSync(join(ROOT, "build/a21/compile-app.ts"), "utf8");
    expect(compileApp).toContain('status: "import_rejected", abi: error.abi, imports: error.refusals');
    const kit = readFileSync(join(ROOT, "kit/compile.ts"), "utf8");
    expect(kit).toContain('if (status === "import_rejected") {');
  });
});
