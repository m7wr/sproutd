// Compiler and shared-runtime base of the generation (bun build/build.ts OUT --porffor=alpha-28).
//   bun build/a21/base.ts OUT_DIR [alpha-28]
// 1. Copy the patched Porffor tree the toolchain ships (build/deps.ts porfforPatched: upstream alpha 28 with the
//    toolchain's patch series applied; nothing is patched here).
// 2. Compose the shared prelude: the preamble (host timers, compat declarations, rejection hook), the web classes
//    (build/a21/web-classes.js: Porffor alpha 19's fetch classes with the toolchain's class patches, kept as a file,
//    so Headers, Request, Response, Blob, File, URL and the text codecs behave exactly as on the live generation),
//    the runtime prelude (inputs/shared-prelude.js) and the dispatch shim.
// 3. Compile the two pinned template apps in the worker shape: app.js imports worker.js, which
//    imports the prelude first; no default export, so alpha 21's serve.js, uws and libuv are never
//    linked (porffor-alpha21-gates.md, Gate 1). The generation step derives the runtime ABI from
//    what the two have in common.
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { PORFFOR, ROOT, porfforPatched } from "../deps";
/** The one channel: the toolchain keeps one Porffor alpha at a time. */
export type A21LineChannel = "alpha-28";
export const A21_LINE_CHANNEL: A21LineChannel = "alpha-28";

const sha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
/** Every compile against the alpha 21 generation uses these (the template script and the admission scanner too). */
// --sb-allow-intrinsics: the template apps' worker.js holds the platform's own prelude (Porffor.c and the __Porffor_* helpers), which the
// patched compiler refuses in any module that is not the entry (packages patch 0017). It is the platform's own code, so the flag is
// right HERE; the scanner that compiles a tenant's program (scan-dynamic-compatibility.ts) never passes it.
export const A21_COMPILE_FLAGS = ["--sb-entry-file=/sproutd/app.js", "--sb-allow-intrinsics"];
function editOnce(file: string, from: string, to: string) {
  const text = readFileSync(file, "utf8");
  if (text.split(from).length !== 2) throw new Error(`${file}: anchor changed: ${from.slice(0, 60)}`);
  writeFileSync(file, text.replace(from, () => to));
}

/** Every vendored text file starts with a provenance header that ends with this line; the content follows it. */
const PROVENANCE_END = "// ---- end of provenance header ----\n";

/**
 * The web classes as the live generation compiles them: build/a21/web-classes.js after its provenance header (the
 * text alpha19WebClasses() used to build on every base build). Each class is assigned on globalThis, which binds
 * every free reference program-wide and keeps the runtime's own class out (P4).
 */
export function webClasses(file = join(resolve(import.meta.dir), "web-classes.js")): string {
  const text = readFileSync(file, "utf8");
  const at = text.indexOf(PROVENANCE_END);
  if (at < 0) throw new Error(`${file}: no provenance header end marker`);
  const src = text.slice(at + PROVENANCE_END.length);
  const names = [...src.matchAll(/^class ([A-Za-z]+)/gm)].map((m) => m[1]);
  const expected = ["Headers", "Blob", "File", "TextEncoder", "TextDecoder", "URL", "Request", "Response"];
  if (names.join(",") !== expected.join(",")) throw new Error(`${file}: classes are ${names.join(",")}`);
  return src;
}

/** The worker prelude every app and the generation compile against: preamble, web classes, runtime prelude, dispatch shim. */
export function workerPrelude(inputs = join(ROOT, "inputs"), here = resolve(import.meta.dir)): string {
  return (
    readFileSync(join(here, "prelude-preamble.js"), "utf8") +
    webClasses(join(here, "web-classes.js")) +
    readFileSync(join(inputs, "shared-prelude.js"), "utf8") +
    readFileSync(join(here, "prelude-dispatch.js"), "utf8")
  );
}

/** The worker-shaped sources for one template app: app.js imports worker.js, which holds the app. */
export function workerShape(code: string): { app: string; worker: string } {
  if (code.split("export default {").length !== 2) throw new Error("template app: expected one `export default {`");
  const worker = code.replace("export default {", "const __forkExport = {") + "\nglobalThis.__forkHandler = __forkExport;\n";
  return { app: 'import "./worker.js";\n', worker };
}

/** porf_main.c as a shared object's private unit: no main, and porf_data_init reachable from the bridge. */
export function prepareMainUnit(file: string) {
  const text = readFileSync(file, "utf8");
  if (text.includes("sb_data_init")) return;
  editOnce(file, "\nint main(int argc, char** argv) {\n", "\nint porf_gen_main(int argc, char** argv) {\n");
  writeFileSync(file, readFileSync(file, "utf8") + "\n// sproutd alpha 21: the bridge initializes the data image (porf_data_init is static)\nvoid sb_data_init(void) { porf_data_init(); }\n");
}

export async function buildBaseA21(out: string, channel: string = A21_LINE_CHANNEL): Promise<string> {
  if (existsSync(out)) throw new Error(`${out} exists`);
  if (channel !== A21_LINE_CHANNEL)
    throw new Error(`channel ${channel} is no longer supported: the toolchain keeps one Porffor alpha (${A21_LINE_CHANNEL})`);
  mkdirSync(out, { recursive: true });
  const compiler = join(out, "compiler");
  cpSync(await porfforPatched(), compiler, { recursive: true });

  const inputs = join(ROOT, "inputs");
  for (const f of ["shared-prelude.js", "transport.js.txt", "streams-expected.json"]) cpSync(join(inputs, f), join(out, f));
  const here = resolve(import.meta.dir);
  const prelude = workerPrelude(inputs, here);
  // What the generation and every app compile against (the runtime prelude alone stays in shared-prelude.js for sync checks).
  writeFileSync(join(out, "worker-prelude.js"), prelude);
  // The anchor the template appends (build/a21/prepare-dynamic-template.ts): its generated part follows this compiler.
  const anchor = Bun.spawnSync([process.execPath, join(here, "gen-anchor.ts"), compiler], { stdout: "pipe", stderr: "pipe" });
  if (anchor.exitCode !== 0) throw new Error(`gen-anchor failed:\n${anchor.stderr.toString()}`);
  writeFileSync(join(out, "anchor-generated.js"), anchor.stdout);
  cpSync(join(here, "anchor-ns.js"), join(out, "anchor-ns.js"));
  const variants: { name: string; sourceSha256: string; code: number }[] = [];
  for (const name of ["a", "b"]) {
    const code = readFileSync(join(inputs, `app-${name}.js`), "utf8");
    // One stable set of source paths, so common unit symbols compare exactly across the two.
    const shape = workerShape(code);
    writeFileSync(join(out, "shared-prelude.js"), prelude);
    writeFileSync(join(out, "worker.js"), shape.worker);
    writeFileSync(join(out, "app.js"), shape.app);
    const child = Bun.spawn([process.execPath, join(compiler, "runtime/index.js"), "c", join(out, "app.js"), "-o", join(out, name), ...A21_COMPILE_FLAGS], {
      cwd: out,
      stdout: Bun.file(join(out, `${name}.compile.log`)),
      stderr: Bun.file(join(out, `${name}.compile.err`)),
    });
    const status = await child.exited;
    variants.push({ name, sourceSha256: sha(code), code: status });
    if (status !== 0) throw new Error(readFileSync(join(out, `${name}.compile.err`), "utf8"));
    prepareMainUnit(join(out, name, "porf_main.c"));
    cpSync(join(out, "worker.js"), join(out, name, "source.js.txt"));
  }
  // The runtime prelude file stays inputs/shared-prelude.js (for sync-prelude checks).
  cpSync(join(inputs, "shared-prelude.js"), join(out, "shared-prelude.js"));
  writeFileSync(
    join(out, "manifest.json"),
    JSON.stringify(
      {
        purpose: `sproutd shared-runtime base on Porffor ${channel}: two template apps over the pinned prelude, worker shape`,
        channel,
        transport: "embedded",
        storageInit: "skip-for-fetch",
        porffor: PORFFOR.commit,
        porfforSeriesSha256: PORFFOR.seriesSha256,
        preludeSha256: sha(readFileSync(join(out, "shared-prelude.js"))),
        workerPreludeSha256: sha(prelude),
        variants,
        createdUTC: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  return out;
}

if (import.meta.main) console.log(await buildBaseA21(resolve(process.argv[2]), (process.argv[3] as A21LineChannel | undefined) ?? A21_LINE_CHANNEL));
