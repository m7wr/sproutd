// Compile one app into a module for a generation:
//   bun build/a21/compile-app.ts GENERATION PROJECT_DIR|GENERATED.js OUT.so [--name NAME] [--work DIR]
//
// The input is what `sproutboat build --standalone` generates for a project
// (.sproutboat/porffor-units/linux-x86_64-embedded-release/sprout.generated.js); a project
// directory is looked up there. The app is compiled against the generation's frozen
// runtime, its common code is checked against the runtime's ABI, and only then is
// OUT.so linked. Exit 0 with OUT.so, or 1 with the reason: compile_failed, compile_timeout (the compiler hit SPROUTD_COMPAT_TIMEOUT_S, default 30 s per job), or abi_rejected
// and the parts of the runtime the app would have changed, or import_rejected and the symbols the app binds outside
// the generation's app ABI (design 069 F3).
// --work DIR: where the scratch tree goes (default out/ in this checkout); nothing is written elsewhere but OUT.so and the admission cache ($SPROUTD_CACHE).
// A warm admission cache hit (including a thinned tree from a slim scan) is enough to pack and link without compiling again.
// The Porffor compiler runs on the Bun that SPROUTD_BUN names, else the one on PATH.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { cpus, homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { ROOT } from "../deps";
import { AppImportError, packAdmitted, scanPrograms } from "../../vendor/toolchain/a21/compile/index";
// Alpha 21 generation: the same flow with build/a21/'s scanner, packer and linker.

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args.splice(i, 2)[1]; };
const name = flag("--name");
const workArg = flag("--work");
const [generationArg, inputArg, outArg] = args;
if (!generationArg || !inputArg || !outArg) {
  console.error("usage: bun build/a21/compile-app.ts GENERATION PROJECT_DIR|GENERATED.js OUT.so [--name NAME] [--work DIR]");
  process.exit(2);
}
const generation = resolve(generationArg), out = resolve(outArg);
let generated = resolve(inputArg);
if (!existsSync(generated)) { console.error(`no such project or file: ${generated}`); process.exit(2); }
if (statSync(generated).isDirectory()) generated = join(generated, ".sproutboat/porffor-units/linux-x86_64-embedded-release/sprout.generated.js");
if (!existsSync(generated)) {
  console.error(`no generated source at ${generated}: run \`sproutboat build --standalone\` in the project first`);
  process.exit(2);
}
for (const f of ["manifest.json", "app-0/metadata.json", "native-host/module-a.so"])
  if (!existsSync(join(generation, f))) { console.error(`${generation} is not a built generation (missing ${f})`); process.exit(2); }

const workRoot = resolve(workArg ?? join(ROOT, "out"));
mkdirSync(workRoot, { recursive: true });
const cleanup: string[] = [];
const envNumber = (variable: string) => { const n = Number(process.env[variable]); return n > 0 ? n : undefined; };
// Returns the exit code; process.exit inside try would skip the cleanup below.
async function compile(): Promise<number> {
  // 1. Compile against the frozen runtime and compare its common code with the ABI.
  const stamp = `${Date.now()}-${process.pid}`;
  const scan = join(workRoot, `compatibility-proof-${stamp}`);
  cleanup.push(scan);
  const { rows } = await scanPrograms({
    frozen: generation,
    specs: [{ id: 0, family: name ?? basename(resolve(inputArg)), generated }],
    outDir: scan,
    bun: process.env.SPROUTD_BUN || "bun",
    cwd: ROOT,
    jobs: 1,
    slim: false,
    useCache: true,
    cacheRoot: process.env.SPROUTD_CACHE || join(homedir(), ".cache/sproutd"),
    failFast: false,
    allowRejected: new Set(),
    // The scan's own default, 30 s per job at its default of four jobs.
    timeoutSeconds: envNumber("SPROUTD_COMPAT_TIMEOUT_S") ?? 30 * Math.max(1, Math.min(4, cpus().length || 1)),
    compileRamMb: envNumber("SPROUTD_COMPILE_RAM_MB"),
    environment: process.env,
  });
  const row = rows[0]!;
  if (row.status !== "admitted") {
    const log = join(scan, "app-0/compile.log");
    const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n").map((l) => l.trim()).filter(Boolean) : [];
    // The compiler's error message, not its stack: lines naming an error, else the last few.
    const errors = lines.filter((l) => /error/i.test(l) && !l.startsWith("at "));
    // The message first (`error: X is not available in the shared generation`), then the source lines around it.
    const named = errors.filter((l) => /^(error|\w*Error)\b/i.test(l));
    const tail = (errors.length ? [...named, ...errors.filter((l) => !named.includes(l))] : lines).slice(0, 4);
    // A timeout is load, not the program: its own status and a reason, so nothing downstream mistakes it for a compiler error.
    const reason = row.status === "compile_timeout" && typeof row.reason === "string" ? row.reason : undefined;
    console.log(JSON.stringify({ status: row.status, reason, changed: row.changed, units: row.changedUnits, globals: row.changedGlobals, bun: row.bunMismatch, compiler: reason ? [reason] : tail, log }, null, 2));
    cleanup.pop();  // keep the compile output for diagnosis
    return 1;
  }
  // 2. Generate the app module source (the generation's runtime is not copied: the link reads its manifest only), 3. link it against the runtime.
  // F3: an app whose units bind outside the app ABI is refused here, as a verdict (import_rejected), not a crash.
  const packDir = join(workRoot, `compatibility-native-${stamp}`);
  let pack: string;
  try {
    pack = packAdmitted({ frozen: generation, scanDir: scan, outDir: packDir, full: false, resume: false });
  } catch (error) {
    if (!(error instanceof AppImportError)) throw error;
    cleanup.push(packDir);
    console.log(JSON.stringify({ status: "import_rejected", abi: error.abi, imports: error.refusals }, null, 2));
    return 1;
  }
  cleanup.push(pack);
  const link = Bun.spawnSync([process.execPath, join(ROOT, "build/a21/build-dynamic-apps.ts"), pack], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  if (link.exitCode !== 0) throw new Error(`link failed:\n${link.stderr.toString().slice(-2000)}`);
  copyFileSync(join(pack, "native-host/app-0.so"), out);
  const abi = JSON.parse(readFileSync(join(generation, "manifest.json"), "utf8")).abi as string;
  console.log(JSON.stringify({ status: "admitted", out, abi, bytes: statSync(out).size, compileMs: row.compileMs }, null, 2));
  return 0;
}
let code = 1;
try { code = await compile(); } catch (error) { console.error(String(error)); }
finally { for (const dir of cleanup) rmSync(dir, { recursive: true, force: true }); }
process.exit(code);
