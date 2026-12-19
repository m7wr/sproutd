/**
 * SproutAppV1 v2 and load-time bases (design 069, task #550).
 *
 * The generation's template producer (build/a21/prepare-dynamic-template.ts) and the packer (pack.ts) both emit
 * the header, the app-module base definitions and the install/relocation code from this file, so the two
 * producers cannot drift. The layout contract is part of the app ABI (#552): bump SPROUT_APP_VERSION and
 * SPROUT_APP_LAYOUT_CONTRACT on any field, signature or bound change.
 */

export const SPROUT_APP_VERSION = 2;
export const SPROUT_APP_LAYOUT_CONTRACT = 2;

/** One pointer slot in app-unit static data, stored relative to the base of the unit named here. */
export interface DataReloc {
  at: number;
  unit: string;
  zero: boolean;
}

export interface AppBasesMeta {
  fnBase: Record<string, number>;
  dbase: Record<string, number>;
  zbase: Record<string, number>;
}

/** The C header shared by the runtime and every app module. `prefix` is "PORF_CC " or ""; `thunkParameters` the thunk ABI. */
export function sproutAppAbiHeader(prefix: string, thunkParameters: string): string {
  return `#pragma once
#include "porf.h"
typedef ${prefix}jsval (*SproutThunk)(${thunkParameters});
/* The runtime's merged thunk table: the common prefix, then the registered app's tail. */
extern SproutThunk const* porf_thk;
/* Layout contract of SproutAppV1 and SproutBases: bumps on any field, signature or bound change. */
#define SPROUT_APP_LAYOUT_CONTRACT ${SPROUT_APP_LAYOUT_CONTRACT}u
/* Load-time positions of the app's tail, supplied by sb_worker_init (design 069). */
typedef struct {
 u32 fnBase;      /* first runtime function index of the app (= runtime common function count) */
 u32 dataBase;    /* runtime start of the app's non-zero data (= runtime common data end) */
 u32 zeroBase;    /* runtime start of the app's zero data (= runtime common zero end) */
 u32 nameBase;    /* runtime start of the app's appended name strings (= runtime common name end) */
 u32 recordsBase; /* runtime address of the app's function-record tail (1 MiB + fnBase * 8) */
} SproutBases;
typedef struct {
 unsigned version,size,layoutContract; const char* hash;
 /* appCount: the app functions this module owns, indices [fnBase, fnBase + appCount). The five tables hold only that tail. */
 u32 appCount,zeroSize,dataSize,nameSize;
 const u8 *flags,*needs; const u16* lengths; const u32* names; SproutThunk const* thunks;
 jsval (*invoke)(u32,jsval,u32,jsval,jsval,i32,jsbits*);
 jsval (*coro_dispatch)(porf_coro_call*); u32 (*frame_bytes)(u32);
 void (*roots)(void); void (*raw_roots)(void); void (*install)(const SproutBases*);
} SproutAppV1;
`;
}

/** Mutable per-unit base symbols the app module owns; install() sets them from SproutBases. */
export function appBaseDefinitions(appUnits: readonly string[]): string {
  return appUnits
    .map((unit) => `u32 porf_fnbase_${unit} = 0u;\nu32 porf_dbase_${unit} = 0u;\nu32 porf_zbase_${unit} = 0u;\n`)
    .join("");
}

/** Base assignments at the start of install(const SproutBases* b), from the app's compile-time layout to the runtime's. */
export function appInstallBaselines(
  meta: AppBasesMeta,
  appUnits: readonly string[],
  commonCount: number,
  commonDataEnd: number,
  commonZeroEnd: number,
): string {
  const delta = (values: Record<string, number>, unit: string, common: number, what: string): number => {
    const value = values[unit];
    if (typeof value !== "number" || !Number.isInteger(value) || value < common) throw new Error(`metadata has no valid ${what} base for unit ${unit}`);
    return value - common;
  };
  return appUnits
    .map(
      (unit) =>
        `porf_fnbase_${unit}=b->fnBase+${delta(meta.fnBase, unit, commonCount, "function")}u;` +
        `porf_dbase_${unit}=b->dataBase+${delta(meta.dbase, unit, commonDataEnd, "data")}u;` +
        `porf_zbase_${unit}=b->zeroBase+${delta(meta.zbase, unit, commonZeroEnd, "zero-data")}u;`,
    )
    .join("");
}

const readU32 = (bytes: Uint8Array, offset: number): number => {
  if (offset < 0 || offset + 4 > bytes.length) throw new Error(`name blob read out of range at ${offset}`);
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0;
};

/**
 * The app's own name blob and the relative offsets for its function-name tail.
 *
 * App names live after the runtime's common names. An app function whose JS name is also a common function's
 * name (fetch, start, write...) shares the common name entry in the whole-program image; an old module cannot
 * reuse that offset once the runtime moves its common names, so a private copy of the string is appended to
 * the app's blob and the tail entry points at the copy. Non-empty entries are (offset from nameBase) + 1 so
 * the first app name at offset 0 stays distinct from the empty/anonymous name, which is 0.
 */
export function relativeAppNames(
  image: Uint8Array,
  commonNameEnd: number,
  imageEnd: number,
  fnNameOff: readonly number[],
  commonCount: number,
): { blob: Uint8Array; names: number[] } {
  const start = commonNameEnd - 16;
  const end = imageEnd - 16;
  if (!(start >= 0 && start <= end && end <= image.length)) throw new Error(`name region ${commonNameEnd}..${imageEnd} outside image ${image.length + 16}`);
  const head = image.subarray(start, end);
  const appended: Uint8Array[] = [];
  let extra = 0;
  const seen = new Map<string, number>();
  const names: number[] = [];
  for (const off of fnNameOff.slice(commonCount)) {
    if (!off) {
      names.push(0);
      continue;
    }
    if (off >= commonNameEnd) {
      names.push(off - commonNameEnd + 1);
      continue;
    }
    if (off < 16) throw new Error(`app function name offset ${off} is not a name`);
    const len = readU32(image, off - 16);
    const padded = (4 + len + 7) & ~7;
    if (off - 16 + padded > image.length) throw new Error(`app function name at ${off} (length ${len}) runs past the image`);
    const raw = image.subarray(off - 16, off - 16 + padded);
    const key = Array.from(raw).join(",");
    let relative = seen.get(key);
    if (relative === undefined) {
      relative = head.length + extra;
      appended.push(raw);
      extra += raw.length;
      seen.set(key, relative);
    }
    names.push(relative + 1);
  }
  const blob = new Uint8Array(head.length + extra);
  blob.set(head, 0);
  let at = head.length;
  for (const chunk of appended) {
    blob.set(chunk, at);
    at += chunk.length;
  }
  return { blob, names };
}

/** Extern declarations for runtime-owned base symbols that relocated app static pointers target. */
export function appRelocationExterns(relocs: readonly DataReloc[], appUnits: ReadonlySet<string>): string {
  const names = new Set<string>();
  for (const reloc of relocs) {
    if (!appUnits.has(reloc.unit)) names.add(`porf_${reloc.zero ? "zbase" : "dbase"}_${reloc.unit}`);
  }
  return [...names]
    .sort()
    .map((name) => `extern u32 ${name};\n`)
    .join("");
}

/** Statements at the end of install() that turn the copied unit-relative app pointers into runtime addresses. */
export function appRelocationLines(
  relocs: readonly DataReloc[],
  meta: AppBasesMeta,
  appUnits: ReadonlySet<string>,
  commonDataEnd: number,
  commonZeroEnd: number,
): string {
  let lines = "";
  for (const reloc of relocs) {
    if (!/^[A-Za-z0-9_]+$/.test(reloc.unit)) throw new Error(`relocation names an unsafe unit ${reloc.unit}`);
    const slot = reloc.at - commonDataEnd;
    if (!(slot >= 0 && reloc.at < 1048576 && reloc.at % 4 === 0)) throw new Error(`relocation slot ${reloc.at} outside the app data image`);
    let base: string;
    if (appUnits.has(reloc.unit)) {
      if (reloc.zero) {
        const value = meta.zbase[reloc.unit];
        if (typeof value !== "number" || value < commonZeroEnd) throw new Error(`metadata has no valid zero-data base for unit ${reloc.unit}`);
        base = `(b->zeroBase+${value - commonZeroEnd}u)`;
      } else {
        const value = meta.dbase[reloc.unit];
        if (typeof value !== "number" || value < commonDataEnd) throw new Error(`metadata has no valid data base for unit ${reloc.unit}`);
        base = `(b->dataBase+${value - commonDataEnd}u)`;
      }
    } else {
      base = `porf_${reloc.zero ? "zbase" : "dbase"}_${reloc.unit}`;
    }
    lines += `*(u32*)(MEM+b->dataBase+${slot}u)+=${base};`;
  }
  return lines;
}

/**
 * The app module's hook body: keep only app cases, renumber them by their app-local offset (runtime index
 * minus app_fn_base), and index the app's invoke tables by that offset too. Common cases stay in the runtime.
 */
export function renumberAppHook(name: string, body: string, commonCount: number, tables: boolean): string {
  const renumberCases = (text: string): string =>
    text.replace(/^    case (\d+):([^\n]*)$/gm, (whole, digits: string, rest: string) => {
      const n = Number(digits);
      return n < commonCount ? "" : `    case ${n - commonCount}:${rest}`;
    });
  if (name === "porf_invoke") {
    if (tables) {
      return body
        .replaceAll("porf_invoke_slot[idx]", "app_invoke_slot[idx - app_fn_base]")
        .replaceAll("porf_invoke_fn[slot]", "app_invoke_fn[slot]")
        .replaceAll("porf_invoke_shape[slot]", "app_invoke_shape[slot]");
    }
    return renumberCases(body.replace(/\bswitch \(idx\)/, "switch (idx - app_fn_base)"));
  }
  if (name === "porf_coro_dispatch") {
    return renumberCases(body.replace(/\bswitch \(call->idx\)/, "switch (call->idx - app_fn_base)"));
  }
  if (name === "porf_coro_frame_bytes") {
    return renumberCases(body.replace(/\bswitch \(idx\)/, "switch (idx - app_fn_base)"));
  }
  throw new Error(`unknown app hook ${name}`);
}
