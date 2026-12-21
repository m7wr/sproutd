// Guard for the anchor demand list (build/a21/gen-names.ts, `globalThis.__sbDemandNames`).
//
// The compiler's tree shaker keeps a member of a runtime object or class only once some program names its key, and every app is compiled
// in one program with the shared runtime. Any member name the node:* runtime writes that is missing from the demand list lets an app that
// names it (`o.scheduler`, `{ variables }`, "yield") switch on runtime code the generation dropped, and admission then refuses the app.
// The generator used to find keys with two line patterns that missed shorthand properties, every key after the first on a line, and
// `yield`; 17 names in generation 95408437 got through (scheduler, getgroups, variables, ...). This test fails on that generator.
//
// No VM, no compile, no network. It needs the pinned patched Porffor tree (the one test/a21-base-inputs.test.ts uses) and skips without it.
// SB_GEN_NAMES_SCRIPT points the test at another copy of the generator (used to show the old one failing); the default is the repo's.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PORFFOR, ROOT, porfforPatched } from "../build/deps";

const GENERATOR = process.env.SB_GEN_NAMES_SCRIPT || join(ROOT, "build/a21/gen-names.ts");

// Run the generator the way build/a21/gen-anchor.ts does and read the demand list from its output.
const demandList = (builtins: string, runtimeDir: string): Set<string> => {
  const run = Bun.spawnSync([process.execPath, GENERATOR, builtins, runtimeDir], { stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`gen-names failed:\n${run.stderr.toString()}`);
  const prefix = "globalThis.__sbDemandNames = ";
  const line = run.stdout.toString().split("\n").find((l) => l.startsWith(prefix));
  if (!line) throw new Error("gen-names printed no __sbDemandNames line");
  return new Set(JSON.parse(line.slice(prefix.length).replace(/;$/, "")) as string[]);
};

// The oracle: every non-computed key and member name in the runtime sources, read with the compiler's parser. It is written separately
// from the generator on purpose (any node that has a key, any member read) so the two cannot share a gap. Names starting with `__` are
// internal and the generator leaves them out on purpose.
type Parse = (src: string, opts: { module: boolean }) => unknown;
const memberNames = (parse: Parse, dir: string): Map<string, string> => {
  const names = new Map<string, string>();
  const visit = (node: any, file: string) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return void node.forEach((x) => visit(x, file));
    if (!node.computed && node.key && node.type !== "PrivateIdentifier") {
      const k = node.key.type === "Identifier" ? node.key.name : node.key.type === "Literal" && typeof node.key.value === "string" ? node.key.value : undefined;
      if (k !== undefined && !k.startsWith("__")) names.set(k, names.get(k) ?? file);
    }
    if (node.type === "MemberExpression" && !node.computed && node.property?.type === "Identifier" && !node.property.name.startsWith("__"))
      names.set(node.property.name, names.get(node.property.name) ?? file);
    for (const key in node) if (key !== "start" && key !== "end" && key[0] !== "_") visit(node[key], file);
  };
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".js")) visit(parse(readFileSync(p, "utf8"), { module: true }), p.slice(dir.length + 1));
    }
  };
  walk(dir);
  return names;
};

const seeded = PORFFOR.seeds.some((seed) => existsSync(seed));

// The names generation 95408437 refused an app for (scheduler-evidence of the 12-21 investigation) plus the one the keyword filter dropped.
const KNOWN = [
  "scheduler", "getgroups", "variables", "target_defaults", "used_heap_size", "total_physical_size",
  "getColumnNumber", "getFunctionName", "getLineNumber", "getMethodName", "getScriptNameOrSourceURL", "getTypeName",
  "isConstructor", "isEval", "isNative", "isPromiseAll", "isToplevel", "yield",
];

test.skipIf(!seeded)("every member name written in the node:* runtime sources is in the generated demand list", async () => {
  const tree = await porfforPatched();
  const runtime = join(tree, "runtime/node");
  const { default: parse } = await import(join(tree, "compiler/parser/index.js"));
  const found = memberNames(parse, runtime);
  const demand = demandList(join(tree, "compiler/builtins.js"), runtime);
  // The check is not vacuous: the names that broke 95408437 are written in this tree.
  for (const name of ["scheduler", "getgroups", "variables", "yield"]) expect(found.has(name)).toBe(true);
  const missing = [...found].filter(([name]) => !demand.has(name)).map(([name, file]) => `${name} (${file})`);
  expect(missing).toEqual([]);
});

test.skipIf(!seeded)("the names that made generation 95408437 refuse apps are demanded, whichever of them the runtime still writes", async () => {
  const tree = await porfforPatched();
  const runtime = join(tree, "runtime/node");
  const { default: parse } = await import(join(tree, "compiler/parser/index.js"));
  const found = memberNames(parse, runtime);
  const demand = demandList(join(tree, "compiler/builtins.js"), runtime);
  expect(KNOWN.filter((name) => found.has(name) && !demand.has(name))).toEqual([]);
});

// The shapes the old line patterns missed, in a runtime directory of their own, so the check does not depend on what the real runtime
// happens to contain. Each name below appears once and nowhere else in a shared runtime source.
test.skipIf(!seeded)("the generator reads shorthand properties, later keys on a line, yield and class members from a runtime directory", async () => {
  const tree = await porfforPatched();
  const dir = mkdtempSync(join(tmpdir(), "sb-demand-names-"));
  try {
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "fixture.js"), [
      "const shorthandOnly = 1, otherShorthand = 2;",
      "export default { shorthandOnly, otherShorthand };",
      "export const config = { firstKey: {}, secondKeyOnLine: {}, thirdKeyOnLine: {} };",
      "export const scheduler = { yield: () => 0, wait: () => 0 };",
      "export class Probe {",
      "  static staticMember() {}",
      "  get getterMember() { return 1; }",
      "  async *generatorMember() {}",
      "}",
      "",
    ].join("\n"));
    writeFileSync(join(dir, "sub", "nested.js"), "export const nested = { nestedFirst: 1, nestedSecond: 2 };\nnested.assignedLater = 3;\n");
    const demand = demandList(join(tree, "compiler/builtins.js"), dir);
    const expected = [
      "shorthandOnly", "otherShorthand", "firstKey", "secondKeyOnLine", "thirdKeyOnLine", "yield", "wait",
      "staticMember", "getterMember", "generatorMember", "nestedFirst", "nestedSecond", "assignedLater",
    ];
    expect(expected.filter((name) => !demand.has(name))).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
