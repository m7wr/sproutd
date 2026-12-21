// Design 11's interface.json as design 069's first piece ships it: the whole-program codegen state the shared
// prelude leaks into app codegen, the frozen builtin function index table and the prelude-owned global names.
// The Porffor dump hook (SB_IFACE_OUT; exact patch approval pending) leaves this shape on globalThis, the template's render.js
// edit writes it, and the template validates
// it fail-closed, sorts every set array and map key, and writes app-0/interface.json in canonical sorted JSON.
// Nothing from the implementation belongs here: no prelude source hash, no paths, timestamps, common C hashes,
// common bases or common data/range values. Unknown keys are refused so a timestamp or path cannot slip in.
import { pyJson } from "./python-json";

export const INTERFACE_FORMAT = 1;

/** The three markers app codegen reads from definedKeys beside builtin prototype method names (compiler/codegen.js `definedKeys.has(...)`). */
export const DEFINED_KEY_MARKERS = ["#arrayIterator", "#hasInstance", "Proxy"] as const;

/** A method name: what `definedKeys.has(protoName)` can ask for. Error messages, URLs and other prelude strings are not names. */
const METHOD_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export type InterfaceCodegenState = {
  mayHaveBigInt: boolean;
  globalObjectUsed: boolean;
  /** TYPES ids (numbers), sorted ascending. */
  usedTypes: number[];
  /** The whole-program captured module-variable slot count for the prelude's module initialisers. */
  moduleClosureSlots: number;
  definedKeys: string[];
  memberDemands: string[];
  globalDemands: string[];
  objectHackAssigned: string[];
  objectHackShadowed: string[];
  objectHackers: string[];
  /** Module-level variable inference tables the prelude owns, by name to TYPES id or null. */
  globalInfer: Record<string, number | null>;
};

export type Interface = {
  format: number;
  codegen: InterfaceCodegenState;
  /** Builtin function name to frozen function index. */
  builtins: Record<string, number>;
  /** Global names the shared prelude installs on globalThis (P4's prelude-owned set). */
  globals: string[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function fail(message: string): never {
  throw new Error(`interface.json: ${message}`);
}

function expectKeys(value: unknown, keys: readonly string[], where: string): Record<string, unknown> {
  if (!isRecord(value)) fail(`${where} is not an object`);
  const got = Object.keys(value);
  for (const key of keys) if (!(key in value)) fail(`${where} has no "${key}"`);
  for (const key of got) if (!keys.includes(key)) fail(`${where} has an unknown key "${key}"`);
  return value;
}

function expectBoolean(value: unknown, where: string): boolean {
  if (typeof value !== "boolean") fail(`${where} is not a boolean`);
  return value;
}

function expectCount(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) fail(`${where} is not a non-negative integer`);
  return value;
}

/** Set of names: strings, deduplicated and sorted. */
function expectNames(value: unknown, where: string): string[] {
  if (!Array.isArray(value)) fail(`${where} is not an array`);
  for (let i = 0; i < value.length; i++) if (typeof value[i] !== "string") fail(`${where}[${i}] is not a string`);
  return [...new Set(value as string[])].sort();
}

function expectKeyed(value: unknown, where: string, check: (item: unknown, field: string) => unknown): Record<string, any> {
  if (!isRecord(value)) fail(`${where} is not an object`);
  const out: Record<string, any> = {};
  for (const key of Object.keys(value).sort()) out[key] = check(value[key], `${where}.${key}`);
  return out;
}

/** Validate the hook's dump and return its canonical form: sorted set arrays and sorted map keys. */
export function canonicalInterface(raw: unknown): Interface {
  const top = expectKeys(raw, ["format", "codegen", "builtins", "globals"], "top level");
  if (top.format !== INTERFACE_FORMAT) fail(`format ${String(top.format)} is not ${INTERFACE_FORMAT}`);
  const codegen = expectKeys(
    top.codegen,
    [
      "mayHaveBigInt",
      "globalObjectUsed",
      "usedTypes",
      "moduleClosureSlots",
      "definedKeys",
      "memberDemands",
      "globalDemands",
      "objectHackAssigned",
      "objectHackShadowed",
      "objectHackers",
      "globalInfer",
    ],
    "codegen",
  );
  if (!Array.isArray(codegen.usedTypes)) fail("codegen.usedTypes is not an array");
  const usedTypes = codegen.usedTypes.map((item, index) => expectCount(item, `codegen.usedTypes[${index}]`));
  const sortedTypes = [...new Set(usedTypes)].sort((a, b) => a - b);
  const globalInfer = expectKeyed(codegen.globalInfer, "codegen.globalInfer", (item, field) =>
    item === null ? null : expectCount(item, field),
  ) as Record<string, number | null>;
  const builtins = expectKeyed(top.builtins, "builtins", (item, field) => expectCount(item, field)) as Record<string, number>;
  if (Object.keys(builtins).length === 0) fail("builtins is empty");
  const globals = expectNames(top.globals, "globals");
  if (globals.length === 0) fail("globals is empty");
  // The hook narrows definedKeys to the markers and builtin prototype method names (review F6). A dump that still carries every
  // prelude string, template chunk and property name would move the interface, and so the app ABI, on an ordinary prelude edit.
  const definedKeys = expectNames(codegen.definedKeys, "codegen.definedKeys");
  for (const key of definedKeys) {
    if (!(DEFINED_KEY_MARKERS as readonly string[]).includes(key) && !METHOD_NAME.test(key))
      fail(`codegen.definedKeys has "${key.slice(0, 40)}", which is not a marker or a method name: the dump hook is not the narrowed one`);
  }
  return {
    format: INTERFACE_FORMAT,
    codegen: {
      mayHaveBigInt: expectBoolean(codegen.mayHaveBigInt, "codegen.mayHaveBigInt"),
      globalObjectUsed: expectBoolean(codegen.globalObjectUsed, "codegen.globalObjectUsed"),
      usedTypes: sortedTypes,
      moduleClosureSlots: expectCount(codegen.moduleClosureSlots, "codegen.moduleClosureSlots"),
      definedKeys,
      memberDemands: expectNames(codegen.memberDemands, "codegen.memberDemands"),
      globalDemands: expectNames(codegen.globalDemands, "codegen.globalDemands"),
      objectHackAssigned: expectNames(codegen.objectHackAssigned, "codegen.objectHackAssigned"),
      objectHackShadowed: expectNames(codegen.objectHackShadowed, "codegen.objectHackShadowed"),
      objectHackers: expectNames(codegen.objectHackers, "codegen.objectHackers"),
      globalInfer,
    },
    builtins,
    globals,
  };
}

/** The canonical bytes written to app-0/interface.json: sorted keys and sorted set arrays, ASCII JSON, two-space indent. */
export function interfaceBytes(raw: unknown): string {
  return pyJson(canonicalInterface(raw), 2, true);
}
