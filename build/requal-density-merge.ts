#!/usr/bin/env bun
// Merge per-shard `test/bench-distinct.ts prepare` outputs into one density payload.
//   bun build/requal-density-merge.ts OUT_DIR NATIVE_HOST_DIR PREP_DIR...
//
// Each PREP_DIR is a shard's prepared payload (programs.json, workers/, native/app-*.so). Shards are
// given in deterministic order (sorted corpus order); programs are renumbered from 0 and the runtime
// binaries are copied from NATIVE_HOST_DIR (the candidate generation's native-host directory).
// Only app modules, worker handlers and programs.json are needed from the shards: the density gate
// runs sproutd-cgroup trials against the candidate's runtime and the candidate's or base's modules.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const args = process.argv.slice(2);
if (args.length < 3) {
  console.error("usage: bun build/requal-density-merge.ts OUT_DIR NATIVE_HOST_DIR PREP_DIR...");
  process.exit(2);
}
const out = resolve(args[0]!);
const nativeHost = resolve(args[1]!);
const prepDirs = args.slice(2).map((p) => resolve(p));
type PrepProgram = { id: number | string; family: string; expected: string; index?: number };
type ProgramsFile = { candidate?: string; abi?: string; programs: PrepProgram[] };

const merged: PrepProgram[] = [];
rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "native"), { recursive: true });
mkdirSync(join(out, "workers"), { recursive: true });
let abi: string | undefined;
let candidate: string | undefined;
for (const dir of prepDirs) {
  const file = join(dir, "programs.json");
  if (!existsSync(file)) throw new Error(`missing ${file}`);
  const data = JSON.parse(readFileSync(file, "utf8")) as ProgramsFile;
  if (!Array.isArray(data.programs) || data.programs.length === 0) throw new Error(`${file}: no programs`);
  abi ??= data.abi;
  candidate ??= data.candidate;
  for (const program of data.programs) {
    const oldIndex = program.index;
    if (typeof oldIndex !== "number") throw new Error(`${file}: program ${program.id} has no index`);
    const newIndex = merged.length;
    const app = join(dir, "native", `app-${oldIndex}.so`);
    const worker = join(dir, "workers", `worker-${oldIndex}.js`);
    if (!existsSync(app)) throw new Error(`missing ${app}`);
    if (!existsSync(worker)) throw new Error(`missing ${worker}`);
    copyFileSync(app, join(out, "native", `app-${newIndex}.so`));
    copyFileSync(worker, join(out, "workers", `worker-${newIndex}.js`));
    merged.push({ index: newIndex, id: program.id, family: program.family, expected: program.expected });
  }
}
const runtime = ["native-host", "module-a.so", "libsprout-native.so"];
for (const name of runtime) {
  const src = join(nativeHost, name);
  if (!existsSync(src)) throw new Error(`missing ${src}`);
  const dest = join(out, "native", name);
  copyFileSync(src, dest);
  chmodSync(dest, name === "native-host" ? 0o755 : 0o644);
}
// Deterministic metadata: candidate points at the merged directory, not at a shard's temporary path.
writeFileSync(join(out, "programs.json"), JSON.stringify({ candidate: basename(out), abi: abi ?? null, programs: merged }, null, 2));
const summary = {
  out,
  programs: merged.length,
  ids: merged.length ? [merged[0]!.id, merged[merged.length - 1]!.id] : [],
  abi: abi ?? null,
  candidate: candidate ?? null,
  native: readdirSync(join(out, "native")).sort(),
};
console.log(JSON.stringify(summary));
