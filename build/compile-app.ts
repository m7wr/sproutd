// Compile one app into a module for a generation:
//   bun build/compile-app.ts GENERATION PROJECT_DIR|GENERATED.js OUT.so [--name NAME]
//
// The input is what `sproutboat build --standalone` generates for a project
// (.sproutboat/porffor-units/linux-x86_64-embedded-release/sprout.generated.js); a project
// directory is looked up there. The app is compiled against the generation's frozen
// runtime, its common code is checked against the runtime's ABI, and only then is
// OUT.so linked. Exit 0 with OUT.so, or 1 with the reason: compile_failed, compile_timeout (the compiler hit SPROUTD_COMPAT_TIMEOUT_S, default 30 s per job), or abi_rejected
// and the parts of the runtime the app would have changed.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args.splice(i, 2)[1]; };
const name = flag("--name");
const [generationArg, inputArg, outArg] = args;
if (!generationArg || !inputArg || !outArg) {
  console.error("usage: bun build/compile-app.ts GENERATION PROJECT_DIR|GENERATED.js OUT.so [--name NAME]");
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
// A generation of the alpha 21 line (alpha 21 and alpha 22: manifest.json "channel"; the alpha 19 one has
// none) is compiled by build/a21/compile-app.ts, with the same arguments.
if (["alpha-21", "alpha-22", "alpha-23", "alpha-24", "alpha-25", "alpha-26", "alpha-28"].includes(JSON.parse(readFileSync(join(generation, "manifest.json"), "utf8")).channel))
  process.exit(Bun.spawnSync([process.execPath, join(import.meta.dir, "a21/compile-app.ts"), ...process.argv.slice(2)], { stdio: ["inherit", "inherit", "inherit"] }).exitCode ?? 1);

// Any other generation (the alpha 19 one, no "channel") is no longer compiled here: its scan, pack and linker were
// Python and the old link, and this tree keeps only the alpha 21 line. Same refusal as build/build.ts and the qualification run.
console.error(`${generation}: not an alpha 21 line generation (manifest.json has no supported "channel"); compile it from an older sproutd commit`);
process.exit(2);
