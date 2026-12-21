import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  allSimpleNames,
  at,
  declarations,
  definesJsvalFunction,
  findFunction,
  firstLine,
  mentionsAny,
  mentionsAnyByRegex,
  sha256Hex,
  splitLines,
} from "./c-text";
import {
  FUNCTION_RECORDS_BASE,
  IMAGE_ORIGIN,
  appOwnsGlobal,
  appUnitFile,
  commonNameEnd,
  isAppUnitFile,
  readJson,
  type DynamicMeta,
} from "./common-identity";
import { APP_ABI_FILE, APP_LAYOUT, AppImportError, appAbiExports, canonicalJson, checkAppImports, readAppAbi } from "./app-abi";
import { pythonJson, type PythonJsonValue } from "./python-json";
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
} from "./sprout-app-abi";

export interface PackOptions {
  frozen: string;
  /** A scan's output directory (`results.json` and its `app-N` trees). */
  scanDir: string;
  /** A directory that does not exist yet. */
  outDir: string;
  /** Also copy the generation's runtime next to the modules (`a`, `b`, `native-host`, `streams-expected.json`); the link needs only its manifest. */
  full: boolean;
  /** Keep the modules an earlier, interrupted run finished. */
  resume: boolean;
}

interface Row {
  id: number;
  status: string;
}

const HOOKS = ["porf_invoke", "porf_coro_dispatch", "porf_coro_frame_bytes"];
const ROOT_FUNCTIONS = ["porf_gc_mark_global_roots", "porf_gc_mark_global_raw_roots"];
const TABLES: [string, string][] = [
  ["porf_fnflags", "u8"],
  ["porf_fnneeds_coro", "u8"],
  ["porf_fnlen", "u16"],
  ["porf_fnname", "u32"],
];
const OCTAL = Array.from({ length: 256 }, (_, byte) => `\\${byte.toString(8).padStart(3, "0")}`);

interface InvokeTables {
  slot: string[];
  fn: string[];
  signature: string[];
}

/** Alpha 24 turned `porf_invoke` into three tables (slot, function, shape); null when the tree has the older one-case-per-function form. */
function invokeTables(main: string): InvokeTables | null {
  const found: Partial<InvokeTables> = {};
  for (const name of ["slot", "fn", "signature"] as const) {
    const match = new RegExp(
      `^(?:static )?(?:const )?[\\w*]+(?: const)? porf_invoke_${name === "signature" ? "shape" : name}\\[\\] = \\{ ([^\\n]*) \\};$`,
      "m",
    ).exec(main);
    if (!match) {
      if (Object.keys(found).length > 0)
        throw new Error(`porf_invoke_${name === "signature" ? "shape" : name} is missing`);
      return null;
    }
    found[name] = (match[1] ?? "").split(",").map((entry) => entry.trim());
  }
  return { slot: found.slot ?? [], fn: found.fn ?? [], signature: found.signature ?? [] };
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function unpacked(path: string): Buffer {
  return existsSync(path) ? readFileSync(path) : gunzipSync(readFileSync(`${path}.gz`));
}

/** The elements [commonCount, count) of a generated `... = { a, b, ... };` table line; never empty. */
function tailInitializer(line: string, commonCount: number, count: number, dummy: string): string {
  const items = line
    .slice(line.indexOf("{") + 1, line.lastIndexOf("}"))
    .split(",")
    .map((item) => item.trim());
  check(items.length === count, `a table has ${items.length} entries, not ${count}`);
  const tail = items.slice(commonCount);
  return `{ ${(tail.length > 0 ? tail : [dummy]).join(", ")} }`;
}

interface ConstantLines {
  arrays: Map<string, string>;
  words: Map<string, string>;
}

/** The first `const TYPE NAME[] = ...` (array) and `const u32 NAME = ...` lines of the generated entry, by name. */
function constantLines(main: string): ConstantLines {
  const arrays = new Map<string, string>();
  const words = new Map<string, string>();
  for (const match of main.matchAll(/^const (\w+) (\w+)(\[\])? = [^\n]+/gm)) {
    const name = match[2] ?? "";
    if (match[3]) {
      if (!arrays.has(name)) arrays.set(name, match[0]);
    } else if (match[1] === "u32" && !words.has(name)) words.set(name, match[0]);
  }
  return { arrays, words };
}

function octalSegment(blob: Uint8Array): string {
  return Array.from(blob, (byte) => at(OCTAL, byte)).join("");
}

function rtrimZeros(bytes: Uint8Array): Uint8Array {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return bytes.subarray(0, end);
}

interface CallingConvention {
  prefix: string;
  thunkParameters: string;
  pattern: string;
}

/** What the generation's compiler decided for js functions and thunks: how many argument registers a thunk takes, and the PORF_CC prefix. */
function callingConvention(frozen: string): CallingConvention {
  const render = readFileSync(join(frozen, "compiler/compiler/render.js"), "utf8");
  let registers = 4;
  if (render.includes("const DYN_REGS =")) {
    const found = /const DYN_REGS = (\d+);/.exec(render)?.[1];
    if (found === undefined) throw new Error("render.js has a DYN_REGS that is not a number");
    registers = Number(found);
  }
  return {
    prefix: render.includes("#define PORF_CC") ? "PORF_CC " : "",
    thunkParameters: ["u64", "jsval", ...Array.from({ length: registers }, () => "jsval")].join(","),
    pattern: "(?:PORF_CC )?",
  };
}

/**
 * Pack each admitted app into its module source (`app-N/c/app-module.c`: the app's functions, thunks, globals, roots and static ranges
 * behind `sprout_app_v1`) against the frozen runtime, without rebuilding the runtime. Returns `outDir`.
 */
export function packAdmitted(options: PackOptions): string {
  const { frozen, scanDir } = options;
  const convention = callingConvention(frozen);
  const frozenManifest = readJson<{ abi: string; interfaceSha256?: string }>(join(frozen, "manifest.json"));
  const abi = frozenManifest.abi;
  const frozenInterface = join(frozen, "app-0/interface.json");
  if (!existsSync(frozenInterface)) throw new Error(`${frozen} has no app-0/interface.json (069 interface dump)`);
  const frozenInterfaceSha = sha256Hex(readFileSync(frozenInterface));
  if (frozenManifest.interfaceSha256 !== frozenInterfaceSha) {
    throw new Error(`${frozen}: app-0/interface.json sha256 ${frozenInterfaceSha.slice(0, 12)} differs from manifest.json interfaceSha256 ${String(frozenManifest.interfaceSha256 ?? "missing").slice(0, 12)}`);
  }
  // Design 069: the app ABI is the sha256 of the generation's app-abi.json, whose export table every app's imports are checked against (F3).
  const appAbiPath = join(frozen, APP_ABI_FILE);
  if (!existsSync(appAbiPath)) throw new Error(`${frozen} has no ${APP_ABI_FILE} (069 app ABI spec)`);
  const appAbi = readAppAbi(readFileSync(appAbiPath, "utf8"), frozenManifest, frozen);
  const results = readJson<{ results: (Row & Record<string, PythonJsonValue>)[] }>(
    join(scanDir, "results.json"),
  ).results;
  const rows = results.filter((row) => row.status === "admitted");
  if (rows.length === 0) throw new Error("no admitted app to pack");
  mkdirSync(options.outDir);
  const outDir = realpathSync(options.outDir);
  rows.forEach((row, index) => symlinkSync(join(scanDir, `app-${row.id}`), join(outDir, `app-${index}`), "dir"));
  const metas = rows.map((_, index) => readJson<DynamicMeta>(join(outDir, `app-${index}`, "metadata.json")));
  const first = at(metas, 0);
  const commonCount = first.fnBase[first.appUnit] ?? 0;
  const commonDataEnd = first.dbase[first.appUnit] ?? 0;
  if (typeof first.zbase[first.appUnit] !== "number") throw new Error("the first app has no common zero-data base");
  const commonZeroEnd = first.zbase[first.appUnit]!;
  const firstImage = readFileSync(join(outDir, "app-0/metadata.json.bin"));
  const nameEnd = commonNameEnd(firstImage, first, commonCount);

  const abiHeader = sproutAppAbiHeader(convention.prefix, convention.thunkParameters);
  // The packer's own contract must be the one the app ABI names: the header it writes, the SproutAppV1 version and layout
  // contract, the calling convention it reads from the frozen compiler, and the layout constants it links against.
  const thunkParts = convention.thunkParameters.split(",");
  const abiMismatch = [
    sha256Hex(abiHeader) !== appAbi.sproutAppAbiHeaderSha256 && "sprout-app-abi.h",
    appAbi.sproutAppVersion !== SPROUT_APP_VERSION && "SPROUT_APP_VERSION",
    appAbi.layoutContract !== SPROUT_APP_LAYOUT_CONTRACT && "SPROUT_APP_LAYOUT_CONTRACT",
    appAbi.callingConvention.prefix !== convention.prefix && "calling convention prefix",
    appAbi.callingConvention.thunkParameters !== convention.thunkParameters && "thunk parameters",
    appAbi.callingConvention.dynRegs !== thunkParts.length - 2 && "DYN_REGS",
    JSON.stringify(Object.entries(appAbi.layout).sort()) !== JSON.stringify(Object.entries(APP_LAYOUT).sort()) && "layout",
    appAbi.layout.functionRecordsBase !== FUNCTION_RECORDS_BASE && "function records base",
    appAbi.layout.imageOrigin !== IMAGE_ORIGIN && "image origin",
  ].filter(Boolean);
  if (abiMismatch.length > 0) throw new Error(`${frozen}: ${APP_ABI_FILE} does not describe this packer: ${abiMismatch.join(", ")}`);
  const abiHeaderPath = join(outDir, "sprout-app-abi.h");
  writeFileSync(abiHeaderPath, abiHeader);
  const main0 = readFileSync(join(outDir, "app-0/c/porf_main.c"), "utf8");
  check(
    first.globals.some((global) => appOwnsGlobal(first, commonCount, global.name)),
    "the first app has no globals of its own",
  );
  const base = invokeTables(main0);
  const thunkParameters = convention.thunkParameters;
  const initializerPattern = new RegExp(
    `^(?:PORF_ONCE )?${convention.pattern}void (p_\\w+__mod_\\w+)\\(void\\) \\{`,
    "m",
  );
  const sourceAnchor = "static const u8 porf_data[]";

  const packOne = (index: number): void => {
    const meta = at(metas, index);
    const src = join(outDir, `app-${index}`);
    if (options.resume && existsSync(join(src, "c/app-module.c"))) {
      copyFileSync(abiHeaderPath, join(src, "c/sprout-app-abi.h"));
      return;
    }
    const main = unpacked(join(src, "c/porf_main.c")).toString("utf8");
    const names = new Set(
      meta.globals.filter((global) => appOwnsGlobal(meta, commonCount, global.name)).map((global) => global.name),
    );
    const appUnits = Object.entries(meta.fnBase)
      .filter(([, unitBase]) => unitBase >= commonCount)
      .map(([unit]) => unit)
      .sort();
    const functionCount = meta.funcs.length;
    const appCount = functionCount - commonCount;
    const image = unpacked(join(src, "metadata.json.bin"));
    // The app compiled against the export table the app ABI names: its own metadata gives the same table.
    if (canonicalJson(appAbiExports(meta, image, commonCount)) !== canonicalJson(appAbi.exports))
      throw new Error(`app ${index}: its compile's export table is not the one in ${APP_ABI_FILE} (app ABI ${abi.slice(0, 8)})`);
    const relocs = meta.relocs;
    if (typeof meta.zeroDataEnd !== "number" || !Array.isArray(relocs))
      throw new Error(`app ${index}: metadata lacks zeroDataEnd/relocs: the generation's compiler tree lacks the render relative-addressing patch (draft 0027)`);
    // F3: every symbol the app's own units declare and do not define must be in the app ABI's export table, with the same C type or
    // prototype; otherwise the module could bind to something a later generation of the same app ABI is free to change.
    // The set is every file the module link compiles (isAppUnitFile, build-dynamic-apps.ts) and every file of an app unit.
    const cDir = join(src, "c");
    const unitFiles = new Set(
      readdirSync(cDir)
        .map((file) => file.replace(/\.gz$/, ""))
        .filter((file) => file.endsWith(".c") && (isAppUnitFile(file) || appUnits.some((unit) => file.endsWith(`.${unit}.c`)))),
    );
    const unitTexts = [...unitFiles].sort().map((file) => unpacked(join(cDir, file)).toString("utf8"));
    check(unitTexts.length > 0, `app ${index}: no C file for its units ${appUnits.join(", ")}`);
    const counts = { externs: 0, prototypes: 0, definitions: 0 };
    const refusals = checkAppImports(unitTexts, appAbi.exports, new Set(appUnits), (name) => appOwnsGlobal(meta, commonCount, name), counts);
    check(counts.definitions > 0, `app ${index}: the import check recognised no definition in ${[...unitFiles].join(", ")}`);
    if (refusals.length > 0) throw new AppImportError(index, abi, refusals);
    const zeroSize = meta.zeroDataEnd - commonZeroEnd;
    if (!(zeroSize >= 0)) throw new Error(`app ${index}: zero data end ${meta.zeroDataEnd} precedes common zero end ${commonZeroEnd}`);
    const parts: string[] = ['#include "sprout-app-abi.h"\nextern jsval porf_promise_settled(jsval,i32);\n'];
    const dataAt = main.indexOf(sourceAnchor);
    check(dataAt >= 0, "the entry has no porf_data");
    parts.push(main.slice(0, dataAt).split('#include "porf.h"\n').join(""));
    const decls = declarations(main);
    const declared = new Set<string>();
    for (const line of decls) {
      const name = /^\w+ (\w+)/.exec(line)?.[1] ?? "";
      declared.add(name);
      parts.push(`${names.has(name) ? line : `extern ${(line.split(" = ")[0] ?? "").replace(/;+$/, "")};`}\n`);
    }
    for (const name of names) check(declared.has(name), `no declaration for ${name}`);
    const constants = constantLines(main);
    for (const [name] of TABLES) {
      if (name === "porf_fnname") continue;
      const line = constants.arrays.get(name);
      check(line !== undefined, `no table ${name}`);
      const type = /^const (\w+) /.exec(line ?? "")?.[1];
      parts.push(
        `static const ${type} app_tail_${name.slice(5)}[] = ${tailInitializer(line ?? "", commonCount, functionCount, "0")};\n`,
      );
    }
    // App tail names are (offset from the runtime nameBase) + 1, 0 for empty; names shared with a common function get a private copy.
    const { blob: namesBlob, names: relativeNames } = relativeAppNames(image, nameEnd, meta.imageEnd, meta.fnNameOff, commonCount);
    check(relativeNames.length === appCount, `${relativeNames.length} app names for ${appCount} app functions`);
    parts.push(`static const u32 app_tail_fnname[] = { ${relativeNames.join(", ") || "0"} };\n`);
    // The app module owns mutable per-unit base symbols for its own units (install() sets them from SproutBases).
    parts.push("static u32 app_fn_base;\n" + appBaseDefinitions(appUnits));
    const simpleNames = allSimpleNames(names);
    const owned = (line: string): boolean => (simpleNames ? mentionsAny(line, names) : mentionsAnyByRegex(line, names));
    for (const name of ROOT_FUNCTIONS) {
      const lines = splitLines(findFunction(main, name).text);
      parts.push(`${lines[0]}\n${lines.slice(1, -1).filter(owned).join("\n")}\n}\n`);
    }
    for (let j = commonCount; j < functionCount; j++) {
      const name = `porf_thk_${j}`;
      if (definesJsvalFunction(main, name)) parts.push(`${findFunction(main, name).text}\n`);
    }
    const table = firstLine(main, new RegExp(`^${convention.pattern}jsval \\(\\*const porf_thk\\[[^\\n]+`, "m"));
    const thunks = tailInitializer(table, commonCount, functionCount, "porf_thk_bad");
    for (const entry of thunks.slice(2, -2).split(", ")) {
      check(
        entry === "porf_thk_slow" || entry === "porf_thk_bad" || Number(entry.slice("porf_thk_".length)) >= commonCount,
        `thunk ${entry} belongs to the common code`,
      );
    }
    parts.push(
      `extern ${convention.prefix}jsval porf_thk_slow(${thunkParameters});\nextern ${convention.prefix}jsval porf_thk_bad(${thunkParameters});\n`,
    );
    parts.push(`static SproutThunk const app_tail_thunks[] = ${thunks};\n`);
    for (const name of HOOKS) {
      const body = findFunction(main, name).text;
      const tables = name === "porf_invoke" ? invokeTables(main) : null;
      if (tables !== null) {
        const { slot, fn, signature } = tables;
        check(slot.length === functionCount, `${slot.length} invoke slots for ${functionCount} functions`);
        const commonSlots = Math.max(0, ...slot.slice(0, commonCount).map(Number));
        check(
          slot.slice(commonCount).every((entry) => Number(entry) === 0 || Number(entry) > commonSlots),
          "an app function uses a common invoke slot",
        );
        const sameCommonPart = (left: string[], right: string[]): boolean =>
          left.slice(0, commonSlots + 1).join() === right.slice(0, commonSlots + 1).join();
        check(
          base === null ||
            (slot.slice(0, commonCount).join() === base.slot.slice(0, commonCount).join() &&
              sameCommonPart(fn, base.fn) &&
              sameCommonPart(signature, base.signature)),
          "the invoke tables of the common part differ from the runtime's",
        );
        const fnTail = ["0"];
        const signatureTail = ["0"];
        const slotTail: string[] = [];
        const remap = new Map<number, number>();
        for (const entry of slot.slice(commonCount)) {
          const number = Number(entry);
          if (number !== 0 && !remap.has(number)) {
            remap.set(number, fnTail.length);
            fnTail.push(at(fn, number));
            signatureTail.push(at(signature, number));
          }
          slotTail.push(String(remap.get(number) ?? 0));
        }
        parts.push(
          `static const u16 app_invoke_slot[] = { ${slotTail.join(", ") || "0"} };\nstatic void* const app_invoke_fn[] = { ${fnTail.join(", ")} };\nstatic const u16 app_invoke_shape[] = { ${signatureTail.join(", ")} };\n`,
        );
      }
      parts.push(`${renumberAppHook(name, body, commonCount, tables !== null)}\n`);
    }
    // App copy starts at the runtime dataBase; the app's names go at nameBase; function records are written in install().
    const dataBlob = rtrimZeros(image.subarray(commonDataEnd - IMAGE_ORIGIN, FUNCTION_RECORDS_BASE - IMAGE_ORIGIN));
    const segments: string[] = [
      `static const unsigned char segment0[] = "${octalSegment(dataBlob)}";\n`,
      `static const unsigned char segment1[] = "${octalSegment(namesBlob)}";\n`,
    ];
    const initializer = initializerPattern.exec(readFileSync(appUnitFile(join(src, "c")), "utf8"))?.[1];
    check(initializer !== undefined, "the app unit has no module initializer");
    const appUnitSet = new Set(appUnits);
    const tailText =
      appRelocationExterns(relocs, appUnitSet) +
      `static void install(const SproutBases* b){app_fn_base=b->fnBase;${appInstallBaselines(meta, appUnits, commonCount, commonDataEnd, commonZeroEnd)}` +
      `memcpy(MEM+b->dataBase,segment0,${dataBlob.length}u);memcpy(MEM+b->nameBase,segment1,${namesBlob.length}u);` +
      `for(u32 k=0;k<${appCount}u;k++){*(u32*)(MEM+b->recordsBase+k*8u)=b->fnBase+k;*(u32*)(MEM+b->recordsBase+k*8u+4u)=0u;}` +
      `${appRelocationLines(relocs, meta, appUnitSet, commonDataEnd, commonZeroEnd)}${initializer}();}\n` +
      `__attribute__((visibility("default"))) const SproutAppV1* sprout_app_v1(void) {static const SproutAppV1 app={${SPROUT_APP_VERSION},sizeof(app),${SPROUT_APP_LAYOUT_CONTRACT},"${abi}",${appCount},${zeroSize},${dataBlob.length},${namesBlob.length},app_tail_fnflags,app_tail_fnneeds_coro,app_tail_fnlen,app_tail_fnname,app_tail_thunks,porf_invoke,porf_coro_dispatch,porf_coro_frame_bytes,porf_gc_mark_global_roots,porf_gc_mark_global_raw_roots,install};return &app;}\n`;
    const renamedNames = new Set([
      ...HOOKS,
      ...ROOT_FUNCTIONS,
      ...TABLES.map(([name]) => name),
      ...Array.from({ length: functionCount - commonCount }, (_, offset) => `porf_thk_${commonCount + offset}`),
    ]);
    const prefixed = (text: string): string =>
      text.replace(/\w+/g, (word) => (renamedNames.has(word) ? `app_${word}` : word));
    const modulePath = join(src, "c/app-module.c");
    writeFileSync(`${modulePath}.tmp`, prefixed(parts.join("")) + segments.join("") + prefixed(tailText));
    renameSync(`${modulePath}.tmp`, modulePath);
    copyFileSync(abiHeaderPath, join(src, "c/sprout-app-abi.h"));
  };
  for (let index = 0; index < metas.length; index++) packOne(index);

  const manifest = readJson<Record<string, PythonJsonValue>>(join(frozen, "manifest.json"));
  if (options.full) {
    for (const name of ["a", "b"]) cpSync(join(frozen, name), join(outDir, name), { recursive: true });
    copyFileSync(join(frozen, "streams-expected.json"), join(outDir, "streams-expected.json"));
    copyFileSync(join(scanDir, "workloads.json"), join(outDir, "workloads.json"));
    cpSync(join(frozen, "native-host"), join(outDir, "native-host"), {
      recursive: true,
      filter: (source) => !/(^|\/)(app-[^/]*\.so|app-build-manifest\.json)$/.test(source),
    });
    rmSync(join(outDir, "native-host/host.o"), { force: true });
  } else {
    mkdirSync(join(outDir, "native-host"));
    copyFileSync(join(frozen, "native-host/manifest.json"), join(outDir, "native-host/manifest.json"));
  }
  const full = {
    ...manifest,
    appFunctionCounts: metas.map((meta) => meta.funcs.length - commonCount),
    programs: rows,
    frozenBuild: frozen,
    scope:
      "25 admitted workload programs in five families; frozen runtime unchanged; new frontend failure containment. No OS sandbox.",
  };
  writeFileSync(join(outDir, "manifest.json"), pythonJson(full, 2));
  return outDir;
}
