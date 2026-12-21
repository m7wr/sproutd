// The compile kit: the packer's file set (build/kit.ts), the kit's refusals and
// the contract's exit codes (kit/compile.ts). Run on Linux or macOS:
//   bun test test/kit.test.ts
//
// No generation is built here (that is the release's job, and it needs Zig): the
// packer's file list is checked against a synthetic generation tree, and the
// kit's decisions and refusals against a fake kit and a wrangler file.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PORFFOR_PACKAGES_COMMIT, ROOT } from "../build/deps";
import { SPROUT_APP_LAYOUT_CONTRACT } from "../vendor/toolchain/a21/compile/sprout-app-abi";
import { DRIVER_FILES, FORBIDDEN, RUNTIME_WRAP, expectedFileFor, kitName, pack, generationFile, generationFiles, buildPathsIn, normaliseBuildDetail } from "../build/kit";
import {
  CompileRefusal,
  buildInfo,
  checkKit,
  kitTarget,
  contentType,
  bundleApp,
  generatedSource,
  applyCompatFloor,
  assetsDigest,
  outsideAssetDirs,
  lastJson,
  linkEnv,
  inputsText,
  normaliseImports,
  outsideInputs,
  readProject,
  runtimeBindings,
  stripJsonc,
  walkAssets,
  writeLayout,
} from "../kit/compile";

// The asset budget's functions are reached as a namespace so a tree without them fails per test, not at load.
import * as kit from "../kit/compile";

const scratch = () => mkdtempSync(join(tmpdir(), "sproutd-kit-test-"));
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
// A generation's app ABI is the sha256 of its app-0/app-abi.json (design 069): the fixtures carry a small stand-in.
const APP_ABI_TEXT = '{"format":1}\n';
const APP_ABI = sha256(APP_ABI_TEXT);

function write(path: string, body: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
}

/** A wrangler file in a directory of its own, with a stub entry. */
function project(config: Record<string, unknown>, body = "export default { fetch() { return new Response('ok'); } };\n") {
  const dir = scratch();
  writeFileSync(join(dir, "src.js"), body);
  const file = join(dir, "wrangler.jsonc");
  writeFileSync(file, JSON.stringify({ name: "demo", main: "src.js", compatibility_date: "2026-12-01", ...config }, null, 2));
  return { dir, file };
}

const refusal = (fn: () => unknown): CompileRefusal => {
  try {
    fn();
  } catch (error) {
    if (error instanceof CompileRefusal) return error;
    throw error;
  }
  throw new Error("expected a refusal");
};

describe("JSONC the wrangler file is written in", () => {
  test("comments and trailing commas are read; a // or a ,} inside a string is text", () => {
    const text = `{
      // a line comment
      "name": "demo", /* a block comment */
      "main": "src.js",
      "url": "https://example.com/a//b", // not a comment inside the string
      "end": "x,}",
      "list": ["a", "b",],
      "after": { "k": 1 }, // a comment between a trailing comma and the brace
    }`;
    expect(JSON.parse(stripJsonc(text))).toEqual({
      name: "demo",
      main: "src.js",
      url: "https://example.com/a//b",
      end: "x,}",
      list: ["a", "b"],
      after: { k: 1 },
    });
  });
});

describe("what the kit refuses, with the field it is about", () => {
  test("a product the daemon has no engine for", () => {
    const { file } = project({ workflows: [{ name: "w", binding: "W", class_name: "W" }] });
    const error = refusal(() => readProject(file));
    expect(error.refusals.map((r) => r.field)).toEqual(["workflows"]);
    expect(error.refusals[0]!.reason).toMatch(/no engine/);
  });

  test("a misspelt field is not ignored", () => {
    const { file } = project({ kv_namespace: [{ binding: "KV" }] });
    expect(refusal(() => readProject(file)).refusals[0]!.field).toBe("kv_namespace");
  });

  test("a Durable Object class in another script", () => {
    const { file } = project({ durable_objects: { bindings: [{ name: "ROOM", class_name: "Room", script_name: "elsewhere" }] } });
    expect(refusal(() => readProject(file)).refusals[0]!.field).toBe("durable_objects");
  });

  test("a missing compatibility_date and a missing main", () => {
    // A missing date is not a refusal any more: the CLI's floor fills it in (the test below).
    const dir = scratch();
    writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify({ name: "demo" }));
    const fields = refusal(() => readProject(join(dir, "wrangler.jsonc"))).refusals.map((r) => r.field);
    expect(fields).toEqual(["main"]);
  });

  test("a malformed compatibility_date is still refused", () => {
    const { file } = project({ compatibility_date: "November" });
    expect(refusal(() => readProject(file)).refusals[0]!.field).toBe("compatibility_date");
  });

  test("the CLI's date rule: an older or missing date is raised to the floor and said on stderr, a later one is kept", () => {
    const floor = "2026-11-22";
    const read = (config: Record<string, unknown>) => {
      const dir = scratch();
      write(join(dir, "src.js"), "export default {};\n");
      writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify({ name: "demo", main: "src.js", ...config }));
      return readProject(join(dir, "wrangler.jsonc"));
    };

    const olderNotes: string[] = [];
    const older = applyCompatFloor(read({ compatibility_date: "2026-11-17" }), floor, (line) => olderNotes.push(line), "wrangler.jsonc");
    expect(older.compatibilityDate).toBe(floor);
    // The CLI's wording (sproutboat-cli src/main.ts describeDate).
    expect(olderNotes).toEqual([
      "wrangler.jsonc: compat: 2026-11-17 is Cloudflare's date: the build uses 2026-11-22, so handlers get (request, env, ctx) as on Workers",
    ]);

    const missingNotes: string[] = [];
    const missing = applyCompatFloor(read({}), floor, (line) => missingNotes.push(line), "wrangler.jsonc");
    expect(missing.compatibilityDate).toBe(floor);
    // The CLI's wording (src/wrangler-config.ts note()).
    expect(missingNotes).toEqual([
      "wrangler.jsonc: compatibility_date: not set: using 2026-11-22 (Wrangler also picks a date for you)",
    ]);

    const quiet: string[] = [];
    expect(applyCompatFloor(read({ compatibility_date: "2026-12-01" }), floor, (line) => quiet.push(line)).compatibilityDate).toBe("2026-12-01");
    expect(applyCompatFloor(read({ compatibility_date: floor }), floor, (line) => quiet.push(line)).compatibilityDate).toBe(floor);
    expect(quiet).toEqual([]);
  });

});

describe("wrangler.toml: the same config as wrangler.jsonc", () => {
  // The same app written both ways. TOML has no null and writes a list of objects as arrays of tables.
  const JSONC = `{
    // the app
    "name": "demo",
    "main": "src.js",
    "compatibility_date": "2026-12-01",
    "compatibility_flags": ["nodejs_compat"],
    "workers_dev": false,
    "routes": ["example.com/*", { "pattern": "api.example.com/*", "zone_name": "example.com" }],
    "limits": { "cpu_ms": 50 },
    "vars": { "GREETING": "hello", "COUNT": 3, "FLAG": true, "NESTED": { "a": [1, 2] } },
    "kv_namespaces": [{ "binding": "KV", "id": "abc" }],
    "d1_databases": [{ "binding": "DB", "database_name": "d", "database_id": "def" }],
    "r2_buckets": [{ "binding": "BUCKET", "bucket_name": "b" }],
    "queues": { "producers": [{ "binding": "Q", "queue": "jobs" }] },
    "durable_objects": { "bindings": [{ "name": "COUNTERS", "class_name": "Counter" }] },
    "migrations": [{ "tag": "v1", "new_classes": ["Counter"] }],
    "services": [{ "binding": "OTHER", "service": "other" }],
    "triggers": { "crons": ["*/5 * * * *"] },
    "assets": { "directory": "./public", "binding": "ASSETS" },
  }`;
  const TOML = `# the app
name = "demo"
main = "src.js"
compatibility_date = "2026-12-01"
compatibility_flags = ["nodejs_compat"]
workers_dev = false
routes = [ "example.com/*", { pattern = "api.example.com/*", zone_name = "example.com" } ]

[limits]
cpu_ms = 50

[vars]
GREETING = "hello"
COUNT = 3
FLAG = true
NESTED = { a = [1, 2] }

[[kv_namespaces]]
binding = "KV"
id = "abc"

[[d1_databases]]
binding = "DB"
database_name = "d"
database_id = "def"

[[r2_buckets]]
binding = "BUCKET"
bucket_name = "b"

[[queues.producers]]
binding = "Q"
queue = "jobs"

[[durable_objects.bindings]]
name = "COUNTERS"
class_name = "Counter"

[[migrations]]
tag = "v1"
new_classes = ["Counter"]

[[services]]
binding = "OTHER"
service = "other"

[triggers]
crons = ["*/5 * * * *"]

[assets]
directory = "./public"
binding = "ASSETS"
`;
  const pair = (json: string, toml: string) => {
    const dir = scratch();
    write(join(dir, "src.js"), "export default {};\n");
    write(join(dir, "public/index.html"), "<p>hi</p>");
    writeFileSync(join(dir, "wrangler.jsonc"), json);
    writeFileSync(join(dir, "wrangler.toml"), toml);
    return { dir, jsonc: join(dir, "wrangler.jsonc"), toml: join(dir, "wrangler.toml") };
  };

  test("a wrangler.toml and a wrangler.jsonc of the same app give the same project", () => {
    const { jsonc, toml } = pair(JSONC, TOML);
    const a = readProject(jsonc);
    const b = readProject(toml);
    expect(b.config).toEqual(a.config);
    expect(b.name).toBe(a.name);
    expect(b.main).toBe(a.main);
    expect(b.compatibilityDate).toBe(a.compatibilityDate);
    expect(b.bindings).toEqual(a.bindings);
    expect(b.baked).toEqual(a.baked);
    expect(b.env).toEqual(a.env);
    expect(runtimeBindings(b)).toEqual(runtimeBindings(a));
  });

  test("what is written out for the daemon is JSON that reads back to the same config", () => {
    const { toml } = pair(JSONC, TOML);
    const b = readProject(toml);
    expect(JSON.parse(stripJsonc(b.text))).toEqual(readProject(pair(JSONC, TOML).jsonc).config);
  });

  test("the same refusals: an unknown field, a product with no engine, a malformed date", () => {
    const refusals = (extra: string) => {
      const { toml } = pair("{}", `name = "demo"\nmain = "src.js"\n${extra}`);
      return refusal(() => readProject(toml)).refusals;
    };
    expect(refusals('kv_namespace = []\n').map((r) => r.field)).toEqual(["kv_namespace"]);
    expect(refusals('[[workflows]]\nname = "w"\nbinding = "W"\nclass_name = "W"\n').map((r) => r.field)).toEqual(["workflows"]);
    expect(refusals('compatibility_date = "November"\n').map((r) => r.field)).toEqual(["compatibility_date"]);
    // The same reasons as the JSON file gets.
    const { file } = project({ kv_namespace: [{ binding: "KV" }] });
    expect(refusals('kv_namespace = []\n')[0]!.reason).toBe(refusal(() => readProject(file)).refusals[0]!.reason);
  });

  test("a missing main and name are refused as in a JSON file; the date floor applies and names the TOML file", () => {
    const { toml } = pair("{}", 'compatibility_date = "2025-05-01"\n');
    expect(refusal(() => readProject(toml)).refusals.map((r) => r.field)).toEqual(["name", "main"]);
    const ok = pair("{}", 'name = "demo"\nmain = "src.js"\ncompatibility_date = "2025-05-01"\n');
    const notes: string[] = [];
    expect(applyCompatFloor(readProject(ok.toml), "2026-11-22", (line) => notes.push(line), "wrangler.toml").compatibilityDate).toBe("2026-11-22");
    expect(notes).toEqual([
      "wrangler.toml: compat: 2025-05-01 is Cloudflare's date: the build uses 2026-11-22, so handlers get (request, env, ctx) as on Workers",
    ]);
  });

  test("malformed TOML is refused with the file and the parser's reason", () => {
    const { toml } = pair("{}", 'name = "demo"\nmain = \n');
    const error = refusal(() => readProject(toml));
    expect(error.refusals[0]!.field).toBe("wrangler");
    expect(error.refusals[0]!.reason).toStartWith(`${toml} is not valid TOML: `);
    expect(error.refusals[0]!.reason).toContain("Missing value");
    for (const bad of ["[vars\nA = 1\n", 'name = "a"\nname = "b"\n', 'name = "unterminated\n']) {
      const e = refusal(() => readProject(pair("{}", bad).toml));
      expect(e.refusals[0]!.reason).toContain("is not valid TOML");
    }
  });

  test("a TOML date value is refused where JSON could not hold it, with the key", () => {
    const { toml } = pair("{}", 'name = "demo"\nmain = "src.js"\ncompatibility_date = 2026-12-01\n');
    const error = refusal(() => readProject(toml));
    expect(error.refusals[0]!.reason).toContain("`compatibility_date` is a TOML date or time value");
    expect(error.refusals[0]!.reason).toContain('compatibility_date = "2024-05-01"');
  });
});

describe("the module's bindings, as sproutd serve reads them", () => {
  test("string vars are read at serve time, everything else is baked; each binding keeps its name", () => {
    const { file } = project({
      vars: { GREETING: "hello", COUNT: 3, FLAGS: { a: true } },
      kv_namespaces: [{ binding: "KV", id: "kv_1" }],
      d1_databases: [{ binding: "DB", database_id: "d1_1" }],
      r2_buckets: [{ binding: "BUCKET" }],
      queues: { producers: [{ binding: "JOBS", queue: "jobs" }], consumers: [{ queue: "jobs" }] },
      durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
      services: [{ binding: "OTHER", service: "other" }],
      secrets: { required: ["API_KEY"] },
      triggers: { crons: ["* * * * *"] },
    });
    const p = readProject(file);
    expect(p.env).toEqual(["GREETING"]);
    expect(p.baked).toEqual({ COUNT: 3, FLAGS: { a: true } });
    expect(p.bindings.kv).toEqual(["KV"]);
    expect(p.bindings.d1).toEqual(["DB"]);
    expect(p.bindings.r2).toEqual(["BUCKET"]);
    expect(p.bindings.queues).toEqual(["JOBS"]);
    expect(p.bindings.do).toEqual([{ binding: "COUNTER", className: "Counter" }]);
    expect(p.bindings.services).toEqual([{ binding: "OTHER", service: "other" }]);
    // String vars travel with the secrets: the runtime fetches both at serve time.
    expect(p.bindings.secrets).toEqual(["API_KEY", "GREETING"]);
    expect(p.bindings.crons).toEqual(["* * * * *"]);
    const info = buildInfo(p);
    expect(info.schema).toBe(1);
    expect(info.bindings.durableObjects).toEqual(["COUNTER"]);
    expect(info.bindings.secrets).toEqual(["API_KEY", "GREETING"]);
    expect(info.vars).toEqual({ env: ["GREETING"], baked: { COUNT: 3, FLAGS: { a: true } } });
  });
});

describe("the runtime pipeline the kit compiles with", () => {
  test("the bindings object is the CLI's shape: names, queue configuration, baked vars, resource ids", () => {
    const { file } = project({
      vars: { GREETING: "hello", COUNT: 3 },
      kv_namespaces: [{ binding: "KV", id: "kv_1" }],
      d1_databases: [{ binding: "DB", database_id: "d1_1" }],
      r2_buckets: [{ binding: "BUCKET", bucket_name: "bucket" }],
      queues: { producers: [{ binding: "JOBS", queue: "jobs" }], consumers: [{ queue: "jobs" }] },
      durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
      secrets: { required: ["API_KEY"] },
    });
    const p = readProject(file);
    const b = runtimeBindings(p) as Record<string, unknown>;
    expect(b.kv).toEqual(["KV"]);
    expect(b.secrets).toEqual(["API_KEY", "GREETING"]);
    expect(b.queueConfig).toEqual([{ binding: "JOBS", queue: "jobs" }]);
    expect(b.vars).toEqual({ COUNT: 3 });
    expect(b.resources).toEqual({
      KV: { kind: "kv", id: "kv_1" },
      DB: { kind: "d1", id: "d1_1" },
      BUCKET: { kind: "r2", id: "bucket" },
    });
    expect(b.do).toEqual([{ binding: "COUNTER", className: "Counter" }]);
  });

  test("the wrapper is called as the CLI calls it: the generation's prelude, embedded transport, subtle auto", () => {
    const { file } = project({});
    const p = readProject(file);
    const calls: unknown[][] = [];
    const wrap = (...args: unknown[]) => {
      calls.push(args);
      return "WRAPPED\n";
    };
    expect(generatedSource(p, "BUNDLE", "PRELUDE", undefined, wrap as never)).toBe("WRAPPED\n");
    expect(calls).toHaveLength(1);
    const [bundle, prelude, vars, bindings, port, compat, name, assets, transport, versionMetadata, subtle] = calls[0]!;
    expect(bundle).toBe("BUNDLE");
    expect(prelude).toBe("PRELUDE");
    expect(vars).toEqual({});
    expect((bindings as Record<string, unknown>).kv).toEqual([]);
    expect(port).toBeUndefined();
    expect(compat).toBe("2026-12-01");
    expect(name).toBe("demo");
    expect(assets).toBeUndefined();
    expect(transport).toBe("embedded");
    expect(versionMetadata).toBeUndefined();
    expect(subtle).toBe("auto");
  });

  test("a bundle the runtime refuses is a refusal with the reason, not a crash", () => {
    const { file } = project({});
    const p = readProject(file);
    const wrap = () => {
      throw new Error("handler must default-export an object with a fetch(request), scheduled() or queue() method, or a WorkerEntrypoint class");
    };
    const error = refusal(() => generatedSource(p, "BUNDLE", "PRELUDE", undefined, wrap as never));
    expect(error.refusals[0]!.field).toBe("main");
    expect(error.refusals[0]!.reason).toMatch(/default-export/);
  });

  test("the link runs split, as the CLI's compileModule runs it, unless the environment says otherwise", () => {
    const GB = 1024 ** 3;
    expect(linkEnv({}, 8, 16 * GB)).toEqual({ SPROUTD_LINK_SPLIT_KB: "1024", SPROUTD_LINK_JOBS: "8" });
    // A small box gets fewer jobs: 400 MB a job, never zero.
    expect(linkEnv({}, 8, 1.2 * GB)).toEqual({ SPROUTD_LINK_SPLIT_KB: "1024", SPROUTD_LINK_JOBS: "3" });
    expect(linkEnv({}, 8, 100 * 1024 * 1024)).toEqual({ SPROUTD_LINK_SPLIT_KB: "1024", SPROUTD_LINK_JOBS: "1" });
    // An explicit value wins, including 0 (one translation unit).
    expect(linkEnv({ SPROUTD_LINK_SPLIT_KB: "0" }, 8, 16 * GB)).toEqual({ SPROUTD_LINK_JOBS: "8" });
    expect(linkEnv({ SPROUTD_LINK_JOBS: "3" }, 8, 16 * GB)).toEqual({ SPROUTD_LINK_SPLIT_KB: "1024" });
    expect(linkEnv({ SPROUTD_LINK_SPLIT_KB: "0", SPROUTD_LINK_JOBS: "1" }, 8, 16 * GB)).toEqual({});
  });

  test("the compile driver's verdict is read from its indented output", () => {
    const output = 'noise\n{\n  "status": "admitted",\n  "out": "/x/module.so",\n  "abi": "ab",\n  "bytes": 1,\n  "compileMs": 2\n}\n';
    expect(lastJson(output)).toEqual({ status: "admitted", out: "/x/module.so", abi: "ab", bytes: 1, compileMs: 2 });
    expect(lastJson("nothing here\n")).toBeUndefined();
  });

  test("the bundler is the CLI's: the app entry, its directory and the compatibility date go in", async () => {
    const dir = scratch();
    write(
      join(dir, "worker.js"),
      'import { DurableObject } from "cloudflare:workers";\nimport { readFileSync } from "node:fs";\nexport class Room extends DurableObject {}\nexport default { fetch() { return new Response(typeof readFileSync); } };\n',
    );
    writeFileSync(join(dir, "wrangler.jsonc"), JSON.stringify({ name: "rooms", main: "worker.js", compatibility_date: "2026-11-17" }));
    const p = readProject(join(dir, "wrangler.jsonc"));
    const calls: unknown[][] = [];
    const bundler = async (...args: unknown[]) => {
      calls.push(args);
      return { code: '// banner\nimport{a}from"cloudflare:workers";import"node:fs";const z=1;' };
    };
    const bundle = await bundleApp(p, bundler as never, dir);
    expect(calls[0]).toEqual([p.main, dir, { compatibilityDate: "2026-11-17" }]);
    // The runtime's wrapper hoists imports by line: the bundle comes back one import per line.
    expect(bundle.code).toBe('// banner\nimport {a}from"cloudflare:workers";\nimport "node:fs";\nconst z=1;');
    // A bundler that does not report its inputs (an older one) reports none.
    expect(bundle.inputs).toEqual([]);
  });

  test("the files the bundler read are passed on", async () => {
    const { file } = project({});
    const p = readProject(file);
    const bundler = async () => ({ code: "const z=1;", inputs: ["/a/b.js", "/a/c.js"] });
    expect((await bundleApp(p, bundler as never, "x")).inputs).toEqual(["/a/b.js", "/a/c.js"]);
  });

  test("a bundle the CLI refuses is a refusal with the reason", async () => {
    const { file } = project({});
    const p = readProject(file);
    const bundler = async () => {
      throw new Error("could not bundle src.js:\n  Could not resolve: ./missing.js");
    };
    let error: CompileRefusal | undefined;
    try {
      await bundleApp(p, bundler as never, "x");
    } catch (caught) {
      if (!(caught instanceof CompileRefusal)) throw caught;
      error = caught;
    }
    expect(error?.refusals[0]!.field).toBe("main");
    expect(error?.refusals[0]!.reason).toMatch(/Could not resolve/);
  });

  test("a minifier's imports get the space and the line the runtime's hoisting reads", () => {
    const minified = '// banner\nimport{a as b}from"x";import"node:string_decoder";const z=1;';
    expect(normaliseImports(minified)).toBe('// banner\nimport {a as b}from"x";\nimport "node:string_decoder";\nconst z=1;');
    expect(normaliseImports('import x from "y";\nconst a = 1;\n')).toBe('import x from "y";\nconst a = 1;\n');
  });
});

describe("the kit checks its own files", () => {
  function fakeKit() {
    const root = scratch();
    write(join(root, "compile"), "#!/usr/bin/env bun\n");
    write(join(root, "build/a21/compile-app.ts"), "export {};\n");
    write(join(root, "generation/app-0/interface.json"), '{"format":1}\n');
    write(join(root, "generation/app-0/app-abi.json"), APP_ABI_TEXT);
    write(join(root, "generation/manifest.json"), JSON.stringify({ abi: APP_ABI, interfaceSha256: sha256(readFileSync(join(root, "generation/app-0/interface.json"))) }) + "\n");
    write(join(root, "generation/app-0/shared-prelude.js"), "// prelude\n");
    write(join(root, "runtime/wrap.ts"), "export function wrapNativeFetchHandler() { return \"\"; }\n");
    write(join(root, "runtime/bundle.ts"), "export async function bundleHandler() { return { code: \"\" }; }\n");
    write(join(root, "runtime/compat.ts"), "export const WORKERS_COMPAT_FLOOR = \"2026-11-22\";\n");
    write(join(root, "runtime/node-shims.ts"), "export const NODE_SHIMS = {};\n");
    write(join(root, "runtime/PROVENANCE.md"), "runtime\n");
    const files: Record<string, string> = {};
    for (const rel of ["compile", "runtime/wrap.ts", "runtime/bundle.ts", "runtime/node-shims.ts", "runtime/compat.ts", "runtime/PROVENANCE.md", "build/a21/compile-app.ts", "generation/manifest.json", "generation/app-0/interface.json", "generation/app-0/app-abi.json", "generation/app-0/shared-prelude.js"]) files[rel] = sha256(readFileSync(join(root, rel)));
    write(
      join(root, "manifest.json"),
      JSON.stringify({ version: "2026.12.22", abi: APP_ABI, interfaceSha256: files["generation/app-0/interface.json"], generationDigests: { abi: APP_ABI }, runtime: "bun>=1.3", hostTargets: ["linux-x64"], files }),
    );
    return root;
  }

  test("an untouched kit passes", () => {
    const manifest = checkKit(fakeKit());
    expect(manifest.version).toBe("2026.12.22");
  });

  test("the optional design 069 provenance fields (buildId, layoutContract, compileIdentity) are validated and carried", () => {
    const root = fakeKit();
    const m = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
    const provenance = { buildId: "b".repeat(64), layoutContract: 2, compileIdentity: "c".repeat(64) };
    write(join(root, "manifest.json"), JSON.stringify({ ...m, ...provenance }));
    expect(checkKit(root)).toMatchObject(provenance);
    for (const [bad, reason] of [
      [{ buildId: "not-a-sha" }, /buildId is not a SHA-256/],
      [{ buildId: "B".repeat(64) }, /buildId is not a SHA-256/],
      [{ layoutContract: "" }, /layoutContract is not a positive integer/],
      [{ layoutContract: "2" }, /layoutContract is not a positive integer/],
      [{ layoutContract: 0 }, /layoutContract is not a positive integer/],
      [{ layoutContract: 2.5 }, /layoutContract is not a positive integer/],
      [{ compileIdentity: "xyz" }, /compileIdentity is not a SHA-256/],
    ] as const) {
      const r = fakeKit();
      const base = JSON.parse(readFileSync(join(r, "manifest.json"), "utf8"));
      write(join(r, "manifest.json"), JSON.stringify({ ...base, ...bad }));
      const error = refusal(() => checkKit(r));
      expect(error.refusals[0]!.field).toBe("kit");
      expect(error.refusals[0]!.reason).toMatch(reason);
    }
  });

  test("a generation manifest whose app abi or buildId disagrees with the kit manifest is refused", () => {
    const root = fakeKit();
    const m = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
    const other = '{"abi":"' + "b".repeat(64) + '"}\n';
    write(join(root, "generation/manifest.json"), other);
    m.files["generation/manifest.json"] = sha256(other);
    write(join(root, "manifest.json"), JSON.stringify(m));
    expect(refusal(() => checkKit(root)).refusals[0]!.reason).toMatch(/generation\/manifest\.json is for app abi bbbbbbbb/);
    const r2 = fakeKit();
    const m2 = JSON.parse(readFileSync(join(r2, "manifest.json"), "utf8"));
    const gen = '{"abi":"' + APP_ABI + '","buildId":"' + "d".repeat(64) + '"}\n';
    write(join(r2, "generation/manifest.json"), gen);
    m2.files["generation/manifest.json"] = sha256(gen);
    write(join(r2, "manifest.json"), JSON.stringify({ ...m2, buildId: "b".repeat(64) }));
    expect(refusal(() => checkKit(r2)).refusals[0]!.reason).toMatch(/buildId does not match the kit manifest/);
  });

  test("a later release of the same day (YYYY.MM.DD.N) passes; .0, leading zeros and letters are refused", () => {
    for (const version of ["2026.12.22.1", "2026.12.22.12", "2026.12.22.1000"]) {
      const root = fakeKit();
      const m = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
      write(join(root, "manifest.json"), JSON.stringify({ ...m, version }));
      expect(checkKit(root).version).toBe(version);
    }
    for (const version of ["2026.12.22.0", "2026.12.22.01", "2026.12.22.x", "2026.12.22.1.2"]) {
      const root = fakeKit();
      const m = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
      write(join(root, "manifest.json"), JSON.stringify({ ...m, version }));
      expect(refusal(() => checkKit(root)).refusals[0]!.reason).toMatch(/not a date version/);
    }
  });

  test("a release candidate (YYYY.MM.DD[.N]-rc.K) passes; -rc.0, -rc.01, -rc, -RC.1, -rc.1.2 and -beta.1 are refused", () => {
    for (const version of ["2026.12.10-rc.1", "2026.12.10.2-rc.12", "2026.12.10.1-rc.1000"]) {
      const root = fakeKit();
      const m = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
      write(join(root, "manifest.json"), JSON.stringify({ ...m, version }));
      expect(checkKit(root).version).toBe(version);
    }
    for (const version of ["2026.12.10-rc.0", "2026.12.10-rc.01", "2026.12.10-rc", "2026.12.10-rc.", "2026.12.10-RC.1", "2026.12.10-rc.1.2", "2026.12.10-beta.1", "2026.12.10.0-rc.1", "2026.12.10-rc.1-rc.2", "-rc.1"]) {
      const root = fakeKit();
      const m = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
      write(join(root, "manifest.json"), JSON.stringify({ ...m, version }));
      expect(refusal(() => checkKit(root)).refusals[0]!.reason).toMatch(/not a date version/);
    }
  });

  test("the packer takes the same versions (the check comes before it reads the generation)", async () => {
    const message = async (version: string) => {
      try {
        await pack({ generation: join(scratch(), "no-generation"), version });
      } catch (error) {
        return String(error);
      }
      return "";
    };
    for (const version of ["2026.12.10", "2026.12.10.1", "2026.12.10-rc.1", "2026.12.10.2-rc.12"]) expect(await message(version)).not.toMatch(/not a date version/);
    for (const version of ["2026.12.10-rc.0", "2026.12.10-rc.01", "2026.12.10-rc", "2026.12.10-RC.1", "2026.12.10-rc.1.2", "2026.12.10-beta.1"]) expect(await message(version)).toMatch(/not a date version/);
  });

  test("a changed file is refused", () => {
    const root = fakeKit();
    write(join(root, "compile"), "#!/usr/bin/env bun\n// edited\n");
    const error = refusal(() => checkKit(root));
    expect(error.refusals[0]!.field).toBe("kit");
    expect(error.refusals[0]!.reason).toMatch(/compile: sha256/);
  });

  test("a missing file is refused", () => {
    const root = fakeKit();
    rmSync(join(root, "generation/manifest.json"));
    expect(refusal(() => checkKit(root)).refusals[0]!.reason).toMatch(/generation\/manifest.json: missing/);
  });

  test("a kit interface that disagrees with its interfaceSha256 is refused", () => {
    const root = fakeKit();
    write(join(root, "generation/app-0/interface.json"), '{"format":1,"changed":true}\n');
    const error = refusal(() => checkKit(root));
    expect(error.refusals[0]!.field).toBe("kit");
    expect(error.refusals[0]!.reason).toMatch(/generation\/app-0\/interface\.json/);
  });

  test("a kit whose app-abi.json is not its app ABI is refused, even when the file list was rewritten to match", () => {
    const root = fakeKit();
    const edited = '{"format":1,"changed":true}\n';
    write(join(root, "generation/app-0/app-abi.json"), edited);
    const m = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
    m.files["generation/app-0/app-abi.json"] = sha256(edited);
    write(join(root, "manifest.json"), JSON.stringify(m));
    expect(refusal(() => checkKit(root)).refusals[0]!.reason).toMatch(/generation\/app-0\/app-abi\.json: sha256 .*, manifest abi/);
  });

  test("the generation manifest the template writes (design 069 fields) passes checkKit", () => {
    const root = fakeKit();
    const gen = JSON.parse(readFileSync(join(root, "generation/manifest.json"), "utf8"));
    const buildId = "e".repeat(64);
    write(join(root, "generation/manifest.json"), JSON.stringify({ ...gen, buildId, bunVersion: "1.5.0", layoutContract: SPROUT_APP_LAYOUT_CONTRACT }) + "\n");
    const m = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
    m.files["generation/manifest.json"] = sha256(readFileSync(join(root, "generation/manifest.json")));
    write(join(root, "manifest.json"), JSON.stringify({ ...m, buildId, layoutContract: SPROUT_APP_LAYOUT_CONTRACT }));
    expect(checkKit(root)).toMatchObject({ abi: APP_ABI, buildId, layoutContract: SPROUT_APP_LAYOUT_CONTRACT });
  });
});

describe("the packer's file set", () => {
  function fakeGeneration() {
    const root = scratch();
    // Required, read, and carried.
    for (const rel of [
      "manifest.json",
      "app-0/interface.json",
      "app-0/app-abi.json",
      "app-0/metadata.json",
      "app-0/metadata.json.bin",
      "app-0/worker.js",
      "app-0/shared-prelude.js",
      "app-0/c/porf.h",
      "compiler/compiler/render.js",
      "compiler/runtime/index.js",
      "native-host/manifest.json",
      "native-host/module-a.so",
    ])
      write(join(root, rel), "x\n");
    // Not read to compile, never in a kit.
    write(join(root, "native-host/native-host"), "x\n");
    write(join(root, "native-host/libsprout-native.so"), "x\n");
    write(join(root, "compiler/bench/bench.js"), "x\n");
    write(join(root, "compiler/test262/test.js"), "x\n");
    write(join(root, "app-1/metadata.json"), "x\n");
    write(join(root, "a/whatever.js"), "x\n");
    return root;
  }

  test("the generation's compile set is carried, the daemon and the rest are not", () => {
    const files = generationFiles(fakeGeneration());
    expect(files).toContain("app-0/interface.json");
    expect(files).toContain("app-0/app-abi.json");
    expect(files).toContain("app-0/metadata.json.bin");
    expect(files).toContain("app-0/c/porf.h");
    expect(files).toContain("compiler/compiler/render.js");
    expect(files).toContain("compiler/runtime/index.js");
    expect(files).toContain("native-host/manifest.json");
    expect(files).toContain("native-host/module-a.so");
    expect(files).not.toContain("native-host/native-host");
    expect(files).not.toContain("native-host/libsprout-native.so");
    expect(files.some((rel) => rel.startsWith("compiler/bench/") || rel.startsWith("compiler/test262/"))).toBe(false);
    expect(files.some((rel) => rel.startsWith("app-1/") || rel === "a/whatever.js")).toBe(false);
    for (const rel of files) for (const forbidden of FORBIDDEN) expect(rel === forbidden || rel.startsWith(`${forbidden}/`)).toBe(false);
  });

  test("a generation with a missing piece is not packed", () => {
    const root = fakeGeneration();
    rmSync(join(root, "app-0/c/porf.h"));
    expect(() => generationFiles(root)).toThrow(/porf\.h is missing/);
  });

  test("the forbidden paths are never part of the compile set", () => {
    for (const rel of ["native-host/native-host", "native-host/module-b.so", "native-host/libsprout-native.so", "src/sandbox-hardened.h", "deploy/x", "benchmarks/x", "prototype/x", "history/x", "app-0/c/porf.h"])
      expect(generationFile(rel)).toBe(rel === "app-0/c/porf.h");
  });
});

describe("the driver files the kit carries", () => {
  // Every relative module the compile driver loads must be in DRIVER_FILES, or a kit made from this tree dies at
  // startup with `Cannot find module`. The set is derived from the source: the entry's static imports and
  // re-exports, followed transitively inside the compile folder.
  const COMPILE_DIR = "vendor/toolchain/a21/compile";
  const specifiers = (text: string) =>
    [...text.matchAll(/(?:^|[\s;}])(?:import|export)\b[^"'`;]*?\bfrom\s*["'](\.{1,2}\/[^"']+)["']|(?:^|[\s;])import\s*["'](\.{1,2}\/[^"']+)["']|\bimport\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)].map((m) => (m[1] ?? m[2] ?? m[3])!);
  const reachable = (entry: string): string[] => {
    const seen = new Set<string>();
    const walk = (rel: string) => {
      if (seen.has(rel)) return;
      seen.add(rel);
      for (const spec of specifiers(readFileSync(join(ROOT, rel), "utf8"))) {
        const target = join(dirname(rel), spec);
        if (!target.startsWith(`${COMPILE_DIR}/`)) continue;
        const file = [target, `${target}.ts`, `${target}/index.ts`].find((candidate) => existsSync(join(ROOT, candidate)) && statSync(join(ROOT, candidate)).isFile());
        if (file === undefined) throw new Error(`${rel} imports ${spec}, which is not a file`);
        walk(file);
      }
    };
    walk(entry);
    return [...seen].sort();
  };

  test("the walk finds the modules the index re-exports", () => {
    const modules = reachable(`${COMPILE_DIR}/index.ts`);
    for (const name of ["app-abi", "c-text", "common-identity", "pack", "python-json", "scan", "sprout-app-abi"]) expect(modules).toContain(`${COMPILE_DIR}/${name}.ts`);
  });

  test("every module the compile index reaches is in DRIVER_FILES", () => {
    const missing = reachable(`${COMPILE_DIR}/index.ts`).filter((rel) => !DRIVER_FILES.includes(rel));
    expect(missing).toEqual([]);
  });

  test("every DRIVER_FILES entry exists in the repo and is listed once", () => {
    for (const rel of DRIVER_FILES) expect(existsSync(join(ROOT, rel))).toBe(true);
    expect(new Set(DRIVER_FILES).size).toBe(DRIVER_FILES.length);
  });
});

describe("static assets", () => {
  test("the walk keys are /-rooted and typed; dotfiles and _headers are config", () => {
    const dir = scratch();
    write(join(dir, "index.html"), "<h1>hi</h1>");
    write(join(dir, "sub/app.js"), "export const x = 1;\n");
    write(join(dir, "_headers"), "/*\n  x: y\n");
    write(join(dir, ".hidden"), "x");
    const files = walkAssets(dir);
    expect(Object.keys(files).sort()).toEqual(["/index.html", "/sub/app.js"]);
    expect(files["/index.html"]!.type).toBe("text/html; charset=utf-8");
    expect(files["/sub/app.js"]!.type).toBe("text/javascript; charset=utf-8");
    expect(contentType("x.unknown")).toBe("application/octet-stream");
  });

  // The budget is 1,048,576 - 65,536 - commonDataEnd - ownBytes, with commonDataEnd read from the generation the kit carries.
  const assetProject = (bytes: number) => {
    const { dir, file } = project({ assets: { directory: "public", binding: "ASSETS" } });
    write(join(dir, "public/big.bin"), "x".repeat(bytes));
    return { project: readProject(file), dir };
  };
  /** The old rule: a fixed 131,072 for the shared runtime, whatever the generation. */
  const OLD_BUDGET = 1_048_576 - 65_536 - 131_072;

  test("500,000 bytes on a generation whose common data ends at 651,360: refused with the room, though the old fixed rule passed it", () => {
    const { project: p, dir } = assetProject(500_000);
    const own = 1_000;
    expect(500_000 + "/big.bin".length + 88 <= OLD_BUDGET - own).toBe(true);
    const error = refusal(() => kit.planAssets(p, dir, own, 651_360));
    expect(error.refusals[0]!.field).toBe("assets.directory");
    expect(error.refusals[0]!.reason).toContain("(1 files, 500,096 bytes as static data) do not fit in the module: 169,416 bytes over its budget of 330,680");
    expect(error.refusals[0]!.reason).toContain("leaves 397,216 bytes of the 1,048,576-byte static region after the shared runtime's 651,360");
    expect(error.refusals[0]!.reason).toContain("Largest files: /big.bin 500,000");
  });

  test("300,000 bytes on the same generation is planned", () => {
    const { project: p, dir } = assetProject(300_000);
    const plan = kit.planAssets(p, dir, 1_000, 651_360);
    expect(plan?.stats).toEqual({ count: 1, bakedBytes: 300_096, largest: [{ path: "/big.bin", size: 300_000 }] });
  });

  test("the edge is the derived budget: room fits, one byte more is refused, and a smaller common data end gives more room", () => {
    const own = 2_000;
    const edge = 1_048_576 - 65_536 - 651_360 - own; // 331,680 - 2,000
    const fits = assetProject(edge - "/big.bin".length - 88);
    expect(kit.planAssets(fits.project, fits.dir, own, 651_360)?.stats.bakedBytes).toBe(edge);
    const over = assetProject(edge - "/big.bin".length - 88 + 1);
    expect(refusal(() => kit.planAssets(over.project, over.dir, own, 651_360)).refusals[0]!.reason).toContain("1 bytes over its budget of 329,680");
    expect(kit.planAssets(over.project, over.dir, own, 522_448)).toBeDefined();
  });

  test("a generation that does not state commonDataEnd gets no pre-check and no guessed constant", () => {
    const { project: p, dir } = assetProject(1_000_000);
    expect(kit.planAssets(p, dir, 1_000, undefined)?.stats.count).toBe(1);
  });

  test("the compiler's static data refusal names the assets and the room, only for an app with baked assets", () => {
    const stats = { count: 3, bakedBytes: 500_271, largest: [{ path: "/big.bin", size: 480_000 }, { path: "/a.js", size: 12_000 }] };
    const lines = "error: static data exceeds module ABI region\n339 |   if (off >= 1048576) throw new Error('static data exceeds module ABI region');";
    const error = kit.staticDataRefusal(lines, stats, 651_360, "65e6d887" + "0".repeat(56))!;
    expect(error.refusals).toEqual([
      {
        field: "assets.directory",
        reason:
          "the assets (3 files, 500,271 bytes as static data) do not fit in the module for generation 65e6d887: the compiler refused the module's static data. This generation leaves 397,216 bytes of the 1,048,576-byte static region after the shared runtime's 651,360, and the app's own code and strings use part of what is left. Largest files: /big.bin 480,000, /a.js 12,000. Serve fewer files, or do not bind them (the frontend still serves the directory)",
      },
    ]);
    expect(error.refusals[0]!.reason).not.toMatch(/—/);
    expect(kit.staticDataRefusal(lines, undefined, 651_360, "x")).toBeUndefined();
    expect(kit.staticDataRefusal("error: something else", stats, 651_360, "x")).toBeUndefined();
    expect(kit.staticDataRefusal(lines, stats, undefined, "x")!.refusals[0]!.reason).toContain("The static region is 1,048,576 bytes and the shared runtime uses part of it");
  });
});

describe("the kit's packages pin", () => {
  test("the runtime pipeline comes from the packages commit build/deps.ts pins for the generation", () => {
    // One pin, not two: the kit's wrap.ts and the generation's shared prelude are built from the same commit.
    expect(RUNTIME_WRAP.url).toContain(`/sproutboat/packages/${PORFFOR_PACKAGES_COMMIT}/`);
    expect(RUNTIME_WRAP.url).toMatch(/^https:\/\/raw\.githubusercontent\.com\/sproutboat\/packages\/[0-9a-f]{40}\//);
  });

  test("build/kit.ts keeps no packages commit of its own", () => {
    // A literal commit beside a sproutboat/packages URL is how the pin went stale last time (review 190, H1).
    const source = readFileSync(join(import.meta.dir, "../build/kit.ts"), "utf8");
    expect([...source.matchAll(/sproutboat\/packages\/([0-9a-f]{40})/g)].map((m) => m[1])).toEqual([]);
  });
});

describe("what the packer takes out of a generation", () => {
  const generation = "/home/runner/work/sproutd/sproutd/out/ci/generation";

  test("absolute build paths and createdUTC do not survive into a packed file", () => {
    const before = JSON.stringify({ createdUTC: "2026-12-08T01:02:03.000Z", sources: { "native-host.cpp": `${generation}/src/native-host.cpp` } });
    const after = normaliseBuildDetail(before, generation);
    expect(after).toContain('"createdUTC":"1970-01-01T00:00:00.000Z"');
    expect(after).toContain("<generation>/src/native-host.cpp");
    expect(buildPathsIn(after)).toEqual([]);
    expect(JSON.parse(after).createdUTC).toBe("1970-01-01T00:00:00.000Z");
  });

  test("a home directory left in the text is reported, and the pack refuses it", () => {
    expect(buildPathsIn(`{"zig":"/home/runner/.cache/sproutd/zig"}`)).toEqual(["/home/runner/.cache/sproutd/zig"]);
    expect(buildPathsIn("no paths here")).toEqual([]);
  });
});

describe("the compile's exit codes", () => {
  /** A kit just real enough to pass checkKit, so the refusal under test is the one the CLI reports. */
  function runnableKit(options: { commonDataEnd?: unknown; compileApp?: string } = {}) {
    const root = scratch();
    const source = readFileSync(join(import.meta.dir, "../kit/compile.ts"));
    writeFileSync(join(root, "compile"), source);
    write(join(root, "build/a21/compile-app.ts"), options.compileApp ?? "export {};\n");
    write(join(root, "generation/app-0/interface.json"), '{"format":1}\n');
    write(join(root, "generation/app-0/app-abi.json"), APP_ABI_TEXT);
    write(
      join(root, "generation/manifest.json"),
      JSON.stringify({ abi: APP_ABI, interfaceSha256: sha256(readFileSync(join(root, "generation/app-0/interface.json"))), ...("commonDataEnd" in options ? { commonDataEnd: options.commonDataEnd } : {}) }) + "\n",
    );
    write(join(root, "generation/app-0/shared-prelude.js"), "// prelude\n");
    write(join(root, "runtime/wrap.ts"), "export function wrapNativeFetchHandler() { return \"\"; }\n");
    write(join(root, "runtime/bundle.ts"), "export async function bundleHandler() { return { code: \"\" }; }\n");
    write(join(root, "runtime/compat.ts"), "export const WORKERS_COMPAT_FLOOR = \"2026-11-22\";\n");
    write(join(root, "runtime/node-shims.ts"), "export const NODE_SHIMS = {};\n");
    write(join(root, "runtime/PROVENANCE.md"), "runtime\n");
    write(join(root, "bearssl/bearssl-1234567.tar.gz"), "not really an archive\n");
    const files: Record<string, string> = {};
    for (const rel of ["compile", "runtime/wrap.ts", "runtime/bundle.ts", "runtime/node-shims.ts", "runtime/compat.ts", "runtime/PROVENANCE.md", "build/a21/compile-app.ts", "generation/manifest.json", "generation/app-0/interface.json", "generation/app-0/app-abi.json", "generation/app-0/shared-prelude.js", "bearssl/bearssl-1234567.tar.gz"])
      files[rel] = sha256(readFileSync(join(root, rel)));
    write(
      join(root, "manifest.json"),
      JSON.stringify({ version: "2026.12.22", abi: APP_ABI, interfaceSha256: files["generation/app-0/interface.json"], generationDigests: { abi: APP_ABI }, runtime: "bun>=1.3", hostTargets: ["linux-x64"], files }),
    );
    return root;
  }

  const run = (kit: string, args: string[]) => {
    const child = Bun.spawnSync([process.execPath, join(kit, "compile"), ...args], { stdout: "pipe", stderr: "pipe" });
    const lines = child.stderr.toString().split("\n").filter((line) => line.trim() !== "");
    const objects = lines.flatMap((line) => {
      try {
        const value = JSON.parse(line);
        return value && typeof value === "object" ? [value] : [];
      } catch {
        return [];
      }
    });
    return { code: child.exitCode, stderr: child.stderr.toString(), objects };
  };

  test("a refused wrangler field exits 2 with a JSON line naming the field", () => {
    const kit = runnableKit();
    const { file } = project({ hyperdrive: [{ binding: "DB" }] });
    const out = join(scratch(), "out");
    const result = run(kit, ["--wrangler", file, "--out", out]);
    expect(result.code).toBe(2);
    expect(result.objects).toEqual([{ reason: expect.stringContaining("no engine"), field: "hyperdrive" }]);
  });

  test("a tampered kit exits 2 and names the kit", () => {
    const kit = runnableKit();
    write(join(kit, "generation/manifest.json"), '{"abi":"edited"}\n');
    const { file } = project({});
    const result = run(kit, ["--wrangler", file, "--out", join(scratch(), "out")]);
    expect(result.code).toBe(2);
    expect(result.objects[0]).toMatchObject({ field: "kit" });
    expect(result.objects[0]!.reason).toMatch(/does not match its manifest\.json/);
  });

  test("a missing argument exits 2, not a crash", () => {
    const result = run(runnableKit(), ["--wrangler"]);
    expect(result.code).toBe(2);
    expect(result.objects[0]).toMatchObject({ field: "arguments" });
  });

  // The asset budget comes from the generation the kit carries (commonDataEnd in its generation/manifest.json).
  // The stand-in compiler driver says what the real one says when the module's static data is too large.
  const STATIC_DATA_DRIVER = `console.log(JSON.stringify({ status: "compile_failed", compiler: ["error: static data exceeds module ABI region", "339 |   if (off >= 1048576) throw new Error('static data exceeds module ABI region');"], log: "/tmp/x" }));\nprocess.exit(1);\n`;
  /** An app that reads env.ASSETS, with one file of `bytes` bytes in public/. */
  const assetApp = (bytes: number) => {
    const app = project({ assets: { directory: "public", binding: "ASSETS" } });
    write(join(app.dir, "public/big.bin"), "x".repeat(bytes));
    return app;
  };

  test("an app with 500,000 bytes of assets is refused before the compile, with the generation's room: the old fixed rule would have passed it", () => {
    const kit = runnableKit({ commonDataEnd: 651_360 });
    const { file } = assetApp(500_000);
    const result = run(kit, ["--wrangler", file, "--out", join(scratch(), "out")]);
    expect(result.code).toBe(2);
    expect(result.objects).toHaveLength(1);
    const reason = String(result.objects[0]!.reason);
    expect(result.objects[0]).toMatchObject({ field: "assets.directory" });
    expect(reason).toContain("(1 files, 500,096 bytes as static data)");
    expect(reason).toContain("leaves 397,216 bytes of the 1,048,576-byte static region after the shared runtime's 651,360");
    expect(reason).toContain("Largest files: /big.bin 500,000");
    expect(reason).not.toMatch(/—/);
  });

  test("an app with 300,000 bytes of assets passes the pre-check and goes on to the compiler", () => {
    const kit = runnableKit({ commonDataEnd: 651_360 });
    const { file } = assetApp(300_000);
    const result = run(kit, ["--wrangler", file, "--out", join(scratch(), "out")]);
    // The stand-in driver is `export {}`: the compile driver 'fails' (exit 1), which is after the pre-check and not a refusal.
    expect(result.objects.filter((o) => o.field === "assets.directory")).toEqual([]);
    expect(result.stderr).toContain("the compile driver failed");
  });

  test("a manifest without commonDataEnd skips the pre-check; the compiler's refusal is worded with the assets and no invented room", () => {
    const kit = runnableKit({ compileApp: STATIC_DATA_DRIVER });
    const { file } = assetApp(500_000);
    const result = run(kit, ["--wrangler", file, "--out", join(scratch(), "out")]);
    expect(result.code).toBe(2);
    expect(result.objects).toHaveLength(1);
    expect(result.objects[0]).toMatchObject({ field: "assets.directory" });
    const reason = String(result.objects[0]!.reason);
    expect(reason).toContain("the compiler refused the module's static data");
    expect(reason).toContain("(1 files, 500,096 bytes as static data)");
    expect(reason).toContain("Largest files: /big.bin 500,000");
    expect(reason).not.toContain("leaves");
    expect(reason).not.toContain("log:");
  });

  test("the compiler's static data refusal on assets that passed the pre-check names the assets and the real room", () => {
    const kit = runnableKit({ commonDataEnd: 651_360, compileApp: STATIC_DATA_DRIVER });
    const { file } = assetApp(300_000);
    const result = run(kit, ["--wrangler", file, "--out", join(scratch(), "out")]);
    expect(result.code).toBe(2);
    expect(result.objects[0]).toMatchObject({ field: "assets.directory" });
    const reason = String(result.objects[0]!.reason);
    expect(reason).toContain("leaves 397,216 bytes of the 1,048,576-byte static region after the shared runtime's 651,360");
    expect(reason).toContain("Largest files: /big.bin 300,000");
  });

  test("with no baked assets the compiler's own message stands", () => {
    const kit = runnableKit({ commonDataEnd: 651_360, compileApp: STATIC_DATA_DRIVER });
    const { file } = project({});
    const result = run(kit, ["--wrangler", file, "--out", join(scratch(), "out")]);
    expect(result.code).toBe(2);
    expect(result.objects[0]).toMatchObject({ field: "compile" });
    expect(String(result.objects[0]!.reason)).toContain("static data exceeds module ABI region");
  });

  test("a commonDataEnd that is not an integer below the region is a kit refusal", () => {
    for (const bad of ["651360", -1, 1.5, 1_048_576, null]) {
      const { file } = project({});
      const result = run(runnableKit({ commonDataEnd: bad }), ["--wrangler", file, "--out", join(scratch(), "out")]);
      expect(result.code).toBe(2);
      expect(result.objects[0]).toMatchObject({ field: "kit" });
      expect(String(result.objects[0]!.reason)).toContain("commonDataEnd");
    }
  });
});

describe("the files a build read from outside the project", () => {
  /** root/shared, root/app (the project, with node_modules and a lockfile), root/node_modules (a workspace's hoisted install). */
  function monorepo() {
    const root = realpathSync(scratch());
    const files = {
      "shared/util.js": "export const u = 1;",
      "shared/node_modules/inner/index.js": "export const i = 1;",
      "app/src/index.js": "import x",
      "app/src/local.js": "export const l = 1;",
      "app/node_modules/dep/index.js": "export const d = 1;",
      "app/bun.lock": "{}",
      "app/.wrangler/tmp/gen.js": "export const g = 1;",
      "node_modules/hoisted/index.js": "export const h = 1;",
      "pnpm-lock.yaml": "lockfileVersion: 9",
    } satisfies Record<string, string>;
    for (const [name, body] of Object.entries(files)) write(join(root, name), body);
    return { root, app: join(root, "app") };
  }

  test("files outside the project are listed; the project's own files, and its node_modules (its lockfile stands for them), are not", () => {
    const { root, app } = monorepo();
    try {
      const inputs = [
        join(app, "src/index.js"),
        join(app, "src/local.js"),
        join(app, "node_modules/dep/index.js"),
        join(root, "shared/util.js"),
      ];
      expect(outsideInputs(inputs, app)).toEqual([join(root, "shared/util.js")]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a file under an outside node_modules stands for itself by the nearest lockfile above it; one inside the project's own tree does not", () => {
    const { root, app } = monorepo();
    try {
      // Hoisted to the workspace root: the root's lockfile is what changes with an install.
      expect(outsideInputs([join(root, "node_modules/hoisted/index.js")], app)).toEqual([join(root, "pnpm-lock.yaml")]);
      // A shared package's own node_modules, with no lockfile of its own: the next one up.
      expect(outsideInputs([join(root, "shared/node_modules/inner/index.js")], app)).toEqual([join(root, "pnpm-lock.yaml")]);
      // The project's node_modules and its lockfile: both inside, the walk has them.
      expect(outsideInputs([join(app, "node_modules/dep/index.js")], app)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("what the project hash does not walk (.wrangler, .sproutboat, .git, .sproutd) is listed when the bundle read it", () => {
    const { root, app } = monorepo();
    try {
      expect(outsideInputs([join(app, ".wrangler/tmp/gen.js")], app)).toEqual([join(app, ".wrangler/tmp/gen.js")]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("project files the hash skips by name (.dev.vars, .dev.vars.*, secrets.env) are listed when the bundle read them", () => {
    const { root, app } = monorepo();
    try {
      const files = [join(app, ".dev.vars"), join(app, ".dev.vars.prod"), join(app, "secrets.env"), join(app, "src/secrets.env")];
      for (const file of files) write(file, "A=1");
      expect(outsideInputs([...files, join(app, "src/local.js")], app)).toEqual([...files].sort());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a package under node_modules with no lockfile above it is represented by the file itself", () => {
    const root = realpathSync(scratch());
    try {
      const app = join(root, "app");
      write(join(app, "src/index.js"), "import x");
      const own = join(app, "node_modules/dep/index.js");
      const shared = join(root, "shared/node_modules/pkg/index.js");
      write(own, "export const d = 1;");
      write(shared, "export const p = 1;");
      expect(outsideInputs([own, shared], app)).toEqual([own, shared].sort());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a symlink to the project's folder and a project reached through a link give the same list", () => {
    const { root, app } = monorepo();
    try {
      symlinkSync(app, join(root, "applink"));
      expect(outsideInputs([join(app, "src/index.js"), join(root, "shared/util.js")], join(root, "applink"))).toEqual([join(root, "shared/util.js")]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the inputs file is one line per file, \"<sha256>  <path>\", and a deleted file is \"missing  <path>\"", () => {
    const dir = scratch();
    try {
      write(join(dir, "a.js"), "one");
      expect(inputsText([join(dir, "a.js"), join(dir, "gone.js")])).toBe(`${sha256("one")}  ${join(dir, "a.js")}\nmissing  ${join(dir, "gone.js")}\n`);
      expect(inputsText([])).toBe("");
      // A path that cannot be one line is left out rather than written wrong.
      expect(inputsText([join(dir, "a\nb.js")])).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the build folder carries the inputs file, empty when nothing outside was read", () => {
    const { dir, file } = project({});
    const out = join(scratch(), "out");
    try {
      const module = join(dir, "module.so");
      writeFileSync(module, "x");
      const written = writeLayout(out, readProject(file), module, "abc  /x\n");
      expect(readFileSync(join(out, "inputs"), "utf8")).toBe("abc  /x\n");
      expect(written.files).toContain("inputs");
      writeLayout(out, readProject(file), module);
      expect(readFileSync(join(out, "inputs"), "utf8")).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("an assets directory outside the project", () => {
  /** root/shared-assets, and root/app (the project) with public/ inside it. */
  function tree() {
    const root = realpathSync(scratch());
    for (const [name, body] of Object.entries({
      "shared-assets/index.html": "<h1>one</h1>",
      "shared-assets/css/site.css": "body{}",
      "shared-assets/img/a b.txt": "icon",
      "app/public/a.txt": "a",
    })) write(join(root, name), body);
    return { root, assets: join(root, "shared-assets"), app: join(root, "app") };
  }

  test("the digest is of the lines \"<sha256>  ./<path>\" of the baked files, sorted bytewise (the shell's dir_digest computes the same)", () => {
    const { root, assets } = tree();
    try {
      const lines = [
        `${sha256("body{}")}  ./css/site.css\n`,
        `${sha256("icon")}  ./img/a b.txt\n`,
        `${sha256("<h1>one</h1>")}  ./index.html\n`,
      ];
      expect(assetsDigest(assets)).toBe(sha256(lines.join("")));
      // Nothing baked is the digest of nothing.
      write(join(root, "empty/.keep"), "");
      expect(assetsDigest(join(root, "empty"))).toBe(sha256(""));
      // '/' (0x2f) sorts after ' ' (0x20) and before 'a': by bytes, not by folder.
      write(join(assets, "css/a.css"), "a");
      write(join(assets, "css b.css"), "b");
      write(join(assets, "css.css"), "c");
      const names = ["./css b.css", "./css.css", "./css/a.css", "./css/site.css"];
      const text = names.map((n) => `${sha256({ "./css b.css": "b", "./css.css": "c", "./css/a.css": "a", "./css/site.css": "body{}" }[n]!)}  ${n}\n`);
      expect(assetsDigest(assets)).toBe(sha256([text[0], text[1], text[2], text[3], lines[1], lines[2]].join("")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an edit, a new file (in a new folder too) and a deleted one change it; what is not baked does not", () => {
    const { root, assets } = tree();
    try {
      const before = assetsDigest(assets);
      // Not baked: dot-names at any level, the root _headers and _redirects, a symlink, a sibling of the directory.
      write(join(assets, ".hidden"), "h");
      write(join(assets, "css/.hidden"), "h");
      write(join(assets, ".git/config"), "g");
      write(join(assets, "_headers"), "/*");
      write(join(assets, "_redirects"), "/a /b");
      symlinkSync(join(assets, "index.html"), join(assets, "link.html"));
      write(join(root, "other.txt"), "o");
      expect(assetsDigest(assets)).toBe(before);
      // Baked: a nested _headers is a file like any other.
      write(join(assets, "css/_headers"), "x");
      const nested = assetsDigest(assets);
      expect(nested).not.toBe(before);
      write(join(assets, "css/site.css"), "body{color:red}");
      const edited = assetsDigest(assets);
      expect(edited).not.toBe(nested);
      write(join(assets, "new/deep/p.txt"), "p");
      const added = assetsDigest(assets);
      expect(added).not.toBe(edited);
      rmSync(join(assets, "new"), { recursive: true });
      expect(assetsDigest(assets)).toBe(edited);
      rmSync(join(assets, "css/site.css"));
      expect(assetsDigest(assets)).not.toBe(edited);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the directory is listed when it is outside the project, not when it is inside it", () => {
    const { root, assets, app } = tree();
    try {
      expect(outsideAssetDirs({ dir: assets }, app)).toEqual([assets]);
      expect(outsideAssetDirs({ dir: join(app, "public") }, app)).toEqual([]);
      expect(outsideAssetDirs(undefined, app)).toEqual([]);
      // Under a folder the source hash does not walk, it is outside as far as the hash goes.
      write(join(app, ".wrangler/tmp/assets/x.txt"), "x");
      expect(outsideAssetDirs({ dir: join(app, ".wrangler/tmp/assets") }, app)).toEqual([join(app, ".wrangler/tmp/assets")]);
      // Reached through a link to the project's folder or to the directory: the real paths.
      symlinkSync(app, join(root, "applink"));
      symlinkSync(assets, join(root, "assetslink"));
      expect(outsideAssetDirs({ dir: join(root, "assetslink") }, join(root, "applink"))).toEqual([assets]);
      expect(outsideAssetDirs({ dir: join(root, "applink/public") }, app)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the inputs file has a \"dir:<digest>  <path>\" line for it, after the files; \"dir:missing\" for one that is gone", () => {
    const { root, assets } = tree();
    try {
      write(join(root, "a.js"), "one");
      expect(inputsText([join(root, "a.js")], [assets])).toBe(`${sha256("one")}  ${join(root, "a.js")}\ndir:${assetsDigest(assets)}  ${assets}\n`);
      expect(inputsText([], [join(root, "gone")])).toBe(`dir:missing  ${join(root, "gone")}\n`);
      expect(inputsText([], [])).toBe("");
      expect(inputsText([], [join(root, "a\nb")])).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// One kit per target: the x86-64 kit keeps the name every release has had, the aarch64 kit is -linux-arm64, and a kit links for its own target.
describe("the kit's target", () => {
  test("the kit's name and the expected-digests file follow the architecture", () => {
    expect(kitName("2026.12.22", "x86_64")).toBe("sproutd-kit-2026.12.22");
    expect(kitName("2026.12.22-rc.1", "aarch64")).toBe("sproutd-kit-2026.12.22-rc.1-linux-arm64");
    expect(expectedFileFor("x86_64")).toMatch(/inputs\/expected\.json$/);
    expect(expectedFileFor("aarch64")).toMatch(/inputs\/expected-aarch64\.json$/);
  });

  test("a kit without a target is x86-64, and one with a target is that target", () => {
    const base = { version: "2026.12.22", abi: "a", generationDigests: {}, runtime: "bun>=1.3", hostTargets: ["linux-x64"], files: {} };
    expect(kitTarget(base, {})).toBe("x86_64-linux-gnu.2.31");
    expect(kitTarget({ ...base, target: "aarch64-linux-gnu.2.31" }, {})).toBe("aarch64-linux-gnu.2.31");
  });

  test("SPROUTD_TARGET may repeat the kit's target but not contradict it", () => {
    const arm = { version: "2026.12.22", abi: "a", generationDigests: {}, runtime: "bun>=1.3", hostTargets: ["linux-x64"], files: {}, target: "aarch64-linux-gnu.2.31" };
    expect(kitTarget(arm, { SPROUTD_TARGET: "aarch64-linux-gnu.2.31" })).toBe("aarch64-linux-gnu.2.31");
    expect(kitTarget(arm, { SPROUTD_TARGET: "" })).toBe("aarch64-linux-gnu.2.31");
    const r = refusal(() => kitTarget(arm, { SPROUTD_TARGET: "x86_64-linux-gnu.2.31" }));
    expect(r.refusals[0]!.field).toBe("kit");
    expect(r.refusals[0]!.reason).toContain("this kit is for aarch64-linux-gnu.2.31");
    const x64 = { ...arm, target: undefined };
    expect(refusal(() => kitTarget(x64, { SPROUTD_TARGET: "aarch64-linux-gnu.2.31" })).refusals[0]!.reason).toContain("sproutd-kit-VERSION-linux-arm64.tar.gz");
  });
});
