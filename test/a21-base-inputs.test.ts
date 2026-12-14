// The inputs of the template base that are files now, not derivations: the web classes (build/a21/web-classes.js),
// the worker prelude composed from them, the vendored toolchain sources the host build applies to uWebSockets, and
// the patched Porffor pin read from the vendored manifest. Cheap: no compile, no network.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { webClasses, workerPrelude } from "../build/a21/base";
import { PORFFOR, PORFFOR_MANIFEST, ROOT, porfforPatched } from "../build/deps";

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const json = (file: string) => JSON.parse(readFileSync(join(ROOT, file), "utf8"));

test("the web classes are byte for byte what alpha19WebClasses() built before alpha 19 left the toolchain", () => {
  expect(sha(webClasses())).toBe(json("build/a21/web-classes.json").contentSha256);
});

test("the worker prelude (preamble + web classes + runtime prelude + dispatch) is unchanged", () => {
  expect(sha(workerPrelude())).toBe(json("build/a21/web-classes.json").workerPreludeSha256);
});

test("the vendored uWebSockets patches are the ones the toolchain's sources.json records", () => {
  const dir = join(ROOT, "vendor/toolchain/a21/standalone-server");
  const sources = JSON.parse(readFileSync(join(dir, "sources.json"), "utf8"));
  expect(sources.uWebSockets.commit).toBe("360c276d609d59af56ae6932adb95154ace9f15f");
  expect(sources.uWebSockets.patches.length).toBe(3);
  for (const patch of sources.uWebSockets.patches) expect(sha(readFileSync(join(dir, patch.file), "utf8"))).toBe(patch.sha256);
});

test("the patched Porffor pin is the alpha 26 manifest the toolchain vendors", () => {
  expect(PORFFOR.channel).toBe("alpha-26");
  expect(PORFFOR.commit).toBe("8037e56d2b5cdb42cc57625a32766e49b63ce90b");
  expect(PORFFOR.sha256).toBe(PORFFOR_MANIFEST.tarball.sha256);
  expect(PORFFOR.seriesSha256).toMatch(/^[0-9a-f]{64}$/);
});

test("the patched Porffor tarball downloads from the public packages repo at a pinned commit", () => {
  expect(PORFFOR.url).toBe(
    "https://raw.githubusercontent.com/sproutboat/packages/ccadb535393c194a2444513e2ad6d3ba1bee4889/packages/toolchain/vendor/porffor-patched.tar.gz",
  );
});

const seeded = PORFFOR.seeds.some((seed) => existsSync(seed));
test.skipIf(!seeded)("the patched tree unpacks as is: the compiler, and nothing to patch", async () => {
  const dir = await porfforPatched();
  for (const file of ["runtime/index.js", "compiler/render.js", "compiler/builtins_precompiled.js"]) expect(existsSync(join(dir, file))).toBe(true);
  expect(readFileSync(join(dir, "compiler/render.js"), "utf8")).toContain("porf_gc_set_limit");
});

// The template's web classes are a hand-kept subset of the CLI standalone build's (vendor/toolchain/a21/standalone-server/web-classes.js,
// the packages copy), so a fix made in one can miss the other (F6: Headers iterators reached packages #302 but not here). Headers is the
// class both must keep byte for byte; a change in one copy fails here until the other has it.
test("the Headers class is the same text in the template's web classes and the vendored standalone copy", () => {
  const MARKER = "// ---- end of provenance header ----\n";
  const headers = (text: string) => {
    const body = text.slice(text.indexOf(MARKER) + MARKER.length);
    return body.slice(body.indexOf("class Headers {"), body.indexOf("\nclass Blob {"));
  };
  const vendored = readFileSync(join(ROOT, "vendor/toolchain/a21/standalone-server/web-classes.js"), "utf8");
  const mine = headers(readFileSync(join(ROOT, "build/a21/web-classes.js"), "utf8"));
  expect(mine).toContain("class Headers {");
  expect(mine).toBe(headers(vendored));
});
