// The alpha 21 shared template (the TypeScript port of build/a21/prepare-dynamic-template.py, with
// byte-identical outputs; `bun build/a21/prepare-dynamic-template.ts`).
//
//   bun build/a21/prepare-dynamic-template.ts BASE COUNT [SPECS.json] --out=DIR [--anchor=FILE ...]
//
// BASE is build/a21/base.ts's output. COUNT template variants (3 by default) of the pinned app are
// compiled against the composed worker prelude plus the anchors (build/a21/anchor.js and the
// generated build/a21/anchor-generated.js by default); every common byte, symbol, signature and
// static region must agree, or the run stops. The first variant's output becomes the runtime
// (OUT/a, OUT/b): porf_main.c keeps the common tables, chains the dispatch switches to a
// registered app module, and gets the fork-template API (sprout_template_v1) and the worker
// initialization that loads the app module named by SB_APP_MODULE. Each variant also gets an
// app-module.c: its own functions, thunks, globals, GC roots and static ranges behind
// sprout_app_v1, which the runtime admits only on the matching ABI hash.
//
// The compiler already pins the ABI regions (toolchain P2: function records at 1 MiB, names at
// 2 MiB, zero data at 4 MiB) and orders app units last, so this script only pins the end of the
// zero-data region (8 MiB, the heap starts there) and dumps the layout (SB_DYNAMIC_META); the
// data image is runs plus file-mapped pages, replaced here by the common segments as before;
// porf_async_call_sync is no longer a switch, so three dispatch hooks are chained instead of
// four; and app-owned globals are attributed by the app unit's id in their names (P6 puts them
// last).
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { interfaceBytes } from "./interface";
import { pyJson } from "./python-json";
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
} from "../../vendor/toolchain/a21/compile/sprout-app-abi";
import { APP_ABI_FILE, APP_LAYOUT, appAbiExports, appAbiOf, appAbiSpec, buildIdOf, canonicalJson } from "../../vendor/toolchain/a21/compile/app-abi";

const HERE = import.meta.dir;
const ROOT = resolve(HERE, "../..");
const argv = process.argv.slice(2);
const outArg = argv.find((a) => a.startsWith("--out="));
const OUT = outArg ? resolve(outArg.slice("--out=".length)) : join(ROOT, "out", `dynamic-template-a21-${Date.now()}`);
const positional = argv.filter((a) => !a.startsWith("--out=")).filter((a) => !a.startsWith("--anchor"));
const BASE = resolve(positional[0]);
// alpha-21 or alpha-22 (build/a21/base.ts).
const CHANNEL: string = JSON.parse(readFileSync(join(BASE, "manifest.json"), "utf8")).channel ?? "alpha-21";
const COUNT = positional.length > 1 ? Number(positional[1]) : 3;
if (!(3 <= COUNT && COUNT <= 100)) throw new Error(`count ${COUNT} out of range (3..100)`);
let ANCHORS = argv.filter((a) => a.startsWith("--anchor=")).map((a) => resolve(a.slice("--anchor=".length)));
if (ANCHORS.length === 0) ANCHORS = [join(HERE, "anchor.js"), join(BASE, "anchor-generated.js")];
const SPECS: any = positional.length > 2 ? JSON.parse(readFileSync(positional[2], "utf8")) : null;
if (SPECS !== null && SPECS.length !== COUNT) throw new Error(`specs ${SPECS.length} != count ${COUNT}`);
// The zero-data region: common zero data from 4 MiB (P2), app zero data after it, the heap from here.
const ZERO_END = APP_LAYOUT.zeroEnd; // 8 MiB, named by the app ABI
// Alpha 28 pins the app-independent trap record for tree-shaken function values after the 65,536
// function-record slots; it travels with the common segments like the other shared ranges.
const TRAP_RECORD = APP_LAYOUT.trapRecord; // 1 MiB + 65,536 * 8
// Every compile against the generation (build/a21/base.ts A21_COMPILE_FLAGS): the stable entry path (P7).
// The template's worker.js is the platform's prelude: the compiler refuses its intrinsics in any
// non-entry module otherwise (packages patch 0026); never for a tenant's program.
const COMPILE_FLAGS = ["--sb-entry-file=/sproutd/app.js", "--sb-allow-intrinsics"];

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const readText = (file: string) => readFileSync(file, "utf8");
const writeText = (file: string, text: string) => writeFileSync(file, text);
const copyTree = (from: string, to: string) => cpSync(from, to, { recursive: true, dereference: true });
const copyFile = (from: string, to: string) => copyFileSync(from, to);
/** Every file name in DIR, in readdir order (pathlib.Path.glob's source order). */
const list = (dir: string) => readdirSync(dir);
const glob = (dir: string, pattern: RegExp) => list(dir).filter((n) => pattern.test(n));

function replaceOnce(text: string, old: string, nu: string): string {
  if (text.split(old).length !== 2) throw new Error(`anchor changed: ${old.slice(0, 100)}`);
  return text.replace(old, () => nu);
}

/** The C octal escape of a byte string, as the generated segments spell it. */
const octal = (bytes: Uint8Array) => Buffer.from(bytes).toString("binary").split("").map((c) => "\\" + c.charCodeAt(0).toString(8).padStart(3, "0")).join("");
const stripTrailingZeros = (bytes: Uint8Array) => {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  return bytes.subarray(0, end);
};

// The render dumps the layout it decided (SB_DYNAMIC_META): the image, the function table, the
// unit bases and the globals in their declared (P6) order.
if (existsSync(OUT)) throw new Error(`${OUT} exists`);
mkdirSync(OUT, { recursive: true });
copyTree(join(BASE, "compiler"), join(OUT, "compiler"));
for (const name of ["transport.js.txt", "streams-expected.json", "shared-prelude.js", "worker-prelude.js", "anchor-ns.js"]) copyFile(join(BASE, name), join(OUT, name));

// --- alpha 23 calling convention: begin (build/a21/pack-compatibility-proof.ts writes a generation's
// app modules with the same constants)
// Alpha 23 passes DYN_REGS argument registers to a thunk (56b08ce5; four before) and marks every js function and thunk
// PORF_CC (f85e9473: swiftcall on clang arm64, empty elsewhere). The typedef below must match the generated table.
const renderText = readText(join(BASE, "compiler/compiler/render.js"));
// Load-time bases need the render relative-addressing patch (draft 0027, owner exact-patch approval pending):
// without it app unit C bakes absolute data/function-record/static-pointer offsets. Fail closed on that tree.
if (!renderText.includes("const dataRelocs = [];") || !renderText.includes("porf_dbase_") || !renderText.includes("porf_fnrecs"))
  throw new Error("the compiler tree lacks the render relative-addressing patch (draft 0027 in porffor-render-bases-draft): load-time bases cannot be built from absolute-addressing alpha 28");
const DYN_REGS = renderText.includes("const DYN_REGS =") ? Number(/const DYN_REGS = (\d+);/.exec(renderText)![1]) : 4;
const CCP = renderText.includes("#define PORF_CC") ? "PORF_CC " : ""; // what this tree's generated js functions carry
const THUNK_PARAMS = ["u64", "jsval", ...Array(DYN_REGS).fill("jsval")].join(",");
const CC = "(?:PORF_CC )?"; // the calling-convention prefix of a generated js function (alpha 23); absent on alpha 21 and 22
// --- alpha 23 calling convention: end

const render = join(OUT, "compiler/compiler/render.js");
let s = readText(render);
if (!s.includes("import fs from 'node:fs';")) s = "import fs from 'node:fs';\n" + s;
s = replaceOnce(s, "  const unitOrder = [ 'builtins', ...(units ?? []).map(u => u.id) ];", "  const unitOrder = [ 'builtins', ...(units ?? []).map(u => u.id) ];\n  const appUnit = units.find(u => u.name === 'worker.js').id;");
s = replaceOnce(s, "  const staticEnd = off;", `  if (off >= ${ZERO_END}) throw new Error('zero data exceeds module ABI region');\n  const zeroDataEnd = off;\n  const staticEnd = ${ZERO_END};`);
s = replaceOnce(s, "    let blobLen = runs.reduce((acc, [ start, end ]) => acc + end - start, 0);", "    if (process.env.SB_DYNAMIC_META) fs.writeFileSync(process.env.SB_DYNAMIC_META + '.bin', image);\n    let blobLen = runs.reduce((acc, [ start, end ]) => acc + end - start, 0);");
s = replaceOnce(
  s,
  "  { const isApp = g => [ ...appModuleIds ].some(id => g.name.includes('#m' + id) || g.name.includes('_' + id + '_') || g.name.endsWith('_' + id)); globals = [ ...globals.filter(g => !isApp(g)), ...globals.filter(isApp) ]; }\n",
  "  { const isApp = g => [ ...appModuleIds ].some(id => g.name.includes('#m' + id) || g.name.includes('_' + id + '_') || g.name.endsWith('_' + id)); globals = [ ...globals.filter(g => !isApp(g)), ...globals.filter(isApp) ]; }\n" +
    // The 069 interface dump hook leaves the object on globalThis (no node:fs inside codegen.js); this host driver writes it, as it does the layout below.
    "  if (process.env.SB_IFACE_OUT && globalThis.__sbInterface) fs.writeFileSync(process.env.SB_IFACE_OUT, JSON.stringify(globalThis.__sbInterface));\n" +
    "  if (process.env.SB_DYNAMIC_META) {\n" +
    "    const protoLater = f => `${CT[f.retType]} ${fnSym(f)}(${needsCoro(f) ? 'porf_coro_call*' : f.params.map(p => CT[p.type]).join(', ') || 'void'});`;\n" +
    "    fs.writeFileSync(process.env.SB_DYNAMIC_META, JSON.stringify({appUnit, fnBase, dbase, zbase, fnrecBase, fnNameOff, imageEnd, zeroDataEnd, staticEnd, relocs: dataRelocs,\n" +
    "      pinnedGlobals: globalThis.__sbGlobalsUsed ?? [],\n" +
    "      funcs: linkFuncs.map(f => ({sym:fnSym(f), unit:unitOf(f), proto:protoLater(f), flags:fnFlags(f), length:f.jsLength ?? 0})),\n" +
    "      globals: globals.map(g=>({name:globalNames[g.name], type:CT[g.type]}))}));\n" +
    "  }\n",
);
writeText(render, s);
// Every compile starts with every runtime type marked used (the alpha 19 script's --all-types): Porffor emits
// one switch case per used type inside common builtins, so an app that boxed a string (stringobject, type 35)
// otherwise changes porf_builtins.c and every shared unit (a real app, on both generations).
const codegen = join(OUT, "compiler/compiler/codegen.js");
writeText(codegen, replaceOnce(readText(codegen), "  usedTypes = new Set([ TYPES.undefined, TYPES.number, TYPES.boolean, TYPES.function ]);", "  usedTypes = new Set(Object.values(TYPES));"));

let prelude = readText(join(BASE, "worker-prelude.js")) + `
globalThis.__sbAssets = undefined; // the prelude reads it; only an app with baked assets assigns it
globalThis.__forkInitCount = 0;
globalThis.__forkHandler = null;
globalThis.__forkReadToken = () => __sbEnv("SB_TENANT_TOKEN");
globalThis.__forkStorage = (op, args) => __sbRpc(op, args);
`;
prelude += ANCHORS.map((a) => readText(a)).join("");
const original = readText(join(ROOT, "inputs/app-a.js")).replaceAll('import "./shared-prelude.js";\n', "");
const entry = 'import "./worker.js";\n';
const meta: any[] = [];
// Every module has its own compiler invocation and no sibling source imports.
for (let version = 0; version < COUNT; version++) {
  const src = join(OUT, `app-${version}`);
  mkdirSync(src);
  writeText(join(src, "shared-prelude.js"), prelude);
  copyFile(join(OUT, "anchor-ns.js"), join(src, "anchor-ns.js"));
  let code = original.replaceAll("export default {", "const __forkExport = {").replaceAll('return new Response("a");', `return new Response("independent-${version}");`);
  code = code.replaceAll('String(Number(new URL(request.url).searchParams.get("x")) + 7)', `String(Number(new URL(request.url).searchParams.get("x")) + ${7 + version * 10})`);
  if (SPECS !== null) {
    code = code.replaceAll(
      'if (new URL(request.url).pathname === "/runtime-streams")',
      'if (new URL(request.url).pathname === "/proof") { const x=Number(new URL(request.url).searchParams.get("x")||11); ' + SPECS[version].body + " }\n    if (new URL(request.url).pathname === \"/runtime-streams\")",
    );
  }
  const anchor = 'if (new URL(request.url).pathname === "/runtime-streams")';
  if (!code.includes(anchor)) throw new Error("template app: runtime-streams anchor moved");
  code = code.replaceAll(
    anchor,
    `if (new URL(request.url).pathname === "/runtime-init") return new Response(String(globalThis.__forkInitCount));
    if (new URL(request.url).pathname === "/runtime-token") return new Response(__forkReadToken());
    if (new URL(request.url).pathname === "/runtime-random") return new Response(String(Math.random())+":"+crypto.randomUUID());
    if (new URL(request.url).pathname === "/runtime-store") {
      const value=new URL(request.url).searchParams.get("value");
      if(value!==null) __forkStorage("kv.put",{ns:"SPIKE",key:"same-key",value});
      const stored=__forkStorage("kv.get",{ns:"SPIKE",key:"same-key"});
      return new Response(stored.found ? stored.value : "missing");
    }
    ` +
      (version === 2 ? 'if (new URL(request.url).pathname === "/runtime-extra") return new Response(String(__newClosure(11)));\n    ' : "") +
      anchor,
  );
  code =
    'import "./shared-prelude.js";\nglobalThis.__forkInitCount = globalThis.__forkInitCount + 1;\n' +
    (version === 2 ? "const __newClosure = ((v) => (x) => x + v)(73);\n" : "") +
    code +
    "\nglobalThis.__forkHandler = __forkExport;\n";
  writeText(join(src, "worker.js"), code);
  writeText(join(src, "app.js"), entry);
  const log = join(src, "compile.log");
  const fd = openSync(log, "w");
  let status = 1;
  try {
    const run = spawnSync(process.execPath, [join(OUT, "compiler/runtime/index.js"), "c", join(src, "app.js"), "-o", join(src, "c"), ...COMPILE_FLAGS], {
      stdio: ["ignore", fd, fd],
      // SB_IFACE_OUT turns the 069 interface dump hook on (Porffor patch series change pending exact owner approval); render.js writes the file (edit above).
      env: { ...process.env, SB_DYNAMIC_META: join(src, "metadata.json"), SB_IFACE_OUT: join(src, "interface.json") },
    });
    if (run.error) throw run.error;
    status = run.status ?? 1;
  } finally {
    closeSync(fd);
  }
  if (status !== 0) throw new Error(`compile failed for app-${version} (exit ${status})`);
  meta.push(JSON.parse(readText(join(src, "metadata.json"))));
}

// Design 069 / 11: the interface of the shared prelude, dumped by the compiler hook (SB_IFACE_OUT) on every
// variant. All variants must canonicalise to the same bytes (no timestamp, path, prelude hash, common bases or C
// range can appear: canonicalInterface refuses unknown keys and sorts sets and map keys). The canonical file is
// app-0/interface.json and its sha256 is hashed into the app ABI through common_spec below.
let interfaceText: string | undefined;
for (let i = 0; i < COUNT; i++) {
  const src = join(OUT, `app-${i}`);
  const file = join(src, "interface.json");
  if (!existsSync(file)) {
    throw new Error(
      `compile app-${i} wrote no interface.json (SB_IFACE_OUT): the 069 Porffor interface dump hook is not in this compiler tree yet; exact patch approval is pending`,
    );
  }
  const text = interfaceBytes(JSON.parse(readText(file)));
  if (interfaceText === undefined) interfaceText = text;
  else if (text !== interfaceText) {
    writeText(join(OUT, "incompatible-interface.json"), pyJson({ baseline: JSON.parse(interfaceText), candidate: JSON.parse(text) }, 2));
    throw new Error(`app ${i} changes the interface; see ${OUT}/incompatible-interface.json`);
  }
}
if (interfaceText === undefined) throw new Error("no interface.json dumped");
const interface_file = join(OUT, "app-0/interface.json");
writeText(interface_file, interfaceText);
const interfaceSha256 = sha(interfaceText);

// Fail closed unless every common byte, symbol, signature and static region agrees.
const common_count: number = meta[0].fnBase[meta[0].appUnit];
const common_data_end: number = meta[0].dbase[meta[0].appUnit];
const common_zero_end: number = meta[0].zbase[meta[0].appUnit];
const common_image = readFileSync(join(OUT, "app-0/metadata.json.bin"));
// Anonymous functions use offset zero; the first app entry is not a boundary.
let common_name_end = 2097152;
for (const off of meta[0].fnNameOff.slice(0, common_count)) {
  if (off) common_name_end = Math.max(common_name_end, off + ((4 + common_image.readUInt32LE(off - 16) + 7) & ~7));
}
if (!(2097152 < common_name_end && common_name_end < 4194304)) throw new Error(`common name end ${common_name_end} outside 2 MiB..4 MiB`);
const isAppFile = (name: string) => name.startsWith("worker.js.") || name.startsWith("node_modules");
const common_files = glob(join(OUT, "app-0/c"), /\.c$/).filter((n) => n !== "porf_main.c" && !isAppFile(n)).sort();
const header = readText(join(OUT, "app-0/c/porf.h"));
function app_global(m: any, name: string): boolean {
  // App-owned: a binding of the app unit (its module id in the name), a node_modules unit's, or the
  // entry's namespace record for them (P6 keeps them after the shared ones).
  const units = [...Object.keys(m.fnBase).filter((u) => m.fnBase[u] >= common_count && u !== m.appUnit), m.appUnit];
  return units.some((u: string) => name.includes("_m" + u) || name.endsWith("_" + u) || name.includes("_" + u + "_"));
}
const MOD_INIT = new RegExp("^(?:PORF_ONCE )?" + CC + "void (p_\\w+__mod_\\w+)\\(void\\) \\{", "m");
function common_identity(m: any, src: string) {
  const main = readText(join(src, "c/porf_main.c"));
  const app = readText(join(src, "c", glob(join(src, "c"), /^worker\.js\..*\.c$/)[0]));
  const init = MOD_INIT.exec(app)![1];
  const start = main.indexOf("void p_main__main(void) {");
  const end = main.indexOf("\t" + init + "();", start);
  const image = readFileSync(join(src, "metadata.json.bin"));
  const imageSha = (lo: number, hi: number) => sha(image.subarray(lo - 16, hi - 16));
  return {
    globals: m.globals.filter((g: any) => !app_global(m, g.name)),
    initializerSha256: sha(main.slice(start, end)),
    staticSha256: [imageSha(16, common_data_end), imageSha(1048576, 1048576 + common_count * 8), imageSha(2097152, common_name_end)],
  };
}
const common_bases = (m: any) => {
  const out: Record<string, { fnBase: number; dbase: number; zbase: number }> = {};
  for (const [k, v] of Object.entries<number>(m.fnBase)) if (v < common_count) out[k] = { fnBase: m.fnBase[k], dbase: m.dbase[k], zbase: m.zbase[k] };
  return out;
};
const commonFilesSha = (c: string) => Object.fromEntries(common_files.map((f) => [f, sha(readFileSync(join(c, f)))]));
const common_spec: any = {
  funcs: meta[0].funcs.slice(0, common_count),
  bases: common_bases(meta[0]),
  files: commonFilesSha(join(OUT, "app-0/c")),
  header: sha(header),
  prelude: sha(prelude),
  interfaceSha256,
  zeroEnd: ZERO_END,
  layout: "tail-tables-2",
  ...common_identity(meta[0], join(OUT, "app-0")),
};
for (let i = 0; i < meta.length; i++) {
  const m = meta[i];
  const src = join(OUT, `app-${i}`);
  const spec: any = {
    funcs: m.funcs.slice(0, m.fnBase[m.appUnit]),
    bases: common_bases(m),
    files: commonFilesSha(join(src, "c")),
    header: sha(readText(join(src, "c/porf.h"))),
    prelude: sha(prelude),
    interfaceSha256,
    zeroEnd: ZERO_END,
    layout: "tail-tables-2",
    ...common_identity(m, src),
  };
  if (pyJson(spec, null, true) !== pyJson(common_spec, null, true)) {
    writeText(join(OUT, "incompatible.json"), pyJson({ baseline: common_spec, candidate: spec }, 2));
    throw new Error(`app ${i} changes common ABI; see ${OUT}/incompatible.json`);
  }
  const image = readFileSync(join(src, "metadata.json.bin"));
  const base_image = readFileSync(join(OUT, "app-0/metadata.json.bin"));
  for (const [lo, hi] of [[16, common_data_end], [1048576, 1048576 + common_count * 8], [2097152, common_name_end]]) {
    if (!image.subarray(lo - 16, hi - 16).equals(base_image.subarray(lo - 16, hi - 16))) throw new Error(`app ${i}: common range ${lo}..${hi} differs`);
  }
}
// Design 069 F1/F2: the app ABI is the hash of what app machine code binds to (vendor/toolchain/a21/compile/app-abi.ts),
// and the whole common spec above (prelude and runtime units, data, initializer, bases) plus the Bun version is the
// build id, provenance only. Every variant must export the same table; the common spec check above already implies it.
const baseManifest = JSON.parse(readText(join(BASE, "manifest.json")));
if (typeof baseManifest.porffor !== "string" || typeof baseManifest.porfforSeriesSha256 !== "string")
  throw new Error(`${BASE}/manifest.json lacks porffor/porfforSeriesSha256: the app ABI needs the compiler series identity`);
const appAbiExportsOf = (i: number) => appAbiExports(meta[i], readFileSync(join(OUT, `app-${i}/metadata.json.bin`)), common_count);
const exportsTable = appAbiExportsOf(0);
for (let i = 1; i < meta.length; i++) {
  if (canonicalJson(appAbiExportsOf(i)) !== canonicalJson(exportsTable)) throw new Error(`app ${i} changes the app ABI export table`);
}
const appAbi = appAbiOf(
  appAbiSpec({
    interfaceSha256,
    series: { sha256: baseManifest.porfforSeriesSha256, upstreamCommit: baseManifest.porffor },
    porfHeader: header,
    sproutAppAbiHeader: sproutAppAbiHeader(CCP, THUNK_PARAMS),
    sproutAppVersion: SPROUT_APP_VERSION,
    layoutContract: SPROUT_APP_LAYOUT_CONTRACT,
    dynRegs: DYN_REGS,
    prefix: CCP,
    thunkParameters: THUNK_PARAMS,
    exports: exportsTable,
  }),
);
const abi = appAbi.abi;
writeText(join(OUT, APP_ABI_FILE), appAbi.text);
const bunVersion = process.versions.bun ?? "none";
for (const key of ["preludeSha256", "workerPreludeSha256"] as const)
  if (typeof baseManifest[key] !== "string") throw new Error(`${BASE}/manifest.json lacks ${key}: the build id needs it`);
const buildId = buildIdOf(pyJson(common_spec, null, true), {
  bunVersion,
  porffor: baseManifest.porffor,
  porfforSeriesSha256: baseManifest.porfforSeriesSha256,
  preludeSha256: baseManifest.preludeSha256,
  workerPreludeSha256: baseManifest.workerPreludeSha256,
});
writeText(join(OUT, "common-abi.json"), pyJson(common_spec, 2));
// Reconstruct every sparse image before generating C. Empty function names must
// never turn the name suffix into an invalid range or overwrite common data.
const common_ranges = [[16, common_data_end], [1048576, 1048576 + common_count * 8], [TRAP_RECORD, TRAP_RECORD + 8], [2097152, common_name_end]];
for (let i = 0; i < meta.length; i++) {
  const m = meta[i];
  const image = readFileSync(join(OUT, `app-${i}/metadata.json.bin`));
  if (image.length !== m.imageEnd - 16) throw new Error(`app ${i}: image ${image.length} != ${m.imageEnd - 16}`);
  const reconstructed = Buffer.alloc(image.length);
  const app_ranges = [[common_data_end, 1048576], [1048576 + common_count * 8, 1048576 + m.funcs.length * 8], [common_name_end, m.imageEnd]];
  for (const [lo, hi] of [...common_ranges, ...app_ranges]) {
    if (!(16 <= lo && lo <= hi && hi <= 4194304)) throw new Error(`app ${i}: range ${lo}..${hi}`);
    image.copy(reconstructed, lo - 16, lo - 16, hi - 16);
  }
  if (!reconstructed.equals(image)) throw new Error(`app ${i} sparse static image mismatch`);
  if (!(m.zbase[m.appUnit] === common_zero_end && m.staticEnd === ZERO_END)) throw new Error(`app ${i}: zero data end moved`);
}

// Generated C has predictable function boundaries; count braces with literals removed.
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function functionBlock(text: string, name: string): { start: number; end: number; body: string } {
  const match = new RegExp("^(?:static )?(?:inline )?[\\w* ]+\\b" + escapeRe(name) + "\\([^;\\n]*\\) \\{", "m").exec(text);
  if (!match) throw new Error(`no generated function ${name}`);
  const start = match.index;
  const brace = text.indexOf("{", start);
  const tail = text.slice(brace);
  // Literals and comments masked to spaces, one per code point (python's re.sub over text[brace:]).
  const masked = tail.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (lit) => " ".repeat(Array.from(lit).length));
  const braceCp = Array.from(text.slice(0, brace)).length;
  let depth = 0;
  let cp = 0;
  for (const ch of masked) {
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        let i = 0;
        let n = 0;
        while (n < braceCp + cp + 1 && i < text.length) {
          i += (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1;
          n++;
        }
        return { start, end: i, body: text.slice(start, i) };
      }
    }
    cp++;
  }
  throw new Error(`unbalanced generated function ${name}`);
}
function editFunction(text: string, name: string, body: string): string {
  const { start, end } = functionBlock(text, name);
  return text.slice(0, start) + body + text.slice(end);
}
const DECLARATIONS = /^(?:jsval|i32|u32|u64|i64|f64|u8|u16) \w+(?: = \{[^\n]+\}| = [-0-9.e]+)?;/gm;
const declarations = (text: string) => [...text.matchAll(DECLARATIONS)].map((m) => m[0]);

const hooks = ["porf_invoke", "porf_coro_dispatch", "porf_coro_frame_bytes"];
// Alpha 24 (e92728e3) turned porf_invoke into three tables indexed by function (porf_invoke_slot[idx] is a slot,
// porf_invoke_fn[slot] the function, porf_invoke_shape[slot] the switch case) and one `case <shape>:` per call
// signature; before it was one `case <function index>:` per function. The case filters below read the number after
// `case` as a function index, which only holds for the old form, so the new one is split by its tables: null when
// this tree has the old form.
function invoke_tables(main: string): { slot: string[]; fn: string[]; shape: string[] } | null {
  const found: Record<string, string[]> = {};
  for (const n of ["slot", "fn", "shape"]) {
    const m = new RegExp("^(?:static )?(?:const )?[\\w*]+(?: const)? porf_invoke_" + n + "\\[\\] = \\{ ([^\\n]*) \\};$", "m").exec(main);
    if (!m) {
      if (Object.keys(found).length > 0) throw new Error(`porf_invoke_${n}: only some of the three tables`);
      return null;
    }
    found[n] = m[1].split(",").map((e) => e.trim());
  }
  return found as { slot: string[]; fn: string[]; shape: string[] };
}
// C ABI remains private and hash-pinned. No app C constructors are allowed in trusted output.
// SproutAppV1 v2 (layout contract 2) and SproutBases come from the shared producer helper in the vendored toolchain.
const abi_header = sproutAppAbiHeader(CCP, THUNK_PARAMS);
writeText(join(OUT, "sprout-app-abi.h"), abi_header);
const main0 = readText(join(OUT, "app-0/c/porf_main.c"));
const app_globals = new Set<string>(meta[0].globals.filter((g: any) => app_global(meta[0], g.name)).map((g: any) => g.name));
if (app_globals.size === 0) throw new Error("no app globals");
function tail_initializer(line: string, count: number, dummy: string): string {
  // The elements [common_count, count) of a generated `... = { a, b, ... };` table line; never empty.
  const items = line.slice(line.indexOf("{") + 1, line.lastIndexOf("}")).split(",").map((e) => e.trim());
  if (items.length !== count) throw new Error(`table has ${items.length} entries, expected ${count}`);
  const tail = items.slice(common_count);
  return "{ " + (tail.length ? tail : [dummy]).join(", ") + " }";
}
// Every app has separate data and GC root definitions, plus its variable-size dispatch suffix.
// Its tables and dispatch switches cover only its tail; the runtime's merged tables hold the prefix.
for (let i = 0; i < meta.length; i++) {
  const m = meta[i];
  const src = join(OUT, `app-${i}`);
  const main = readText(join(src, "c/porf_main.c"));
  const names = new Set<string>(m.globals.filter((g: any) => app_global(m, g.name)).map((g: any) => g.name));
  const app_units = Object.keys(m.fnBase).filter((u) => m.fnBase[u] >= common_count).sort();
  const appCount = m.funcs.length - common_count;
  const app_image = readFileSync(join(src, "metadata.json.bin"));
  const relocs: { at: number; unit: string; zero: boolean }[] = m.relocs;
  if (typeof m.zeroDataEnd !== "number" || !Array.isArray(relocs)) throw new Error(`app ${i}: metadata lacks zeroDataEnd/relocs: the compiler tree lacks the render relative-addressing patch (draft 0027)`);
  const zeroSize = m.zeroDataEnd - common_zero_end;
  if (!(zeroSize >= 0)) throw new Error(`app ${i}: zero data end ${m.zeroDataEnd} precedes common zero end ${common_zero_end}`);
  const parts: string[] = ['#include "sprout-app-abi.h"\nextern jsval porf_promise_settled(jsval,i32);\n'];
  // Existing declarations/prototypes at the start remain valid for common function calls.
  parts.push(main.slice(0, main.indexOf("static const u8 porf_data[]")).replaceAll('#include "porf.h"\n', ""));
  for (const line of declarations(main)) {
    const name = /\w+ (\w+)/.exec(line)![1];
    parts.push((names.has(name) ? line : "extern " + line.split(" = ")[0].replace(/;$/, "") + ";") + "\n");
  }
  for (const name of names) {
    if (!declarations(main).some((l) => new RegExp("^\\w+ " + escapeRe(name) + "\\b").test(l))) throw new Error(`app ${i}: ${name} not declared`);
  }
  for (const name of ["porf_fnflags", "porf_fnneeds_coro", "porf_fnlen"]) {
    const line = new RegExp("^const \\w+ " + name + "\\[\\] = [^\\n]+", "m").exec(main)![0];
    const typ = /^const (\w+) /.exec(line)![1];
    parts.push(`static const ${typ} app_tail_${name.slice(5)}[] = ` + tail_initializer(line, m.funcs.length, "0") + ";\n");
  }
  // App tail names are (offset from the runtime nameBase) + 1, 0 for empty; names shared with a common function get a private copy.
  const { blob: namesBlob, names: relativeNames } = relativeAppNames(app_image, common_name_end, m.imageEnd, m.fnNameOff, common_count);
  if (relativeNames.length !== appCount) throw new Error(`app ${i}: ${relativeNames.length} app names, ${appCount} app functions`);
  parts.push("static const u32 app_tail_fnname[] = { " + (relativeNames.join(", ") || "0") + " };\n");
  // The app module owns mutable per-unit base symbols for its own units (install() sets them from SproutBases).
  parts.push("static u32 app_fn_base;\n" + appBaseDefinitions(app_units));
  for (const name of ["porf_gc_mark_global_roots", "porf_gc_mark_global_raw_roots"]) {
    const body = functionBlock(main, name).body;
    const lines = body.split("\n");
    // Only app bindings live here. Common roots stay in the frozen runtime.
    const kept = lines.slice(1, -1).filter((l) => [...names].some((n) => new RegExp("\\b" + escapeRe(n) + "\\b").test(l)));
    parts.push(lines[0] + "\n" + kept.join("\n") + "\n}" + "\n");
  }
  for (let j = common_count; j < m.funcs.length; j++) {
    const name = `porf_thk_${j}`;
    if (new RegExp("^" + CC + "jsval " + name + "\\(", "m").test(main)) parts.push(functionBlock(main, name).body + "\n");
  }
  const table = new RegExp("^" + CC + "jsval \\(\\*const porf_thk\\[[^\\n]+", "m").exec(main)![0];
  const thunks = tail_initializer(table, m.funcs.length, "porf_thk_bad");
  if (!thunks.slice(2, -2).split(", ").every((e) => e === "porf_thk_slow" || e === "porf_thk_bad" || Number(e.slice("porf_thk_".length)) >= common_count)) throw new Error(`app ${i}: thunk tail`);
  parts.push(`extern ${CCP}jsval porf_thk_slow(${THUNK_PARAMS});\nextern ${CCP}jsval porf_thk_bad(${THUNK_PARAMS});\n`);
  parts.push("static SproutThunk const app_tail_thunks[] = " + thunks + ";\n");
  // Only app cases, renumbered to app-local offsets; the runtime consults the app for idx >= runtime common_count.
  for (const name of hooks) {
    const body = functionBlock(main, name).body;
    const tables = name === "porf_invoke" ? invoke_tables(main) : null;
    if (tables !== null) {
      // Alpha 24: the app owns the slots of its functions (slot 0 has no case, so the call falls through to the thunk), with
      // fn and shape compacted to the slots they use; every shape case stays. The common prefix must be the runtime's.
      const [slot, fn, shape] = [tables.slot, tables.fn, tables.shape];
      if (slot.length !== m.funcs.length) throw new Error(`app ${i}: ${slot.length} invoke slots, ${m.funcs.length} functions`);
      const common_slots = Math.max(0, ...slot.slice(0, common_count).map((s) => Number(s)));
      if (!slot.slice(common_count).every((s) => Number(s) === 0 || Number(s) > common_slots)) throw new Error(`app ${i}: invoke slot overlap`);
      // (build/a21/pack-compatibility-proof.ts runs this loop on admitted apps without a first variant: admission compared their common part.)
      const base = invoke_tables(main0);
      if (base !== null && !(slot.slice(0, common_count).join(",") === base.slot.slice(0, common_count).join(",") && fn.slice(0, common_slots + 1).join(",") === base.fn.slice(0, common_slots + 1).join(",") && shape.slice(0, common_slots + 1).join(",") === base.shape.slice(0, common_slots + 1).join(",")))
        throw new Error(`app ${i}: invoke tables moved in the common prefix`);
      const fn_tail = ["0"];
      const shape_tail = ["0"];
      const slot_tail: string[] = [];
      const remap = new Map<number, number>();
      for (const s0 of slot.slice(common_count)) {
        const s = Number(s0);
        if (s && !remap.has(s)) {
          remap.set(s, fn_tail.length);
          fn_tail.push(fn[s]);
          shape_tail.push(shape[s]);
        }
        slot_tail.push(String(remap.get(s) ?? 0));
      }
      parts.push("static const u16 app_invoke_slot[] = { " + (slot_tail.join(", ") || "0") + " };\nstatic void* const app_invoke_fn[] = { " + fn_tail.join(", ") + " };\nstatic const u16 app_invoke_shape[] = { " + shape_tail.join(", ") + " };\n");
    }
    parts.push(renumberAppHook(name, body, common_count, tables !== null) + "\n");
  }
  // App data can vary in length; the common address regions never move. The app copy starts at the runtime dataBase.
  const data_end = 1048576;
  const dataBlob = stripTrailingZeros(app_image.subarray(common_data_end - 16, data_end - 16));
  parts.push(`static const unsigned char segment0[] = "` + octal(dataBlob) + '";\n');
  parts.push(`static const unsigned char segment1[] = "` + octal(namesBlob) + '";\n');
  const appfile = join(src, "c", glob(join(src, "c"), /^worker\.js\..*\.c$/)[0]);
  const appinit = MOD_INIT.exec(readText(appfile))![1];
  const appUnitSet = new Set(app_units);
  parts.push(
    appRelocationExterns(relocs, appUnitSet) +
      "static void install(const SproutBases* b){app_fn_base=b->fnBase;" +
      appInstallBaselines(m, app_units, common_count, common_data_end, common_zero_end) +
      `memcpy(MEM+b->dataBase,segment0,${dataBlob.length}u);memcpy(MEM+b->nameBase,segment1,${namesBlob.length}u);` +
      `for(u32 k=0;k<${appCount}u;k++){*(u32*)(MEM+b->recordsBase+k*8u)=b->fnBase+k;*(u32*)(MEM+b->recordsBase+k*8u+4u)=0u;}` +
      appRelocationLines(relocs, m, appUnitSet, common_data_end, common_zero_end) +
      appinit +
      "();}\n",
  );
  parts.push(
    `__attribute__((visibility("default"))) const SproutAppV1* sprout_app_v1(void) {static const SproutAppV1 app={${SPROUT_APP_VERSION},sizeof(app),${SPROUT_APP_LAYOUT_CONTRACT},"${abi}",${appCount},${zeroSize},${dataBlob.length},${namesBlob.length},app_tail_fnflags,app_tail_fnneeds_coro,app_tail_fnlen,app_tail_fnname,app_tail_thunks,porf_invoke,porf_coro_dispatch,porf_coro_frame_bytes,porf_gc_mark_global_roots,porf_gc_mark_global_raw_roots,install};return &app;}\n`,
  );
  let text = parts.join("");
  // porf_thk stays the runtime's merged table: the app's switches fall through to it.
  for (const name of [...hooks, "porf_gc_mark_global_roots", "porf_gc_mark_global_raw_roots", "porf_fnflags", "porf_fnneeds_coro", "porf_fnlen", "porf_fnname", ...Array.from({ length: m.funcs.length - common_count }, (_, k) => `porf_thk_${common_count + k}`)]) {
    text = text.replace(new RegExp("\\b" + escapeRe(name) + "\\b", "g"), "app_" + name);
  }
  // The app's own switches fall through to the merged table; the bounds are its own count.
  text = text.replaceAll(`idx >= ${m.funcs.length}u`, `idx >= ${m.funcs.length}u`);
  writeText(join(src, "c/app-module.c"), text);
  copyFile(join(OUT, "sprout-app-abi.h"), join(src, "c/sprout-app-abi.h"));
}

// Runtime owns the common tables until a child selects an app. Its image contains no app code.
const runtime = join(OUT, "a");
copyTree(join(OUT, "app-0/c"), runtime);
for (const p of [...glob(runtime, /^worker\.js\..*\.c$/), ...glob(runtime, /^node_modules.*\.c$/)]) unlinkSync(join(runtime, p));
unlinkSync(join(runtime, "app-module.c"));
let main = main0.replaceAll('#include "porf.h"\n', "");
// Copy only common ranges. Reserved address-space holes cost no resident pages.
const image0 = readFileSync(join(OUT, "app-0/metadata.json.bin"));
const segments: string[] = [];
const copies: string[] = [];
let seg = 0;
for (const [lo, hi] of [[16, common_data_end], [1048576, 1048576 + common_count * 8], [TRAP_RECORD, TRAP_RECORD + 8], [2097152, common_name_end]]) {
  const blob = image0.subarray(lo - 16, hi - 16);
  segments.push(`static const unsigned char common_segment${seg}[] = "` + octal(blob) + '";\n');
  copies.push(`memcpy(MEM+${lo},common_segment${seg},${blob.length});`);
  seg++;
}
const data_start = main.indexOf("static const u8 porf_data[]");
const data_end = functionBlock(main, "porf_data_init").end;
main = main.slice(0, data_start) + segments.join("") + "static void porf_data_init(void){" + copies.join("") + "}\n" + main.slice(data_end);
for (const line of declarations(main)) {
  if (app_globals.has(/\w+ (\w+)/.exec(line)![1])) main = main.replaceAll(line, "");
}
for (const name of ["porf_gc_mark_global_roots", "porf_gc_mark_global_raw_roots"]) {
  let body = functionBlock(main, name).body;
  body = body.split("\n").filter((l) => ![...app_globals].some((gl) => new RegExp("\\b" + escapeRe(gl) + "\\b").test(l))).join("\n");
  body = body.slice(0, -1) + (name.endsWith("_roots") && !name.endsWith("raw_roots") ? " if(active_app) active_app->roots();\n}" : " if(active_app) active_app->raw_roots();\n}");
  main = editFunction(main, name, body);
}
// Common dispatcher bodies retain only common cases; app indices use the registered app hook.
const params: Record<string, string> = { porf_invoke: "idx,callee,env,thisv,newtv,argc,argv", porf_coro_dispatch: "call", porf_coro_frame_bytes: "idx" };
const index: Record<string, string> = { porf_invoke: "idx", porf_coro_dispatch: "call->idx", porf_coro_frame_bytes: "idx" };
const fields: Record<string, string> = { porf_invoke: "invoke", porf_coro_dispatch: "coro_dispatch", porf_coro_frame_bytes: "frame_bytes" };
for (const name of hooks) {
  let body = functionBlock(main, name).body;
  const tables = name === "porf_invoke" ? invoke_tables(main) : null;
  if (tables === null) {
    body = body.replace(/^    case (\d+):[^\n]*\n/gm, (mm, d) => (Number(d) >= common_count ? "" : mm));
  } else {
    // Alpha 24: the tables keep the common functions' slots and entries (no symbol of an app unit), and the switch keeps their shapes.
    const common_slots = Math.max(0, ...tables.slot.slice(0, common_count).map((s) => Number(s)));
    const common_shapes = Math.max(...tables.shape.slice(0, common_slots + 1).map((s) => Number(s)));
    const keep: Record<string, string[]> = { slot: tables.slot.slice(0, common_count), fn: tables.fn.slice(0, common_slots + 1), shape: tables.shape.slice(0, common_slots + 1) };
    for (const [n, items] of Object.entries(keep)) {
      main = main.replace(new RegExp("^((?:static )?(?:const )?[\\w*]+(?: const)? porf_invoke_" + n + "\\[\\] = \\{ )[^\\n]*( \\};)$", "m"), (mm, pre, post) => pre + items.join(", ") + post);
    }
    body = body.replace(/^    case (\d+):[^\n]*\n/gm, (mm, d) => (Number(d) > common_shapes ? "" : mm));
  }
  const brace = body.indexOf("{") + 1;
  main = editFunction(main, name, body.slice(0, brace) + `\n if(active_app && ${index[name]} >= ${common_count}u) return active_app->${fields[name]}(${params[name]});\n` + body.slice(brace));
}
for (let j = common_count; j < meta[0].funcs.length; j++) {
  const name = `porf_thk_${j}`;
  if (new RegExp("^" + CC + "jsval " + name + "\\(", "m").test(main)) main = editFunction(main, name, "");
  main = main.replace(new RegExp("\\b" + name + "\\b", "g"), "porf_thk_bad");
}
main = main.replace(new RegExp("^" + CC + "jsval \\(\\*const porf_thk\\[(\\d+)\\]\\)([^\\n]+)", "m"), (_mm, n2, rest) => `static ${CCP}jsval (*const initial_thunks[${n2}])${rest}\nSproutThunk const* porf_thk=initial_thunks;`);
for (const [name, typ] of [["porf_fnflags", "u8"], ["porf_fnneeds_coro", "u8"], ["porf_fnlen", "u16"], ["porf_fnname", "u32"]]) {
  main = main.replace(new RegExp("^const " + typ + " " + name + "\\[\\] = ([^\\n]+)", "m"), (_mm, init) => `static const ${typ} initial_${name}[] = ${init}\nconst ${typ}* ${name}=initial_${name};`);
}
// Bounds are variable after app registration (porf_invoke, porf_call0..4, porf_call_dynamic).
main = main.replaceAll(`idx >= ${meta[0].funcs.length}u`, "idx >= active_function_count");
// SproutAppV1 v2: the app module owns its units' mutable base symbols (install(const SproutBases*)); the runtime
// keeps only the common units' definitions, which app unit C resolves to at load.
for (const u of Object.keys(meta[0].fnBase).filter((unit) => meta[0].fnBase[unit] >= common_count)) {
  for (const kind of ["fnbase", "dbase", "zbase"]) {
    const re = new RegExp("^u32 porf_" + kind + "_" + escapeRe(u) + " = [^\\n]+\\n", "m");
    if (!re.test(main)) throw new Error(`runtime main has no u32 porf_${kind}_${u} definition: the render relative-addressing patch (draft 0027) is missing from the compiler tree`);
    main = main.replace(re, "");
  }
}
const body = functionBlock(main, "p_main__main").body;
const appinit0 = MOD_INIT.exec(readText(join(OUT, "app-0/c", glob(join(OUT, "app-0/c"), /^worker\.js\..*\.c$/)[0])))![1];
const call = "\t" + appinit0 + "();";
if (body.split(call).length !== 2) throw new Error("p_main__main: the app initializer call moved");
const initBody = body.slice(body.indexOf("{") + 1, body.lastIndexOf("}"));
const [common, tail] = initBody.split(call);
main = editFunction(main, "p_main__main", CCP + "void p_main__main(void){" + common + "}\nstatic void finish_app_init(void){" + tail + "}");
// The fork template (host serve mode: sprout_template_v1 prepared once, then forked per app) and
// the worker's initialization: load the app module named by SB_APP_MODULE, admit it on the ABI
// hash, switch the tables to it, install its static ranges and run its initializer. The bridge
// (src/a21/native-host-bridge.c) calls sb_worker_init_hook from SproutModuleV1.init.
// The template's collection before fork and the heap seal (porf_gc_seal_heap) follow
// with the alpha 21 GC hooks (work item 2); the idle collection runs here when the collector has one.
const SEAL = readText(join(OUT, "compiler/compiler/render.js")).includes("void porf_gc_seal_heap(void) {");
const seal_decl = SEAL ? "void porf_gc_seal_heap(void);\n" : "";
const seal_call = SEAL ? "porf_gc_seal_heap();" : "";
const random_state = ["state0", "state1"].filter((n2) => new RegExp("^u64 " + n2 + ";", "m").test(main));
const reseed = random_state.map((n2) => ` if(sb_os_random((unsigned char*)&${n2},sizeof(${n2})))abort();\n`).join("");
main += `
#include "native-host-abi.h"
${seal_decl}extern int sb_db_count;
extern jsval sb_warm_fn;
extern i32 sb_warm_failed;
extern int sb_os_random(unsigned char*,size_t);
extern int sb_template_ready;
extern void (*sb_worker_init_hook)(void);
void sb_data_init(void) { porf_data_init(); }
static void sb_worker_init(void) {
 const char* path=getenv("SB_APP_MODULE");if(!path)abort();
 void* handle=dlopen(path,RTLD_NOW|RTLD_LOCAL);if(!handle){fprintf(stderr,"app module: %s\\n",dlerror());abort();}
 const SproutAppV1*(*get)(void)=dlsym(handle,"sprout_app_v1");
 const SproutAppV1* app=get?get():NULL;
 if(!app || app->version!=${SPROUT_APP_VERSION} || app->layoutContract!=${SPROUT_APP_LAYOUT_CONTRACT} || app->size!=sizeof(*app) || strcmp(app->hash,"${abi}") || app->appCount>=65536u || app->dataSize>1048576u || app->zeroSize>=${ZERO_END}u || app->nameSize>=4194304u || ${common_count}u+app->appCount>=65536u || ${common_data_end}u+app->dataSize>1048576u || ${common_zero_end}u+app->zeroSize>=${ZERO_END}u || ${common_name_end}u+app->nameSize>=4194304u){fprintf(stderr,"app ABI rejected\\n");abort();}
 const SproutBases bases={${common_count}u,${common_data_end}u,${common_zero_end}u,${common_name_end}u,1048576u+${common_count}u*8u};
 active_app=app;active_function_count=bases.fnBase+app->appCount;
 // The app ships only its tail (appCount entries); it lands after the runtime common prefix in the merged tables.
 const unsigned n=app->appCount;
 memcpy(merged_fnflags+bases.fnBase,app->flags,n);memcpy(merged_fnneeds_coro+bases.fnBase,app->needs,n);memcpy(merged_fnlen+bases.fnBase,app->lengths,n*2);memcpy(merged_thunks+bases.fnBase,app->thunks,n*sizeof(SproutThunk));
 for(unsigned k=0;k<n;k++){const u32 rel=app->names[k];merged_fnname[bases.fnBase+k]=rel?bases.nameBase+(rel-1u):0u;}
${reseed} volatile int anchor=0;porf_c_stack_top=(void*)&anchor;
 app->install(&bases);finish_app_init();
 porf_c_stack_top=NULL;
 if(g___forkInitCount.val!=1)abort();
}
static int sb_prepare(void) {
 if(sb_template_ready)return -1;
 // node:process (anchored in the template) reads argv at its init: one stable entry, no environment.
 static char* argv[]={(char*)"/sproutd/native-host",(char*)"/sproutd/app.js",NULL};
 porf_init(2,argv);porf_data_init();volatile int anchor=0;porf_c_stack_top=(void*)&anchor;
 // The merged tables: the common prefix now, the forked worker's app tail in sb_worker_init.
 memcpy(merged_thunks,initial_thunks,${common_count}u*sizeof(SproutThunk));memcpy(merged_fnflags,initial_porf_fnflags,${common_count}u);memcpy(merged_fnneeds_coro,initial_porf_fnneeds_coro,${common_count}u);memcpy(merged_fnlen,initial_porf_fnlen,${common_count}u*2);memcpy(merged_fnname,initial_porf_fnname,${common_count}u*4);
 porf_thk=merged_thunks;porf_fnflags=merged_fnflags;porf_fnneeds_coro=merged_fnneeds_coro;porf_fnlen=merged_fnlen;porf_fnname=merged_fnname;
 p_main__main();
 if(sb_db_count || porf_promise_job_len || g___forkInitCount.val!=0 || g___forkHandler.type!=7)return -1;
 // The warm-up (build/a21/prelude-dispatch.js __sbTemplateWarm): the prelude's inline caches and shapes filled before the fork.
 if(sb_warm_fn.type!=0){jsbits none[1]={0};(void)porf_call_dynamic(sb_warm_fn,JV_UNDEFINED,JV_UNDEFINED,0,none);}
 if(sb_warm_failed || porf_promise_job_len){fprintf(stderr,"template warm-up failed\\n");return -1;}
 porf_gc_collect(0);${seal_call}
 porf_c_stack_top=NULL;
 sb_worker_init_hook=sb_worker_init;sb_template_ready=1;return 0;
}
const SproutTemplateV1* sprout_template_v1(void){static const SproutTemplateV1 api={1,sizeof(api),1,sb_prepare};return &api;}
`;
// Merged, writable, fixed-capacity tables (bss: untouched pages cost nothing): the common prefix is
// copied in once in sb_prepare, each worker copies its app's tail after it (sb_worker_init).
main =
  '#include "sprout-app-abi.h"\n#include <dlfcn.h>\nstatic const SproutAppV1* active_app;\nstatic unsigned active_function_count=' + meta[0].funcs.length + ';\n#define SB_FN_CAP 65536\n// the tail of each table (index ' + common_count + ' on) starts on a page: the tail copy of a worker touches one page per table\n#define SB_PAD(sz) ((4096u-((' + common_count + 'u*(sz))&4095u))&4095u)\nstatic SproutThunk merged_thunks_s[SB_FN_CAP+512] __attribute__((aligned(4096)));\nstatic u8 merged_fnflags_s[SB_FN_CAP+4096] __attribute__((aligned(4096))),merged_fnneeds_coro_s[SB_FN_CAP+4096] __attribute__((aligned(4096)));\nstatic u16 merged_fnlen_s[SB_FN_CAP+2048] __attribute__((aligned(4096)));\nstatic u32 merged_fnname_s[SB_FN_CAP+1024] __attribute__((aligned(4096)));\nstatic SproutThunk* const merged_thunks=merged_thunks_s+SB_PAD(sizeof(SproutThunk))/sizeof(SproutThunk);\nstatic u8* const merged_fnflags=merged_fnflags_s+SB_PAD(1);\nstatic u8* const merged_fnneeds_coro=merged_fnneeds_coro_s+SB_PAD(1);\nstatic u16* const merged_fnlen=merged_fnlen_s+SB_PAD(2)/2;\nstatic u32* const merged_fnname=merged_fnname_s+SB_PAD(4)/4;\n' +
  main;
writeText(join(runtime, "porf_main.c"), main);
copyFile(join(ROOT, "src/native-host-abi.h"), join(runtime, "native-host-abi.h"));
writeText(join(runtime, "source.js.txt"), entry);
// Arrays become pointers only in runtime/common compilation; app modules define none of the five
// (only their app_tail_* copies) and reach porf_thk through sprout-app-abi.h's pointer declaration.
for (const p of [join(runtime, "porf.h"), join(runtime, "sprout-app-abi.h")]) {
  let h = readText(p);
  for (const [name, typ] of [["porf_fnflags", "u8"], ["porf_fnneeds_coro", "u8"], ["porf_fnlen", "u16"], ["porf_fnname", "u32"]]) h = h.replaceAll(`extern const ${typ} ${name}[];`, `extern const ${typ}* ${name};`);
  writeText(p, h);
}
copyTree(runtime, join(OUT, "b"));
writeText(
  join(OUT, "manifest.json"),
  pyJson(
    {
      experimental: true,
      channel: CHANNEL,
      dynamicTemplate: true,
      compactIdle: false,
      abi,
      interfaceSha256,
      buildId,
      bunVersion,
      layoutContract: SPROUT_APP_LAYOUT_CONTRACT,
      commonFunctionCount: common_count,
      appFunctionCounts: meta.map((m) => m.funcs.length - common_count),
      commonDataEnd: common_data_end,
      commonZeroEnd: common_zero_end,
      zeroEnd: ZERO_END,
      randomState: random_state,
      scope: "Independently compiled trusted app modules matching a frozen common-runtime fingerprint. No native-code sandbox.",
    },
    2,
  ),
);
console.log(OUT);
