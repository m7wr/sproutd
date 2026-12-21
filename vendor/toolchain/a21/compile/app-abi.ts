// Design 069: the app ABI, separate from the build id.
//
// An app module is compiled against one generation and may be loaded on another one with the same app ABI. So the
// app ABI is the hash of exactly what app machine code binds to, and nothing from the prelude's implementation:
//   - the interface the shared prelude leaks into app codegen (app-0/interface.json, by its sha256);
//   - the Porffor series and upstream commit (a compiler change can move any of the rest);
//   - porf.h and sprout-app-abi.h, by sha256, and the layout constants and calling convention of SproutAppV1;
//   - the export table: the link surface of the compiler-owned units (builtins, and tz, intl, temporal when the
//     compiler included them): each function's symbol, unit, C prototype, flags and length in link order (app code
//     calls them by symbol and reaches their function records by index from the unit's base); the bytes and the
//     zero-data size of the builtins unit (app code addresses builtins data by offset, string keys are shared by
//     pointer); and every global an app can name (no module suffix) with its C type.
// Everything else the template builds (the prelude and runtime units, their data and initializer, the common
// bases and function counts, the Bun version) is the build id: provenance only, never compared against a module.
//
// The pack-time import check (checkAppImports) refuses an app whose units reference a symbol outside this export
// table, so "a missing symbol fails closed" holds for every module, not for a corpus sample.
//
// Shared by build/a21/prepare-dynamic-template.ts (the producer) and pack.ts (the consumer): any change here moves
// the app ABI of the next generation and must be mirrored in the packages toolchain copy.
import { createHash } from "node:crypto";

export const APP_ABI_FORMAT = 1;
/** The file in a generation that holds the app ABI spec; the manifest's `abi` is the sha256 of its bytes. */
export const APP_ABI_FILE = "app-0/app-abi.json";
/** Layout constants of SproutAppV1 v2 and the image regions (toolchain P2, alpha 28 trap record). */
export const APP_LAYOUT = {
  imageOrigin: 16,
  functionRecordsBase: 1048576,
  functionCap: 65536,
  trapRecord: 1048576 + 65536 * 8,
  namesBase: 2097152,
  namesEnd: 4194304,
  zeroBase: 4194304,
  zeroEnd: 8388608,
} as const;
/** Compiler-owned units (`porf_<unit>.c`) whose functions app code may call directly. `main` and `runtime` are not linkable. */
export const COMPILER_UNITS = ["builtins", "tz", "intl", "temporal"] as const;
/** The only common unit whose data app code may address by offset (it sits first, at the image origin, so it never moves). */
export const DATA_EXPORT_UNIT = "builtins";

export interface AppAbiFunction {
  sym: string;
  unit: string;
  proto: string;
  flags: number;
  length: number;
}
export interface AppAbiGlobal {
  name: string;
  type: string;
}
export interface AppAbiExports {
  /** Exported compiler units present in this generation, in link order. */
  units: string[];
  /** Every function of an exported unit, in link order (its index from the unit's base is what function-record references use). */
  functions: AppAbiFunction[];
  /** Every global an app can name: no module suffix of any unit. */
  globals: AppAbiGlobal[];
  /** The builtins data image range [dbase.builtins, next data base) by sha256 and size, and its zero-data size. */
  builtinsData: { sha256: string; size: number };
  builtinsZeroSize: number;
}
export interface AppAbiSpec {
  format: number;
  interfaceSha256: string;
  series: { sha256: string; upstreamCommit: string };
  porfHeaderSha256: string;
  sproutAppAbiHeaderSha256: string;
  sproutAppVersion: number;
  layoutContract: number;
  layout: typeof APP_LAYOUT;
  callingConvention: { dynRegs: number; prefix: string; thunkParameters: string };
  exports: AppAbiExports;
}

/** The subset of SB_DYNAMIC_META (the template's render edit) the app ABI reads. */
export interface AppAbiMeta {
  appUnit: string;
  fnBase: Record<string, number>;
  dbase: Record<string, number>;
  zbase: Record<string, number>;
  funcs: unknown[];
  globals: { name: string; type: string }[];
}

const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Canonical JSON: keys sorted at every level, no whitespace, ASCII only, one trailing newline. The app ABI hashes these bytes. */
export function canonicalJson(value: unknown): string {
  const write = (v: unknown): string => {
    if (v === null) return "null";
    if (typeof v === "string") return JSON.stringify(v).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new Error("app ABI: non-finite number");
      return String(v);
    }
    if (typeof v === "boolean") return v ? "true" : "false";
    if (Array.isArray(v)) return "[" + v.map(write).join(",") + "]";
    if (isRecord(v)) {
      return (
        "{" +
        Object.keys(v)
          .filter((k) => v[k] !== undefined)
          .sort()
          .map((k) => JSON.stringify(k) + ":" + write(v[k]))
          .join(",") +
        "}"
      );
    }
    throw new Error(`app ABI: cannot encode ${typeof v}`);
  };
  return write(value) + "\n";
}

/** Whether a global name carries a unit's module suffix (the same rule appOwnsGlobal and the template use for app units). */
export function globalUnit(units: readonly string[], name: string): string | undefined {
  return units.find((unit) => name.includes(`_m${unit}`) || name.endsWith(`_${unit}`) || name.includes(`_${unit}_`));
}

/** A prototype as the export table spells it: `<ret> <sym>(<params>);`, without the calling-convention macro or extra spaces. */
export function normalisePrototype(proto: string): string {
  return proto
    .replace(/^\s*(?:extern\s+)?(?:PORF_CC\s+)?/, "")
    .replace(/\s+/g, " ")
    .replace(/\s*\(\s*/, "(")
    .replace(/\s*\)\s*;?\s*$/, ");")
    .replace(/\s*,\s*/g, ", ");
}

function asFunction(entry: unknown, index: number): AppAbiFunction {
  if (!isRecord(entry)) throw new Error(`app ABI: function ${index} of the metadata is not an object`);
  const { sym, unit, proto, flags, length } = entry;
  if (typeof sym !== "string" || typeof unit !== "string" || typeof proto !== "string" || typeof flags !== "number" || typeof length !== "number")
    throw new Error(`app ABI: function ${index} of the metadata lacks sym/unit/proto/flags/length`);
  return { sym, unit, proto: normalisePrototype(proto), flags, length };
}

/** The next base after `unit`'s in a base map, or `end` when it is the last one: the end of the unit's range. */
function unitEnd(bases: Record<string, number>, unit: string, end: number): number {
  const start = bases[unit];
  if (typeof start !== "number") throw new Error(`app ABI: no base for unit ${unit}`);
  let next = end;
  for (const value of Object.values(bases)) if (value > start && value < next) next = value;
  return next;
}

/**
 * The export table of a generation, from the first template variant's metadata and data image (metadata.json.bin, whose
 * byte 0 is image address 16). `commonCount` is the app unit's function base.
 */
export function appAbiExports(meta: AppAbiMeta, image: Uint8Array, commonCount: number): AppAbiExports {
  const units = Object.keys(meta.fnBase);
  const funcs = meta.funcs.slice(0, commonCount).map(asFunction);
  const exported = COMPILER_UNITS.filter((unit) => typeof meta.fnBase[unit] === "number" && meta.fnBase[unit]! < commonCount);
  if (!exported.includes(DATA_EXPORT_UNIT)) throw new Error("app ABI: the generation has no builtins unit");
  const ordered = [...exported].sort((a, b) => meta.fnBase[a]! - meta.fnBase[b]!);
  const functions = funcs.filter((f) => (exported as string[]).includes(f.unit));
  for (const unit of ordered) {
    const start = meta.fnBase[unit]!;
    const count = functions.filter((f) => f.unit === unit).length;
    const end = unitEnd(meta.fnBase, unit, commonCount);
    if (end - start !== count) throw new Error(`app ABI: unit ${unit} has ${count} functions in the metadata, ${end - start} by its base`);
  }
  const dataStart = meta.dbase[DATA_EXPORT_UNIT]!;
  const dataEnd = unitEnd(meta.dbase, DATA_EXPORT_UNIT, APP_LAYOUT.functionRecordsBase);
  if (!(APP_LAYOUT.imageOrigin <= dataStart && dataStart <= dataEnd && dataEnd - APP_LAYOUT.imageOrigin <= image.length))
    throw new Error(`app ABI: builtins data range ${dataStart}..${dataEnd} is outside the image`);
  const zeroStart = meta.zbase[DATA_EXPORT_UNIT]!;
  const zeroEnd = unitEnd(meta.zbase, DATA_EXPORT_UNIT, APP_LAYOUT.zeroEnd);
  const globals = meta.globals
    .filter((g) => globalUnit(units, g.name) === undefined)
    .map((g) => ({ name: g.name, type: g.type }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (let i = 1; i < globals.length; i++) if (globals[i]!.name === globals[i - 1]!.name) throw new Error(`app ABI: global ${globals[i]!.name} twice`);
  return {
    units: ordered,
    functions,
    globals,
    builtinsData: { sha256: sha256(image.subarray(dataStart - APP_LAYOUT.imageOrigin, dataEnd - APP_LAYOUT.imageOrigin)), size: dataEnd - dataStart },
    builtinsZeroSize: zeroEnd - zeroStart,
  };
}

export interface AppAbiInputs {
  interfaceSha256: string;
  series: { sha256: string; upstreamCommit: string };
  porfHeader: string;
  sproutAppAbiHeader: string;
  sproutAppVersion: number;
  layoutContract: number;
  dynRegs: number;
  prefix: string;
  thunkParameters: string;
  exports: AppAbiExports;
}

const HEX64 = /^[0-9a-f]{64}$/;

export function appAbiSpec(inputs: AppAbiInputs): AppAbiSpec {
  if (!HEX64.test(inputs.interfaceSha256)) throw new Error("app ABI: interfaceSha256 is not a SHA-256");
  if (!HEX64.test(inputs.series.sha256) || !/^[0-9a-f]{40}$/.test(inputs.series.upstreamCommit)) throw new Error("app ABI: series sha256 or upstream commit malformed");
  return {
    format: APP_ABI_FORMAT,
    interfaceSha256: inputs.interfaceSha256,
    series: { sha256: inputs.series.sha256, upstreamCommit: inputs.series.upstreamCommit },
    porfHeaderSha256: sha256(inputs.porfHeader),
    sproutAppAbiHeaderSha256: sha256(inputs.sproutAppAbiHeader),
    sproutAppVersion: inputs.sproutAppVersion,
    layoutContract: inputs.layoutContract,
    layout: APP_LAYOUT,
    callingConvention: { dynRegs: inputs.dynRegs, prefix: inputs.prefix, thunkParameters: inputs.thunkParameters },
    exports: inputs.exports,
  };
}

/** The app ABI: sha256 of the canonical bytes of the spec, which the generation also stores as APP_ABI_FILE. */
export function appAbiOf(spec: AppAbiSpec): { text: string; abi: string } {
  const text = canonicalJson(spec);
  return { text, abi: sha256(text) };
}

/** Read and check a generation's APP_ABI_FILE text against its manifest's `abi` and `interfaceSha256`; returns the spec. */
export function readAppAbi(text: string, manifest: { abi?: unknown; interfaceSha256?: unknown }, where: string): AppAbiSpec {
  if (sha256(text) !== manifest.abi) throw new Error(`${where}: ${APP_ABI_FILE} sha256 ${sha256(text).slice(0, 12)} is not the manifest abi ${String(manifest.abi ?? "missing").slice(0, 12)}`);
  const spec = JSON.parse(text) as AppAbiSpec;
  if (canonicalJson(spec) !== text) throw new Error(`${where}: ${APP_ABI_FILE} is not canonical`);
  if (spec.format !== APP_ABI_FORMAT) throw new Error(`${where}: ${APP_ABI_FILE} format ${String(spec.format)}, this toolchain reads ${APP_ABI_FORMAT}`);
  if (spec.interfaceSha256 !== manifest.interfaceSha256) throw new Error(`${where}: ${APP_ABI_FILE} interfaceSha256 differs from the manifest's`);
  return spec;
}

/** What built the generation besides its common bytes: the compiler tree, the preludes and the Bun that ran the compiler. */
export interface BuildInputs {
  bunVersion: string;
  porffor: string;
  porfforSeriesSha256: string;
  preludeSha256: string;
  workerPreludeSha256: string;
}

/** Provenance of a generation build: everything the template compared across variants plus what built it. */
export function buildIdOf(commonSpecJson: string, inputs: BuildInputs): string {
  return sha256(
    canonicalJson({
      common: sha256(commonSpecJson),
      bun: inputs.bunVersion,
      compiler: { porffor: inputs.porffor, series: inputs.porfforSeriesSha256 },
      prelude: inputs.preludeSha256,
      workerPrelude: inputs.workerPreludeSha256,
    }),
  );
}

export interface ImportRefusal {
  kind: "function" | "global" | "base" | "unit" | "line";
  symbol: string;
  reason: string;
}
/** What checkAppImports recognised, so a caller can tell a checked unit from an empty one. */
export interface ImportCounts {
  externs: number;
  prototypes: number;
  definitions: number;
}

// The render's C type names (render.js CT: void, f64, i32, u32, i64, u64, jsval; a pointer is u32).
const C_TYPE = "(?:jsval|void|f64|i32|u32|i64|u64)";
const EXTERN = /^extern\s+(?:const\s+)?(\w+)\s+(\w+)\s*;$/;
// A declaration starts with a C return type; a statement such as `return p_x__f();` does not.
// Every function symbol is p_<unit>_<name> (the name may start with more underscores: p_builtins_Error, p_builtins___Array_from).
const PROTOTYPE = new RegExp(`^(?:PORF_CC\\s+)?${C_TYPE}\\s+(p_([0-9a-z]+)_\\w*)\\s*\\([^)]*\\)\\s*;$`);
const BASE = /^porf_(fnbase|dbase|zbase)_(\w+)$/;
// A function definition at the top of a unit: `static` ones are local to the unit; any other must define an app symbol.
const DEFINITION = new RegExp(`^(static\\s+inline\\s+__attribute__\\(\\(always_inline\\)\\)\\s+)?(?:PORF_ONCE\\s+)?(?:PORF_CC\\s+)?${C_TYPE}\\s+(\\w+)\\s*\\([^;]*\\)\\s*\\{$`);
// The other lines the render writes at the top of an app unit (a closed list; anything else is refused).
const FRAME = /^typedef struct \{[^{}]*\} porf_frame_(p_\w+);$/;
const FRAME_ASSERT = /^_Static_assert\(sizeof\(porf_frame_(p_\w+)\) <= \d+u, "coroutine frame layout"\);$/;
const PLAIN = new Set(["}", "};", '#include "porf.h"', "#define PORF_SET_ONCE const"]);
const LABEL = /^\w+:;$/;

/**
 * F3, the pack-time import check: every symbol an app unit declares and does not define (an `extern` global or unit base,
 * a function prototype of another unit) must be in the export table, with the same C type or prototype. App units are
 * `appUnits` (the app's own, `node_modules` ones). It fails closed: a top-level line of a shape the render does not write,
 * or a non-static definition of a symbol that is not the app's, is refused too. Returns the refusals (empty means the app
 * binds only to the app ABI) and fills `counts` when given.
 * Run it over the app units' own C files, never over app-module.c (which re-declares every common global).
 */
export function checkAppImports(
  unitTexts: readonly string[],
  exports: AppAbiExports,
  appUnits: ReadonlySet<string>,
  appOwnsGlobal: (name: string) => boolean,
  counts?: ImportCounts,
): ImportRefusal[] {
  const functions = new Map(exports.functions.map((f) => [f.sym, f]));
  const globals = new Map(exports.globals.map((g) => [g.name, g.type]));
  const exportedUnits = new Set(exports.units);
  const isAppSymbol = (sym: string) => [...appUnits].some((u) => sym.startsWith(`p_${u}_`));
  const refusals: ImportRefusal[] = [];
  const seen = new Set<string>();
  const refuse = (r: ImportRefusal) => {
    const key = `${r.kind}:${r.symbol}`;
    if (!seen.has(key)) {
      seen.add(key);
      refusals.push(r);
    }
  };
  const tally = counts ?? { externs: 0, prototypes: 0, definitions: 0 };
  for (const text of unitTexts) {
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (line === "") continue;
      const topLevel = !/^\s/.test(raw);
      // The render writes two directives; any other (an #include from inline C, which patch 0017 refuses in tenant code
      // already) could declare symbols this check never sees.
      if (line.startsWith("#")) {
        if (!(topLevel && PLAIN.has(line))) refuse({ kind: "line", symbol: line.slice(0, 80), reason: "a preprocessor directive the render does not write" });
        continue;
      }
      // A declaration is checked wherever it sits (a block-scope extern binds a symbol just the same).
      if (/^extern\b/.test(line)) {
        const ext = EXTERN.exec(line);
        if (!ext) {
          refuse({ kind: "line", symbol: line.slice(0, 80), reason: "an extern declaration of a shape the render does not write" });
          continue;
        }
        tally.externs++;
        const [, type, name] = ext as unknown as [string, string, string];
        const base = BASE.exec(name);
        if (base) {
          const [, kind, unit] = base as unknown as [string, string, string];
          if (appUnits.has(unit)) continue;
          if (kind === "fnbase" ? exportedUnits.has(unit) : unit === DATA_EXPORT_UNIT) continue;
          refuse({ kind: "base", symbol: name, reason: kind === "fnbase" ? `unit ${unit} is not exported` : `data of unit ${unit} is not exported (only ${DATA_EXPORT_UNIT})` });
          continue;
        }
        if (name === "porf_fnrecs") continue; // declared by porf.h, hashed in the app ABI
        if (appOwnsGlobal(name)) continue;
        const want = globals.get(name);
        if (want === undefined) refuse({ kind: "global", symbol: name, reason: "not an exported global" });
        else if (want !== type) refuse({ kind: "global", symbol: name, reason: `C type ${type}, exported as ${want}` });
        continue;
      }
      const proto = PROTOTYPE.exec(line);
      if (proto) {
        tally.prototypes++;
        const [, sym, parsed] = proto as unknown as [string, string, string];
        // A symbol is p_<unit>_<name>; a function name may itself start with letters and underscores (p_t3ophs_json__), so the
        // unit is the known one the symbol starts with, never the shortest parse.
        if (isAppSymbol(sym)) continue;
        const unit = exports.units.find((u) => sym.startsWith(`p_${u}_`));
        if (unit === undefined) {
          refuse({ kind: "unit", symbol: sym, reason: `unit ${parsed} is not exported` });
          continue;
        }
        const want = functions.get(sym);
        const got = normalisePrototype(line);
        if (want === undefined) refuse({ kind: "function", symbol: sym, reason: "not an exported function" });
        else if (want.proto !== got) refuse({ kind: "function", symbol: sym, reason: `prototype ${got}, exported as ${want.proto}` });
        continue;
      }
      if (!topLevel) continue;
      const def = DEFINITION.exec(line);
      if (def) {
        tally.definitions++;
        const [, isStatic, sym] = def as unknown as [string, string | undefined, string];
        if (!isStatic && !isAppSymbol(sym)) refuse({ kind: "function", symbol: sym, reason: "defined by the app but not an app symbol" });
        continue;
      }
      const frame = FRAME.exec(line) ?? FRAME_ASSERT.exec(line);
      if (frame) {
        if (!isAppSymbol(frame[1]!)) refuse({ kind: "line", symbol: frame[1]!, reason: "a coroutine frame of a function that is not the app's" });
        continue;
      }
      if (PLAIN.has(line) || LABEL.test(line)) continue;
      refuse({ kind: "line", symbol: line.slice(0, 80), reason: "a top-level line of a shape the render does not write" });
    }
    // A base symbol used without an extern line in the unit (porf.h declares none of these) would not compile; still check
    // every mention, so a future render that declares them elsewhere cannot slip a common unit's data base past the table.
    for (const match of text.matchAll(/\bporf_(dbase|zbase)_(\w+)\b/g)) {
      const unit = match[2]!;
      if (!appUnits.has(unit) && unit !== DATA_EXPORT_UNIT) refuse({ kind: "base", symbol: match[0], reason: `data of unit ${unit} is not exported (only ${DATA_EXPORT_UNIT})` });
    }
  }
  return refusals;
}

/** Thrown by the packer when an app's units bind outside the app ABI (F3); the compile driver prints it as `import_rejected`. */
export class AppImportError extends Error {
  readonly appIndex: number;
  readonly abi: string;
  readonly refusals: ImportRefusal[];
  constructor(appIndex: number, abi: string, refusals: ImportRefusal[]) {
    const head = refusals.slice(0, 8).map((r) => `${r.symbol}: ${r.reason}`).join("; ");
    super(`app ${appIndex} imports outside the app ABI ${abi.slice(0, 8)} (${refusals.length}): ${head}`);
    this.name = "AppImportError";
    this.appIndex = appIndex;
    this.abi = abi;
    this.refusals = refusals;
  }
}
