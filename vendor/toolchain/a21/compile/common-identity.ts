import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "./c-text";
import type { PythonJsonValue } from "./python-json";

/** What the compiler dumps for an app (`SB_DYNAMIC_META`): the layout it decided. */
export interface DynamicMeta {
  appUnit: string;
  fnBase: Record<string, number>;
  dbase: Record<string, number>;
  zbase: Record<string, number>;
  fnrecBase: Record<string, number>;
  fnNameOff: number[];
  imageEnd: number;
  staticEnd: number;
  /** Actual end of zero data before the template clamps staticEnd to ZERO_END (render P27 metadata). */
  zeroDataEnd?: number;
  /** App-unit static pointer slots, stored unit-relative (render P27 metadata). */
  relocs?: { at: number; unit: string; zero: boolean }[];
  pinnedGlobals?: string[];
  funcs: PythonJsonValue[];
  globals: { name: string; type: string }[];
}

/** Everything of an app's compile that must equal the frozen runtime's, as hashes and small tables. */
export interface CommonIdentity {
  commonFunctions: PythonJsonValue[];
  commonFunctionCount: number;
  commonGlobals: { name: string; type: string }[];
  commonBases: Record<string, { fnBase: number; dbase: number; zbase: number }>;
  zeroEnd: number;
  commonUnits: Record<string, string>;
  header: string;
  initializer: string;
  staticRanges: string[];
}

export const IDENTITY_KEYS = [
  "commonFunctions",
  "commonFunctionCount",
  "commonGlobals",
  "commonBases",
  "zeroEnd",
  "commonUnits",
  "header",
  "initializer",
  "staticRanges",
] as const;

export const FUNCTION_RECORDS_BASE = 1048576;
export const NAMES_BASE = 2097152;
export const IMAGE_ORIGIN = 16;

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function appUnitFile(cDir: string): string {
  const name = readdirSync(cDir)
    .filter((file) => file.startsWith("worker.js.") && file.endsWith(".c"))
    .sort()[0];
  if (name === undefined) throw new Error(`no worker.js unit in ${cDir}`);
  return join(cDir, name);
}

/** The end of the function-name table the common code owns (anonymous functions have offset zero and are no boundary). */
export function commonNameEnd(image: Uint8Array, meta: DynamicMeta, commonCount: number): number {
  const view = new DataView(image.buffer, image.byteOffset, image.byteLength);
  let end = NAMES_BASE;
  for (const offset of meta.fnNameOff.slice(0, commonCount)) {
    if (!offset) continue;
    end = Math.max(end, offset + ((4 + view.getUint32(offset - IMAGE_ORIGIN, true) + 7) & ~7));
  }
  return end;
}

export function isAppUnitFile(name: string): boolean {
  return name.startsWith("worker.js.") || name.startsWith("node_modules");
}

/** Whether a global belongs to the app: a binding of the app unit, a `node_modules` unit's, or the entry's namespace record for them. */
export function appOwnsGlobal(meta: DynamicMeta, commonCount: number, name: string): boolean {
  const units = [
    ...Object.entries(meta.fnBase)
      .filter(([unit, base]) => base >= commonCount && unit !== meta.appUnit)
      .map(([unit]) => unit),
    meta.appUnit,
  ];
  return units.some((unit) => name.includes(`_m${unit}`) || name.endsWith(`_${unit}`) || name.includes(`_${unit}_`));
}

/** The shared units (`.c` files other than the entry, the app's own and `app-module.c`) of the frozen runtime's template app. */
export function commonUnitNames(frozenCDir: string): string[] {
  return readdirSync(frozenCDir)
    .filter((name) => name.endsWith(".c") && name !== "porf_main.c" && name !== "app-module.c" && !isAppUnitFile(name))
    .sort();
}

/** The identity of an app compile (`root`/c, `root`/metadata.json[.bin]) against the common units listed in `frozenCDir`. */
export function commonIdentity(root: string, meta: DynamicMeta, frozenCDir: string): CommonIdentity {
  const cDir = join(root, "c");
  const image = readFileSync(join(root, "metadata.json.bin"));
  const count = meta.fnBase[meta.appUnit] ?? 0;
  const nameEnd = commonNameEnd(image, meta, count);
  const main = readFileSync(join(cDir, "porf_main.c"), "utf8");
  const app = readFileSync(appUnitFile(cDir), "utf8");
  const init = /^(?:PORF_ONCE )?(?:PORF_CC )?void (p_\w+__mod_\w+)\(void\) \{/m.exec(app)?.[1];
  if (init === undefined) throw new Error("the app unit has no module initializer");
  const start = main.indexOf("void p_main__main(void) {");
  const end = main.indexOf(`\t${init}();`, start);
  if (start < 0 || end < 0) throw new Error("the entry has no main function that calls the app initializer");
  const commonBases: CommonIdentity["commonBases"] = {};
  for (const [unit, base] of Object.entries(meta.fnBase)) {
    if (base < count) commonBases[unit] = { fnBase: base, dbase: meta.dbase[unit] ?? 0, zbase: meta.zbase[unit] ?? 0 };
  }
  const commonUnits: Record<string, string> = {};
  for (const name of commonUnitNames(frozenCDir)) commonUnits[name] = sha256Hex(readFileSync(join(cDir, name)));
  const dataEnd = meta.dbase[meta.appUnit] ?? 0;
  const ranges: [number, number][] = [
    [IMAGE_ORIGIN, dataEnd],
    [FUNCTION_RECORDS_BASE, FUNCTION_RECORDS_BASE + count * 8],
    [NAMES_BASE, nameEnd],
  ];
  return {
    commonFunctions: meta.funcs.slice(0, count),
    commonFunctionCount: count,
    commonGlobals: meta.globals.filter((global) => !appOwnsGlobal(meta, count, global.name)),
    commonBases,
    zeroEnd: meta.staticEnd,
    commonUnits,
    header: sha256Hex(readFileSync(join(cDir, "porf.h"))),
    initializer: sha256Hex(main.slice(start, end)),
    staticRanges: ranges.map(([low, high]) => sha256Hex(image.subarray(low - IMAGE_ORIGIN, high - IMAGE_ORIGIN))),
  };
}

function isRecord(value: PythonJsonValue): value is { readonly [key: string]: PythonJsonValue } {
  return value instanceof Object && !Array.isArray(value);
}

export function deepEqual(left: PythonJsonValue, right: PythonJsonValue): boolean {
  if (left === right) return true;
  if (left === null || right === null || left === undefined || right === undefined) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  return leftKeys.every((key) => key in right && deepEqual(left[key], right[key]));
}
