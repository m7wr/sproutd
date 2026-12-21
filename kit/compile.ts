#!/usr/bin/env bun
/**
 * The compile kit's entry: turn a Wrangler project into the folder `sproutd serve`
 * reads, with nothing but the kit.
 *
 *   compile --wrangler <file> --out <dir> [--cache <dir>]
 *
 * Writes `module.so`, `wrangler.jsonc`, `build.json` and `inputs` (the files the bundle read from outside the project: see
 * `outsideInputs`) to `--out`, exactly as
 * `sproutboat build --target sproutd --out` writes them (module first-class, the
 * wrangler file as given, build.json the schema `src/sproutd-wrangler.h`
 * `read_build_info` reads). Nothing else: the `assets.directory` files stay in
 * the project, as they do for the CLI, and `sproutd serve` serves them beside
 * the wrangler file.
 *
 * Exit 0: the folder is written. Exit 2: refused, one JSON object per line on
 * stderr (`{"reason": "...", "field": "..."}`), nothing written. Any other exit:
 * a crash (or a compile that timed out: retry).
 *
 * The kit (one tarball for every host) carries: `generation/` (the
 * frozen runtime ABI, the template app, the patched Porffor tree in
 * `generation/compiler/`, `native-host/manifest.json`), `build/` and
 * `vendor/toolchain/` (the existing compile driver and admission scanner, copied
 * as they are), `bearssl/` (the pinned BearSSL archive the link takes its headers
 * from), and `manifest.json` with a SHA-256 for every file. Zig is not inside:
 * the first compile fetches the pinned Zig for the running host into `.zig/`
 * (Zig's licence files come with it) and links for the kit's own target (manifest.json
 * "target": Linux x86-64, or aarch64 in the arm64 kit) whichever host runs it, so one
 * tarball per target serves every deploy machine. docs/kit.md has the rest.
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, freemem, tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve, sep } from "node:path";

/** One refusal: what is wrong and the wrangler field (or kit part) it is about. */
export type Refusal = { reason: string; field: string };

/** The kit manifest, written by build/kit.ts. Paths are relative to the kit root, `/`-separated. */
export type KitManifest = {
  version: string;
  /** The 64-hex app ABI modules compile against (design 069). The 8-hex generation tag is its first 8 digits. */
  abi: string;
  /** SHA-256 of the generation's app-0/interface.json (069 interface dump); hashed into abi as well. Required: checkKit refuses a kit without it. */
  interfaceSha256?: string;
  /** Optional build provenance from the generation manifest: never compared against modules. */
  buildId?: string;
  /** Optional SproutAppV1 layout contract version from the generation manifest: validated as a positive integer, printed, never compared. */
  layoutContract?: number;
  /** The compiler/driver identity of the kit's files (build/kit.ts compileIdentity): the local build cache keys on it with `abi`. */
  compileIdentity?: string;
  /** The Zig target the kit's modules are linked for (build/deps.ts TARGETS). Kits from before the arm64 build have none: x86-64. */
  target?: string;
  /** The generation's digests, from the release's inputs/expected.json (inputs/expected-aarch64.json in the arm64 kit). */
  generationDigests: Record<string, string | number>;
  /** The lane the entry runs in: bun, >= the version it needs. */
  runtime: string;
  /** Deploy machines this one tarball serves (Zig is fetched per host at first use). */
  hostTargets: string[];
  /** Every file in the tarball by relative path: its SHA-256. */
  files: Record<string, string>;
};

/** The Zig targets a kit can be for (build/deps.ts TARGETS), and the one a kit without a `target` field is for. */
export const KIT_TARGETS = ["x86_64-linux-gnu.2.31", "aarch64-linux-gnu.2.31"];
export const DEFAULT_KIT_TARGET = "x86_64-linux-gnu.2.31";

/** A refusal as the CLI sees it: printed as one JSON line and exit 2. */
export class CompileRefusal extends Error {
  refusals: Refusal[];
  constructor(refusals: Refusal[]) {
    super(refusals.map((r) => `${r.field}: ${r.reason}`).join("; "));
    this.refusals = refusals;
  }
}

/** Stop the compile: one refusal, printed as a JSON line, exit 2. */
export function refuse(field: string, reason: string): never {
  throw new CompileRefusal([{ field, reason }]);
}

export const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && Object(value) === value && !Array.isArray(value);

const isString = (value: unknown): value is string => typeof value === "string";

// ---------------------------------------------------------------------------
// The kit itself
// ---------------------------------------------------------------------------

/**
 * The target the kit links for. SPROUTD_TARGET may name it too (the same variable the build reads), but a different one is refused: the
 * generation the kit carries is for its own target, and a module for the other architecture would not run on the daemon it was packed with.
 */
export function kitTarget(manifest: KitManifest, env: Record<string, string | undefined> = process.env): string {
  const target = manifest.target ?? DEFAULT_KIT_TARGET;
  const asked = env.SPROUTD_TARGET;
  if (asked !== undefined && asked !== "" && asked !== target)
    refuse("kit", `SPROUTD_TARGET=${asked}, but this kit is for ${target}: use the kit of the release for that architecture (sproutd-kit-VERSION-linux-arm64.tar.gz is the aarch64 one)`);
  return target;
}

/**
 * Read `manifest.json` and check every file it lists, so a kit that was edited,
 * truncated or unpacked over something cannot compile. The manifest does not
 * list itself.
 */
export function checkKit(kitRoot: string): KitManifest {
  const path = join(kitRoot, "manifest.json");
  if (!existsSync(path)) refuse("kit", `${path} is missing: this is not a compile kit (docs/kit.md)`);
  let manifest: KitManifest;
  try {
    manifest = JSON.parse(readFileSync(path, "utf8")) as KitManifest;
  } catch (error) {
    refuse("kit", `${path} is not JSON: ${String(error).slice(0, 200)}`);
  }
  if (!isObject(manifest) || !isObject(manifest.files)) refuse("kit", `${path} has no "files" map`);
  if (!isString(manifest.version) || !/^\d{4}\.\d{2}\.\d{2}(\.[1-9]\d*)?(-rc\.[1-9]\d*)?$/.test(manifest.version))
    refuse("kit", `${path}: version is not a date version (YYYY.MM.DD[.N][-rc.K])`);
  if (!isString(manifest.abi) || !/^[0-9a-f]{64}$/.test(manifest.abi)) refuse("kit", `${path}: abi is not a SHA-256`);
  if (!isString(manifest.interfaceSha256) || !/^[0-9a-f]{64}$/.test(manifest.interfaceSha256))
    refuse("kit", `${path}: interfaceSha256 is not a SHA-256`);
  const declaredInterfaceSha256 = manifest.interfaceSha256;
  if (manifest.buildId !== undefined && (!isString(manifest.buildId) || !/^[0-9a-f]{64}$/.test(manifest.buildId)))
    refuse("kit", `${path}: buildId is not a SHA-256`);
  if (manifest.layoutContract !== undefined && (!Number.isInteger(manifest.layoutContract) || manifest.layoutContract < 1))
    refuse("kit", `${path}: layoutContract is not a positive integer (the SPROUT_APP_LAYOUT_CONTRACT number of sprout-app-abi.h)`);
  if (manifest.compileIdentity !== undefined && (!isString(manifest.compileIdentity) || !/^[0-9a-f]{64}$/.test(manifest.compileIdentity)))
    refuse("kit", `${path}: compileIdentity is not a SHA-256`);
  if (!Array.isArray(manifest.hostTargets) || manifest.hostTargets.length === 0)
    refuse("kit", `${path}: hostTargets is empty`);
  if (manifest.target !== undefined && !KIT_TARGETS.includes(manifest.target as string))
    refuse("kit", `${path}: target is not one of ${KIT_TARGETS.join(", ")}`);
  const listed = Object.entries(manifest.files);
  if (listed.length === 0) refuse("kit", `${path}: files is empty`);
  const bad: string[] = [];
  for (const [rel, want] of listed) {
    if (!isString(want) || !/^[0-9a-f]{64}$/.test(want)) {
      bad.push(`${rel}: not a SHA-256 in the manifest`);
      continue;
    }
    const file = join(kitRoot, rel);
    if (!existsSync(file) || !statSync(file).isFile()) {
      bad.push(`${rel}: missing`);
      continue;
    }
    const got = sha256(readFileSync(file));
    if (got !== want) bad.push(`${rel}: sha256 ${got.slice(0, 12)}, manifest ${want.slice(0, 12)}`);
  }
  const missing = [
    "compile",
    "runtime/wrap.ts",
    "runtime/bundle.ts",
    "runtime/compat.ts",
    "runtime/node-shims.ts",
    "runtime/PROVENANCE.md",
    "build/a21/compile-app.ts",
    "generation/manifest.json",
    "generation/app-0/interface.json",
    "generation/app-0/app-abi.json",
    "generation/app-0/shared-prelude.js",
  ].filter((rel) => !existsSync(join(kitRoot, rel)));
  for (const rel of missing) bad.push(`${rel}: missing from the kit`);
  const interfaceFile = join(kitRoot, "generation/app-0/interface.json");
  if (existsSync(interfaceFile)) {
    const got = sha256(readFileSync(interfaceFile));
    if (got !== declaredInterfaceSha256) bad.push(`generation/app-0/interface.json: sha256 ${got.slice(0, 12)}, manifest ${declaredInterfaceSha256.slice(0, 12)}`);
  }
  // Design 069: the kit's app ABI is the sha256 of the generation's app-0/app-abi.json (the spec pack.ts checks imports against).
  const appAbiFile = join(kitRoot, "generation/app-0/app-abi.json");
  if (existsSync(appAbiFile)) {
    const got = sha256(readFileSync(appAbiFile));
    if (got !== manifest.abi) bad.push(`generation/app-0/app-abi.json: sha256 ${got.slice(0, 12)}, manifest abi ${manifest.abi.slice(0, 12)}`);
  }
  if (bad.length > 0) {
    const head = bad.slice(0, 6).join("; ");
    const more = bad.length > 6 ? ` (and ${bad.length - 6} more)` : "";
    refuse(
      "kit",
      `the kit does not match its manifest.json, so it may have been edited or truncated: ${head}${more}. Download sproutd-kit-${manifest.version}${manifest.target?.startsWith("aarch64") ? "-linux-arm64" : ""}.tar.gz again`,
    );
  }
  // The generation manifest inside the kit is the source of the app ABI: it must agree with the kit's own `abi`, and any
  // interfaceSha256/buildId/layoutContract the kit repeats must agree with it too (an old kit manifest without them is still accepted).
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(kitRoot, "generation/manifest.json"), "utf8"));
    if (!isObject(parsed)) refuse("kit", "generation/manifest.json is not a JSON object");
    const genAbi = parsed.abi;
    if (!isString(genAbi) || !/^[0-9a-f]{64}$/.test(genAbi)) refuse("kit", "generation/manifest.json has no 64-hex abi");
    if (genAbi !== manifest.abi)
      refuse("kit", `generation/manifest.json is for app abi ${genAbi.slice(0, 8)}, but the kit manifest says ${manifest.abi.slice(0, 8)}`);
    for (const key of ["interfaceSha256", "buildId", "layoutContract"] as const) {
      if (manifest[key] !== undefined && parsed[key] !== undefined && manifest[key] !== parsed[key])
        refuse("kit", `generation/manifest.json ${key} does not match the kit manifest`);
    }
    // The asset budget is derived from it: absent is allowed (no pre-check), present must be a plausible offset into the region.
    if (parsed.commonDataEnd !== undefined && (!Number.isInteger(parsed.commonDataEnd) || (parsed.commonDataEnd as number) < 0 || (parsed.commonDataEnd as number) >= MODULE_STATIC_LIMIT))
      refuse("kit", `generation/manifest.json commonDataEnd is not an integer below ${MODULE_STATIC_LIMIT} (where the shared runtime's static data ends)`);
  } catch (error) {
    if (error instanceof CompileRefusal) throw error;
    refuse("kit", `generation/manifest.json is not JSON: ${String(error).slice(0, 200)}`);
  }
  return manifest!;
}

/**
 * Put the pinned BearSSL archive where build/deps.ts looks for it, so the link
 * finds its headers without a second download. The archive is in the kit and
 * deps.ts checks it against its own pin before using it.
 */
export function seedBearssl(kitRoot: string, cacheRoot: string): void {
  const dir = join(kitRoot, "bearssl");
  if (!existsSync(dir)) refuse("kit", `${dir} is missing: the link needs BearSSL's headers`);
  const archives = readdirSync(dir).filter((name) => name.endsWith(".tar.gz"));
  if (archives.length === 0) refuse("kit", `${dir} holds no .tar.gz: the link needs BearSSL's headers`);
  mkdirSync(join(cacheRoot, "archives"), { recursive: true });
  for (const name of archives) {
    const dest = join(cacheRoot, "archives", name);
    if (!existsSync(dest)) copyFileSync(join(dir, name), dest);
  }
}

// ---------------------------------------------------------------------------
// The wrangler file
// ---------------------------------------------------------------------------

/**
 * JSON, JSONC (comments) or JSON with trailing commas, as Wrangler writes it: a
 * string-aware pass, because a `//` or a `,}` inside a value is text.
 */
export function stripJsonc(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      for (; j < text.length; j++) {
        if (text[j] === "\\") j++;
        else if (text[j] === '"') break;
      }
      out += text.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    if (c === ",") {
      // A trailing comma before } or ] is legal JSONC and an error in JSON; a comment may sit between them.
      let j = i + 1;
      for (;;) {
        while (j < text.length && /\s/.test(text[j]!)) j++;
        if (text[j] === "/" && text[j + 1] === "/") {
          while (j < text.length && text[j] !== "\n") j++;
          continue;
        }
        if (text[j] === "/" && text[j + 1] === "*") {
          j += 2;
          while (j < text.length && !(text[j] === "*" && text[j + 1] === "/")) j++;
          j += 2;
          continue;
        }
        break;
      }
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += c;
  }
  return out;
}

/**
 * A wrangler.toml as the object a wrangler.jsonc would be. Bun's own TOML parser reads it; a value JSON cannot hold
 * (TOML's date and time values, which an unquoted `compatibility_date = 2024-05-01` produces, and `inf` or
 * `nan`) is refused with the key it is at, so it cannot change meaning on the way to JSON.
 */
export function parseWranglerToml(text: string, file: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(text);
  } catch (error) {
    const why = String(error instanceof Error ? error.message : error).replace(/^SyntaxError:\s*/, "").replace(/^TOML Parse error:\s*/, "");
    refuse("wrangler", `${file} is not valid TOML: ${why.slice(0, 200)}`);
  }
  const check = (value: unknown, path: string): void => {
    // Bun reads TOML dates and times as Temporal objects (a Date in older builds): anything that is not a plain table or array.
    const plain = value === null || typeof value !== "object" || Array.isArray(value) || [Object.prototype, null].includes(Object.getPrototypeOf(value));
    if (!plain)
      refuse("wrangler", `${file}: \`${path}\` is a TOML date or time value: put it in quotes if it is a string (for example compatibility_date = "2024-05-01")`);
    if (typeof value === "number" && !Number.isFinite(value)) refuse("wrangler", `${file}: \`${path}\` is not a finite number`);
    if (Array.isArray(value)) value.forEach((entry, index) => check(entry, `${path}[${index}]`));
    else if (isObject(value)) for (const [key, entry] of Object.entries(value)) check(entry, path === "" ? key : `${path}.${key}`);
  };
  check(parsed, "");
  if (!isObject(parsed)) refuse("wrangler", `${file}: the top level is not a table`);
  return parsed;
}

// Every top-level field of Wrangler's config, classified as `sproutd serve`
// classifies it (src/sproutd-wrangler.h field_table): the kit refuses what the
// daemon has no engine for, and a field neither knows: a misspelt field must
// not be ignored.
const SERVED = "name routes route workers_dev limits vars kv_namespaces d1_databases r2_buckets queues durable_objects triggers env services assets analytics_engine_datasets".split(" ");
const BUILT =
  "$schema compatibility_date compatibility_flags main migrations exports no_bundle find_additional_modules preserve_file_names base_dir tsconfig jsx_factory jsx_fragment rules build minify keep_names upload_source_maps define alias secrets ratelimits version_metadata".split(
    " ",
  );
const IGNORED =
  "account_id preview_urls first_party_worker logfwdr logpush placement observability access cache compliance_region previews send_metrics dependencies_instrumentation dev keep_vars addresses configPath userConfigPath topLevelName definedEnvironments".split(
    " ",
  );
/** Products this daemon has no engine for: the app would bind an undefined name. */
const NO_ENGINE = new Set(
  "workflows cloudchamber containers send_email connect vectorize ai_search_namespaces ai_search agent_memory hyperdrive browser analytics ai images media stream unsafe mtls_certificates tail_consumers streaming_tail_consumers dispatch_namespaces pipelines k2 secrets_store_secrets artifacts unsafe_hello_world flagship worker_loaders vpc_services vpc_networks pages_build_output_dir site wasm_modules text_blobs data_blobs python_modules".split(
    " ",
  ),
);
const KNOWN = new Set([...SERVED, ...BUILT, ...IGNORED, ...NO_ENGINE]);

/** The bindings the compiled module carries, in the shape the runtime's prelude takes (sproutboat wrap.ts `Bindings`). */
export type Bindings = {
  kv: string[];
  secrets: string[];
  d1: string[];
  r2: string[];
  queues: string[];
  analytics: string[];
  do: Array<{ binding: string; className: string }>;
  services: Array<{ binding: string; service: string }>;
  crons: string[];
  ratelimiters: Array<{ binding: string; limit: number; period: number }>;
  assets: string;
};

export type WranglerProject = {
  text: string;
  config: Record<string, unknown>;
  name: string;
  main: string;
  /** As declared: the CLI's floor rule is applied on top of it (`applyCompatFloor`), not here. */
  compatibilityDate: string | undefined;
  bindings: Bindings;
  /** Baked vars: everything that is not a string. A string var is read from the file at serve time. */
  baked: Record<string, unknown>;
  /** String var names: read from the file at serve time (the runtime fetches them like secrets). */
  env: string[];
};

const refs = (field: unknown): string[] =>
  Array.isArray(field) ? field.flatMap((entry) => (isString(entry) ? [entry] : isObject(entry) && isString(entry.binding) ? [entry.binding] : [])) : [];

const sorted = (names: string[]) => [...new Set(names)].sort();

/**
 * Read a Wrangler project the way the kit compiles it, or refuse: a field the
 * daemon has no engine for, a Durable Object class from another script, a
 * missing `main`, a malformed `compatibility_date`. Bindings keep the file's
 * names; the module is what makes them real (src/sproutd-wrangler.h compares the
 * two). An older or missing date is not a refusal: `applyCompatFloor` raises it
 * to the CLI's floor, as the CLI does.
 */
export function readProject(wranglerPath: string): WranglerProject {
  const file = resolve(wranglerPath);
  if (!existsSync(file)) refuse("wrangler", `${file} does not exist`);
  let text = readFileSync(file, "utf8");
  let config: unknown;
  if (file.endsWith(".toml")) {
    // TOML is the same config in another syntax: parse it, then take the one path JSON takes. What is written out for the
    // daemon (`wrangler.jsonc`) is this object as JSON, so the daemon never reads TOML.
    config = parseWranglerToml(text, file);
    text = `${JSON.stringify(config, null, 2)}\n`;
  } else {
    try {
      config = JSON.parse(stripJsonc(text));
    } catch (error) {
      refuse("wrangler", `${file} is not JSON or JSONC: ${String(error).slice(0, 200)}`);
    }
  }
  if (!isObject(config)) refuse("wrangler", `${file}: the top level is not an object`);

  const refusals: Refusal[] = [];
  for (const key of Object.keys(config)) {
    if (NO_ENGINE.has(key)) {
      refusals.push({ field: key, reason: `sproutd has no engine for \`${key}\`: it is a Cloudflare product the daemon does not run` });
    } else if (!KNOWN.has(key)) {
      refusals.push({ field: key, reason: `\`${key}\` is not a field \`sproutd serve\` reads: a misspelt field must not be ignored` });
    }
  }
  const name = config.name;
  if (!isString(name) || name.trim() === "") refusals.push({ field: "name", reason: "the wrangler file has no `name`" });
  const main = config.main;
  if (!isString(main) || main.trim() === "")
    refusals.push({ field: "main", reason: "the wrangler file has no `main`: the kit needs the app's entry file" });
  // Missing is not an error here: the CLI's floor rule fills it in (applyCompatFloor). A malformed one is.
  const compatibilityDate = config.compatibility_date;
  if (compatibilityDate !== undefined && (!isString(compatibilityDate) || !/^\d{4}-\d{2}-\d{2}$/.test(compatibilityDate)))
    refusals.push({ field: "compatibility_date", reason: "compatibility_date must use YYYY-MM-DD" });

  // A string var is read from the file at serve time (the runtime fetches it like a secret); anything else is baked into the module.
  const vars = config.vars;
  const bakedVars: Record<string, unknown> = {};
  const envVars: string[] = [];
  if (vars !== undefined && !isObject(vars)) refusals.push({ field: "vars", reason: "`vars` is not an object" });
  if (isObject(vars)) {
    for (const [key, value] of Object.entries(vars)) {
      if (isString(value)) envVars.push(key);
      else bakedVars[key] = value;
    }
  }

  const doBindings = config.durable_objects;
  const durableObjects: Array<{ binding: string; className: string }> = [];
  if (doBindings !== undefined) {
    const list = isObject(doBindings) && Array.isArray(doBindings.bindings) ? doBindings.bindings : undefined;
    if (list === undefined) refusals.push({ field: "durable_objects", reason: "`durable_objects` has no `bindings` array" });
    else
      for (const entry of list) {
        if (!isObject(entry) || !isString(entry.name) || !isString(entry.class_name)) {
          refusals.push({ field: "durable_objects", reason: "a durable_objects binding has no `name` and `class_name`" });
          continue;
        }
        if (entry.script_name !== undefined && entry.script_name !== name)
          refusals.push({
            field: "durable_objects",
            reason: `the Durable Object binding \`${entry.name}\` names a class in another script (\`${String(entry.script_name)}\`): sproutd serves a class of the same app only`,
          });
        durableObjects.push({ binding: entry.name, className: entry.class_name });
      }
  }

  const queues = config.queues;
  const queueBindings: string[] = [];
  if (queues !== undefined) {
    if (Array.isArray(queues)) queueBindings.push(...refs(queues));
    else if (isObject(queues)) queueBindings.push(...refs(queues.producers));
    else refusals.push({ field: "queues", reason: "`queues` is neither a `{ producers, consumers }` object nor an array" });
  }

  const secretField = config.secrets;
  const secrets: string[] =
    Array.isArray(secretField) ? sorted(refs(secretField)) : isObject(secretField) ? sorted(refs(secretField.required)) : [];

  const analytics = Array.isArray(config.analytics_engine_datasets) ? refs(config.analytics_engine_datasets) : [];

  const services: Array<{ binding: string; service: string }> = [];
  if (config.services !== undefined) {
    if (!Array.isArray(config.services)) refusals.push({ field: "services", reason: "`services` is not an array" });
    else
      for (const entry of config.services) {
        if (!isObject(entry) || !isString(entry.binding) || !isString(entry.service)) {
          refusals.push({ field: "services", reason: "a service binding has no `binding` and `service`" });
          continue;
        }
        services.push({ binding: entry.binding, service: entry.service });
      }
  }

  const ratelimiters: Array<{ binding: string; limit: number; period: number }> = [];
  if (config.ratelimits !== undefined) {
    if (!Array.isArray(config.ratelimits)) refusals.push({ field: "ratelimits", reason: "`ratelimits` is not an array" });
    else
      for (const entry of config.ratelimits) {
        const simple = isObject(entry) && isObject(entry.simple) ? entry.simple : undefined;
        if (!isObject(entry) || !isString(entry.name) || simple === undefined || typeof simple.limit !== "number" || typeof simple.period !== "number") {
          refusals.push({ field: "ratelimits", reason: "a ratelimits entry needs `{ name, simple: { limit, period } }`" });
          continue;
        }
        ratelimiters.push({ binding: entry.name, limit: simple.limit, period: simple.period });
      }
  }

  const crons = isObject(config.triggers) && Array.isArray(config.triggers.crons) ? config.triggers.crons.filter(isString) : [];

  let assets = "";
  const assetsField = config.assets;
  if (assetsField !== undefined && isObject(assetsField) && isString(assetsField.binding)) assets = assetsField.binding;

  if (refusals.length > 0) throw new CompileRefusal(refusals);

  return {
    text,
    config,
    name: name as string,
    main: resolve(dirname(file), main as string),
    compatibilityDate: compatibilityDate as string | undefined,
    bindings: {
      kv: sorted(refs(config.kv_namespaces)),
      d1: sorted(refs(config.d1_databases)),
      r2: sorted(refs(config.r2_buckets)),
      queues: sorted(queueBindings),
      analytics: sorted(analytics),
      do: durableObjects,
      services,
      crons: [...crons],
      ratelimiters,
      // String vars are delivered like secrets (the runtime fetches them at serve time), as `sproutboat build --target sproutd` does.
      secrets: sorted([...secrets, ...envVars]),
      assets,
    },
    baked: bakedVars,
    env: envVars,
  };
}

const hasBindings = (b: Bindings): boolean =>
  b.kv.length > 0 ||
  b.secrets.length > 0 ||
  b.d1.length > 0 ||
  b.r2.length > 0 ||
  b.queues.length > 0 ||
  b.analytics.length > 0 ||
  b.do.length > 0 ||
  b.services.length > 0 ||
  b.ratelimiters.length > 0 ||
  b.assets !== "";

// ---------------------------------------------------------------------------
// Static assets
// ---------------------------------------------------------------------------

// The patched Porffor linker refuses a module whose static data reaches this;
// the build keeps a margin below it (as sproutboat's standalone build does).
export const MODULE_STATIC_LIMIT = 1_048_576;
export const MODULE_STATIC_MARGIN = 65_536;
// What the shared runtime already uses of that region is not a constant: it is a property of the generation,
// `commonDataEnd` in the kit's own generation/manifest.json (written by the generation build, where the common
// data ends and the app's data starts). The asset budget is derived from it, so a kit never carries a figure
// measured on another generation. A manifest without `commonDataEnd` gets no pre-check: the compiler decides,
// and `staticDataRefusal` words its answer.
/** What one baked file costs besides its bytes: its key and manifest entry. */
const STATIC_PER_FILE = 88;

/** Where the generation's shared data ends, from the kit's generation/manifest.json; undefined when the manifest does not say. */
export function generationCommonDataEnd(kitRoot: string): number | undefined {
  const parsed: unknown = JSON.parse(readFileSync(join(kitRoot, "generation/manifest.json"), "utf8"));
  return isObject(parsed) && typeof parsed.commonDataEnd === "number" ? parsed.commonDataEnd : undefined;
}

const grouped = (n: number): string => n.toLocaleString("en-US");

const CONTENT_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  wasm: "application/wasm",
  webmanifest: "application/manifest+json",
};

export const contentType = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return (dot >= 0 ? CONTENT_TYPES[name.slice(dot + 1).toLowerCase()] : undefined) ?? "application/octet-stream";
};

export type BakedAssets = { manifest: unknown; files: Record<string, string> };

/** `assets.directory` walked into `{ "/path": {hash,size,type} }`, `/`-separated keys, `_headers`/`_redirects` are config (not served here). */
export function walkAssets(dir: string): Record<string, { hash: string; size: number; type: string }> {
  const out: Record<string, { hash: string; size: number; type: string }> = {};
  const walk = (abs: string, rel: string): void => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      if (rel === "" && (entry.name === "_headers" || entry.name === "_redirects")) continue;
      const childAbs = join(abs, entry.name);
      const childRel = posix.join(rel, entry.name);
      if (entry.isDirectory()) {
        walk(childAbs, childRel);
        continue;
      }
      if (!entry.isFile()) continue;
      const body = readFileSync(childAbs);
      out[`/${childRel}`] = { hash: sha256(body), size: body.byteLength, type: contentType(entry.name) };
    }
  };
  walk(dir, "");
  return out;
}

/**
 * The files to bake into the module for `env.<BINDING>.fetch`, or none. Like
 * `sproutboat build`, only a worker that reads its assets (`assets.binding`, or
 * `run_worker_first`) gets them; there is no asset store behind sproutd, so
 * files that do not fit in the module's static data are a refusal, not a
 * warning. `dir` is the directory the files came from, for the inputs file; it is not part of the module.
 */
export function planAssets(
  project: WranglerProject,
  wranglerDir: string,
  ownBytes: number,
  commonDataEnd?: number,
): (BakedAssets & { dir: string; stats: AssetStats }) | undefined {
  const field = project.config.assets;
  if (!isObject(field) || !isString(field.directory)) return undefined;
  const first = field.run_worker_first;
  const reads = isString(field.binding) && field.binding !== "" || first === true || (Array.isArray(first) && first.length > 0);
  if (!reads) return undefined;
  const dir = resolve(wranglerDir, field.directory);
  if (!existsSync(dir) || !statSync(dir).isDirectory())
    refuse("assets.directory", `${dir} is not a directory: the worker reads env.${isString(field.binding) ? field.binding : "ASSETS"}, so the files must exist beside the wrangler file when the kit compiles`);
  const files = walkAssets(dir);
  let bakedBytes = 0;
  const sizes: { path: string; size: number }[] = [];
  for (const [key, entry] of Object.entries(files)) {
    bakedBytes += entry.size + Buffer.byteLength(key, "utf8") + STATIC_PER_FILE;
    sizes.push({ path: key, size: entry.size });
  }
  sizes.sort((a, b) => b.size - a.size || (a.path < b.path ? -1 : 1));
  const stats: AssetStats = { count: sizes.length, bakedBytes, largest: sizes.slice(0, 3) };
  // The budget is what the generation leaves: the region, less the shared runtime's data (read from the kit's
  // manifest), less the margin, less the app's own code and strings. With no `commonDataEnd` there is no
  // pre-check; the compiler refuses an app that does not fit and `staticDataRefusal` words it.
  if (commonDataEnd !== undefined) {
    const budget = MODULE_STATIC_LIMIT - MODULE_STATIC_MARGIN - commonDataEnd - ownBytes;
    if (bakedBytes > budget)
      refuse(
        "assets.directory",
        `the assets (${grouped(stats.count)} files, ${grouped(bakedBytes)} bytes as static data) do not fit in the module: ${grouped(bakedBytes - budget)} bytes over its budget of ${grouped(Math.max(budget, 0))}. ${regionSentence(commonDataEnd)}, and the budget keeps ${grouped(MODULE_STATIC_MARGIN)} bytes back and takes off the app's own code and strings (${grouped(ownBytes)} bytes here). ${largestSentence(stats)}${SERVE_FEWER}`,
      );
  }
  const content: Record<string, string> = {};
  for (const key of Object.keys(files)) content[key] = readFileSync(join(dir, key.slice(1))).toString("latin1");
  return {
    manifest: {
      notFound: isString(field.not_found_handling) ? field.not_found_handling : "none",
      runSproutFirst: first ?? false,
      files,
    },
    files: content,
    dir,
    stats,
  };
}

/** What planAssets counted: the files, their bytes as static data, and the largest few. */
export type AssetStats = { count: number; bakedBytes: number; largest: { path: string; size: number }[] };

const SERVE_FEWER = "Serve fewer files, or do not bind them (the frontend still serves the directory)";
const regionSentence = (commonDataEnd: number): string =>
  `This generation leaves ${grouped(MODULE_STATIC_LIMIT - commonDataEnd)} bytes of the ${grouped(MODULE_STATIC_LIMIT)}-byte static region after the shared runtime's ${grouped(commonDataEnd)}`;
const largestSentence = (stats: AssetStats): string =>
  `Largest files: ${stats.largest.map((f) => `${f.path} ${grouped(f.size)}`).join(", ")}. `;

/**
 * The compiler's "static data exceeds module ABI region", in the words of the app, for an app that baked assets: the
 * refusal names them (field `assets.directory`) and the generation's real room. Undefined when the compiler said
 * something else or the app has no baked assets (its message stays the compiler's own). `commonDataEnd` is
 * undefined for a kit whose manifest does not carry it: the room is then not stated.
 */
export function staticDataRefusal(compiler: string, stats: AssetStats | undefined, commonDataEnd: number | undefined, abi: string): CompileRefusal | undefined {
  if (stats === undefined || !compiler.includes("static data exceeds module ABI region")) return undefined;
  const region = commonDataEnd === undefined ? `The static region is ${grouped(MODULE_STATIC_LIMIT)} bytes and the shared runtime uses part of it` : regionSentence(commonDataEnd);
  return new CompileRefusal([
    {
      field: "assets.directory",
      reason: `the assets (${grouped(stats.count)} files, ${grouped(stats.bakedBytes)} bytes as static data) do not fit in the module for generation ${abi.slice(0, 8)}: the compiler refused the module's static data. ${region}, and the app's own code and strings use part of what is left. ${largestSentence(stats)}${SERVE_FEWER}`,
    },
  ]);
}

// ---------------------------------------------------------------------------
// The app: the CLI's bundler, then the runtime's own pipeline
// ---------------------------------------------------------------------------

/**
 * Load the CLI's rule for a Wrangler file's compatibility date, from the kit's own copy of it
 * (`runtime/compat.ts`, read out of the CLI's pinned config when the kit is packed).
 */
export async function loadCompatFloor(kitRoot: string): Promise<string> {
  const file = join(kitRoot, "runtime/compat.ts");
  if (!existsSync(file)) refuse("kit", `${file} is missing: the kit carries the CLI's compatibility-date rule (docs/kit.md)`);
  const module = (await import(file)) as { WORKERS_COMPAT_FLOOR?: string };
  const floor = module.WORKERS_COMPAT_FLOOR;
  if (typeof floor !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(floor))
    refuse("kit", `${file} has no WORKERS_COMPAT_FLOOR: this is not the CLI's config the kit ships`);
  return floor;
}

/**
 * The CLI's rule for a Wrangler file (the CLI's own `wrangler-config.ts`): a Wrangler file
 * always runs with Workers-compatible behaviour, so an older or missing `compatibility_date` is
 * raised to `WORKERS_COMPAT_FLOOR`, and a later date is kept. The note is the CLI's wording, on
 * stderr, so a kit compile says the same thing a CLI build does.
 */
export function applyCompatFloor(
  project: WranglerProject,
  floor: string,
  note: (line: string) => void,
  file: string = "wrangler.jsonc",
): WranglerProject & { compatibilityDate: string } {
  const declared = project.compatibilityDate;
  if (declared === undefined) {
    note(`${file}: compatibility_date: not set: using ${floor} (Wrangler also picks a date for you)`);
    return { ...project, compatibilityDate: floor };
  }
  if (declared < floor) {
    note(`${file}: compat: ${declared} is Cloudflare's date: the build uses ${floor}, so handlers get (request, env, ctx) as on Workers`);
    return { ...project, compatibilityDate: floor };
  }
  return { ...project, compatibilityDate: declared };
}

/**
 * The runtime's own `wrapNativeFetchHandler`, shipped in the kit at `runtime/wrap.ts`: the
 * @sproutboat/runtime source at the sproutboat/packages commit the generation was built from.
 * It turns a bundle into the module the compiler sees — cloudflare:workers imports, dynamic
 * `import()`, `import.meta`, node dynamic imports and the wrapper the prelude dispatches to.
 */
export type Wrapper = (
  source: string,
  prelude: string,
  vars?: Record<string, unknown>,
  bindings?: unknown,
  port?: number,
  compatibilityDate?: string,
  appName?: string,
  assets?: BakedAssets,
  transport?: "embedded" | "broker",
  versionMetadata?: unknown,
  subtle?: "auto" | "always" | "never",
) => string;

/**
 * The CLI's bundler, shipped in the kit at `runtime/bundle.ts`: `bundleHandler` from
 * sproutboat/cli. It bundles the app the way `sproutboat build` does — the node built-in shims
 * (`src/node-shims.ts`), `cloudflare:workers`/`cloudflare:sockets` external, the `workerd`
 * export conditions from the sockets date — which is what makes an Alchemy bundle compile
 * without the app carrying Bun's browser polyfills and changing the shared runtime it is
 * checked against.
 */
export type Bundler = (
  entryPath: string,
  projectDir: string,
  options?: { compatibilityDate?: string },
) => Promise<{ code: string; inputs?: string[] }>;

/** Load the pipeline the kit carries. The imports are paths at run time: the files are the runtime's and the CLI's, not this repo's. */
export async function loadWrapper(kitRoot: string): Promise<Wrapper> {
  const file = join(kitRoot, "runtime/wrap.ts");
  if (!existsSync(file))
    refuse("kit", `${file} is missing: the kit compiles with the runtime's own source pipeline (docs/kit.md)`);
  const module = (await import(file)) as { wrapNativeFetchHandler?: Wrapper };
  if (typeof module.wrapNativeFetchHandler !== "function")
    refuse("kit", `${file} has no wrapNativeFetchHandler: this is not the runtime pipeline the kit ships`);
  return module.wrapNativeFetchHandler;
}

export async function loadBundler(kitRoot: string): Promise<Bundler> {
  const file = join(kitRoot, "runtime/bundle.ts");
  if (!existsSync(file)) refuse("kit", `${file} is missing: the kit bundles with the CLI's own bundler (docs/kit.md)`);
  const module = (await import(file)) as { bundleHandler?: Bundler };
  if (typeof module.bundleHandler !== "function")
    refuse("kit", `${file} has no bundleHandler: this is not the bundler the kit ships`);
  return module.bundleHandler;
}

/**
 * The bindings object the runtime's wrapper takes, in the shape the CLI's build derives
 * (the CLI's `prepareBuild` in its build step): the prelude reads the binding names, the queue
 * configuration and the account-level resource ids from it.
 */
export function runtimeBindings(project: WranglerProject): Record<string, unknown> {
  const resources: Record<string, { kind: string; id: string }> = {};
  const addResources = (field: unknown, kind: string, idField: string) => {
    if (!Array.isArray(field)) return;
    for (const entry of field) {
      if (!isObject(entry) || !isString(entry.binding)) continue;
      const id = entry[idField];
      if (isString(id)) resources[entry.binding] = { kind, id };
    }
  };
  addResources(project.config.kv_namespaces, "kv", "id");
  addResources(project.config.d1_databases, "d1", "database_id");
  addResources(project.config.r2_buckets, "r2", "bucket_name");
  const queueConfig: Array<{ binding: string; queue: string }> = [];
  const producers = isObject(project.config.queues) ? project.config.queues.producers : undefined;
  if (Array.isArray(producers))
    for (const entry of producers)
      if (isObject(entry) && isString(entry.binding))
        queueConfig.push({ binding: entry.binding, queue: isString(entry.queue) ? entry.queue : entry.binding });
  return { ...project.bindings, queueConfig, vars: project.baked, resources };
}

/** The prelude the wrapper is spliced onto: the generation's own, as the runtime ship it in this ABI. */
export function loadPrelude(kitRoot: string): string {
  const file = join(kitRoot, "generation/app-0/shared-prelude.js");
  if (!existsSync(file)) refuse("kit", `${file} is missing: the kit carries the generation's prelude`);
  return readFileSync(file, "utf8");
}

/**
 * The runtime's wrapper hoists imports out of the handler's function scope **by line**
 * (`^import ... from "x";$`). A bundle from a minifier writes `import{...}from"x";` with no space
 * and keeps side-effect imports that way, which the line pattern would miss and leave inside the
 * function. Give every leading import a space and its own line, so the pipeline sees the same
 * text the CLI's build feeds it. Nothing else in the bundle changes.
 */
export function normaliseImports(source: string): string {
  // The leading run (comments, then import statements) is re-emitted one statement per line, each with a space.
  const prefix = /^(?:(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*)/.exec(source)?.[0] ?? "";
  let rest = source.slice(prefix.length);
  let imports = "";
  for (;;) {
    const match = /^import\b[^;]*?;/.exec(rest);
    if (match === null) break;
    imports += `${match[0].replace(/^import(?=["'{*])/, "import ")}\n`;
    rest = rest.slice(match[0].length).replace(/^[ \t]*\r?\n?/, "");
  }
  // An import that is not in that leading run still gets its space, so a line-anchored reader sees it.
  return prefix + imports + rest.replace(/^import(?=["'{*])/gm, "import ");
}

/**
 * Bundle the app the way `sproutboat build` does. The bundler is the CLI's own; a bundle it refuses is a refusal here.
 * `inputs` is every file the bundler read (real absolute paths; none from a bundler that does not report them).
 */
export async function bundleApp(
  project: WranglerProject,
  bundler: Bundler,
  projectDir: string,
): Promise<{ code: string; inputs: string[] }> {
  if (!existsSync(project.main)) refuse("main", `${project.main} does not exist (from the wrangler file's \`main\`)`);
  let result: { code: string; inputs?: string[] };
  try {
    result = await bundler(project.main, projectDir, { compatibilityDate: project.compatibilityDate });
  } catch (error) {
    refuse("main", `the app did not bundle: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { code: normaliseImports(result.code), inputs: result.inputs ?? [] };
}

// ---------------------------------------------------------------------------
// The files a build read outside what its hash already covers
// ---------------------------------------------------------------------------

/** What `sproutd`'s source hash does not walk inside a project (scripts/sproutd): a bundle can still read from them. */
const UNWALKED = new Set([".git", ".wrangler", ".sproutboat", ".sproutd"]);

/** A package manager's lockfile: what stands for `node_modules` in the source hash. */
const LOCKFILES = ["bun.lock", "bun.lockb", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"];

/** The files inside a project the source hash walks past, by the name of the file (`find ... ! -name`), not of a folder. */
const walkSkippedFile = (name: string): boolean => name === ".dev.vars" || name.startsWith(".dev.vars.") || name === "secrets.env";

const realOr = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** Whether the front command's project walk hashes `path` (inside `root`). */
const walkedByProjectHash = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  if (rel === "") return true;
  const parts = rel.split(sep);
  if (UNWALKED.has(parts[0]!)) return false;
  return !walkSkippedFile(parts[parts.length - 1]!);
};

/**
 * The files outside the project's own walk that a build depends on, from what the bundler read: files the app imports
 * from outside the project folder (a monorepo's `../shared/util.js`), sorted. The source hash walks the project itself
 * (but not .git, .wrangler, .sproutboat, .sproutd, .dev.vars*, secrets.env, or node_modules), and a lockfile stands for
 * `node_modules`: a file under `node_modules` is not listed, the nearest lockfile above it is when that is outside the
 * project (a workspace root's hoisted install); with no lockfile above it, the file itself is listed.
 */
export function outsideInputs(inputs: string[], projectDir: string): string[] {
  const root = realOr(projectDir);
  const inside = (path: string) => path === root || path.startsWith(root + sep);
  const out = new Set<string>();
  for (const input of inputs) {
    const path = realOr(input);
    const parts = path.split(sep);
    const modules = parts.indexOf("node_modules");
    if (modules >= 0) {
      let lock: string | undefined;
      for (let dir = parts.slice(0, modules).join(sep) || sep; ; dir = dirname(dir)) {
        const found = LOCKFILES.map((name) => join(dir, name)).find((candidate) => existsSync(candidate));
        if (found !== undefined) {
          lock = realOr(found);
          break;
        }
        if (dir === dirname(dir)) break;
      }
      if (lock !== undefined) {
        if (!inside(lock)) out.add(lock);
      } else out.add(path);
      continue;
    }
    if (inside(path) && walkedByProjectHash(root, path)) continue;
    out.add(path);
  }
  return [...out].sort();
}

/**
 * The digest of an assets directory, as the baked files see it: the lines `<sha256>  ./<path>` of its files, sorted bytewise
 * by path, hashed. A file's content, a new file and a deleted one each change it. The same files as `walkAssets`: no dot-names
 * at any level, no root `_headers`/`_redirects`, regular files only (a symlink is skipped). A path with a backslash or a
 * newline is left out (the front command's `sha256sum` would write it escaped, or split it). scripts/sproutd dir_digest
 * computes the same digest from the same rules; a change here is a change there.
 */
export function assetsDigest(dir: string): string {
  const files = walkAssets(dir);
  const lines = Object.keys(files)
    .map((key) => `.${key}`)
    .filter((path) => !/[\\\n]/.test(path))
    .sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y)))
    .map((path) => `${files[path.slice(1)]!.hash}  ${path}\n`);
  return sha256(lines.join(""));
}

/**
 * The baked assets' directory when it is outside what the source hash walks (the real path), else nothing: a directory
 * inside the project is in the walk already, like any file of it.
 */
export function outsideAssetDirs(baked: { dir: string } | undefined, projectDir: string): string[] {
  if (baked === undefined) return [];
  const root = realOr(projectDir);
  const dir = realOr(baked.dir);
  const inside = dir === root || dir.startsWith(root + sep);
  return inside && !UNWALKED.has(relative(root, dir).split(sep)[0]!) ? [] : [dir];
}

/**
 * The `inputs` file of a build: one line per outside file, `<sha256>  <absolute path>`, or `missing  <path>` for one that
 * is gone, and one per outside assets directory, `dir:<digest>  <absolute path>` (assetsDigest; `dir:missing` for one that
 * is gone). The source hash (scripts/sproutd inputs_lines) reads the same files the same way, so an edit, a new file and a
 * deleted file each change the text. A path with a newline in it cannot be one line and is left out. Hashed here, right
 * after the bundle, so an edit during the (long) compile still shows up as stale.
 */
export function inputsText(paths: string[], dirs: string[] = []): string {
  const lines: string[] = [];
  for (const path of paths) {
    if (path.includes("\n")) continue;
    let digest = "missing";
    try {
      digest = sha256(readFileSync(path));
    } catch {
      // unreadable counts as missing
    }
    lines.push(`${digest}  ${path}`);
  }
  for (const dir of dirs) {
    if (dir.includes("\n")) continue;
    let digest = "missing";
    try {
      digest = assetsDigest(dir);
    } catch {
      // unreadable counts as missing
    }
    lines.push(`dir:${digest}  ${dir}`);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/**
 * The split link settings the CLI's `compileModule` passes to compile-app
 * (the CLI's `linkDefaultEnv` in its cloud deploy step: `SPROUTD_LINK_SPLIT_KB=1024`, one
 * job per core capped by free memory at 400 MB a job). Without them a large app links as one
 * translation unit on one core, which takes minutes and gigabytes. An explicit value in the
 * environment still wins, `0` (one unit) included.
 */
export function linkEnv(
  env: Record<string, string | undefined> = process.env,
  cores = availableParallelism(),
  freeBytes = availableBytes(),
): Record<string, string> {
  const out: Record<string, string> = {};
  if (env.SPROUTD_LINK_SPLIT_KB === undefined) out.SPROUTD_LINK_SPLIT_KB = "1024";
  if (env.SPROUTD_LINK_JOBS === undefined) {
    const byMemory = Math.floor(freeBytes / (400 * 1024 * 1024));
    out.SPROUTD_LINK_JOBS = String(Math.max(1, Math.min(Math.max(1, cores), byMemory)));
  }
  return out;
}

/** Memory a link can use: Linux's MemAvailable (page cache counts as reclaimable), else `free`. */
function availableBytes(): number {
  if (process.platform === "linux") {
    try {
      const kb = /^MemAvailable:\s+(\d+) kB$/m.exec(readFileSync("/proc/meminfo", "utf8"))?.[1];
      if (kb !== undefined) return Number(kb) * 1024;
    } catch {
      // no /proc: fall through
    }
  }
  return freemem();
}

/**
 * The module source the compile expects: the runtime's wrapper over the app's bundle, exactly as
 * `sproutboat build --target sproutd` writes it (transport `embedded`, `subtle: "auto"`). Whatever
 * the CLI compiles, the kit compiles: same functions, same rules, no second copy.
 */
export function generatedSource(
  project: WranglerProject,
  bundle: string,
  prelude: string,
  assets: BakedAssets | undefined,
  wrap: Wrapper,
): string {
  try {
    return wrap(
      bundle,
      prelude,
      project.baked,
      runtimeBindings(project),
      undefined,
      project.compatibilityDate,
      project.name,
      assets,
      "embedded",
      undefined,
      "auto",
    );
  } catch (error) {
    refuse("main", `the app is not a Worker the runtime can compile: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// ---------------------------------------------------------------------------
// The compile
// ---------------------------------------------------------------------------

/** Parse the last JSON object a compile driver printed (compile-app prints one, indented), or nothing. */
export function lastJson(text: string): Record<string, unknown> | undefined {
  const body = text.trim();
  // Each line that starts an object is a candidate, newest first: the driver may print other output before its verdict.
  for (let i = body.length - 1; i >= 0; i--) {
    if (body[i] !== "{" || (i > 0 && body[i - 1] !== "\n")) continue;
    try {
      const value = JSON.parse(body.slice(i));
      if (isObject(value)) return value;
    } catch {
      // not the verdict
    }
  }
  return undefined;
}

/** `build.json`: exactly the schema `sproutd serve` reads (src/sproutd-wrangler.h read_build_info). */
export function buildInfo(project: WranglerProject) {
  const b = project.bindings;
  return {
    schema: 1,
    name: project.name,
    compatibilityDate: project.compatibilityDate,
    bindings: {
      kv: b.kv,
      d1: b.d1,
      r2: b.r2,
      queues: b.queues,
      durableObjects: sorted(b.do.map((entry) => entry.binding)),
      services: sorted(b.services.map((entry) => entry.binding)),
      secrets: b.secrets,
      crons: [...b.crons],
    },
    vars: { env: project.env, baked: project.baked },
  };
}

const writeAtomic = (path: string, data: Uint8Array | string) => {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
};

/**
 * Write the folder `sproutd serve` reads: the wrangler file as given (as
 * `wrangler.jsonc`), build.json, then the module by rename. A byte-identical
 * module is left alone, as `sproutboat build` leaves it.
 */
export function writeLayout(outDir: string, project: WranglerProject, modulePath: string, inputs = "") {
  const dir = resolve(outDir);
  mkdirSync(dir, { recursive: true });
  const bytes = readFileSync(modulePath);
  const moduleHash = sha256(bytes);
  const dest = join(dir, "module.so");
  let same = false;
  try {
    same = statSync(dest).isFile() && sha256(readFileSync(dest)) === moduleHash;
  } catch {
    same = false;
  }
  rmSync(join(dir, "wrangler.json"), { force: true });
  writeAtomic(join(dir, "wrangler.jsonc"), project.text);
  writeAtomic(join(dir, "build.json"), `${JSON.stringify(buildInfo(project), null, 2)}\n`);
  writeAtomic(join(dir, "inputs"), inputs);
  if (!same) writeAtomic(dest, bytes);
  return { dir, moduleSha: moduleHash, moduleBytes: bytes.byteLength, changed: !same, files: ["module.so", "wrangler.jsonc", "build.json", "inputs"] };
}

export type CompileArgs = { wrangler: string; out: string; cache?: string };

export function parseArgs(argv: string[]): CompileArgs {
  const value = (name: string): string | undefined => {
    const at = argv.indexOf(name);
    if (at < 0) return undefined;
    const given = argv[at + 1];
    if (given === undefined || given.startsWith("--")) refuse("arguments", `${name} needs a value`);
    return given;
  };
  const known = new Set(["--wrangler", "--out", "--cache"]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      if (!known.has(arg)) refuse("arguments", `unknown argument ${arg}: compile --wrangler <file> --out <dir> [--cache <dir>]`);
      i++;
      continue;
    }
    refuse("arguments", `unexpected argument ${arg}: compile --wrangler <file> --out <dir> [--cache <dir>]`);
  }
  const wrangler = value("--wrangler");
  const out = value("--out");
  if (wrangler === undefined || out === undefined) refuse("arguments", "compile --wrangler <file> --out <dir> [--cache <dir>]");
  return { wrangler: wrangler!, out: out!, cache: value("--cache") };
}

/** Everything `compile` does, in order; returns the written folder. */
export async function compile(argv: string[], kitRoot: string = import.meta.dir): Promise<ReturnType<typeof writeLayout>> {
  const args = parseArgs(argv);
  const manifest = checkKit(kitRoot);
  // The CLI's rule for a Wrangler file's date: an older or missing one is raised to WORKERS_COMPAT_FLOOR,
  // and the compile says so on stderr with the CLI's wording.
  const project = applyCompatFloor(readProject(args.wrangler), await loadCompatFloor(kitRoot), (line) => console.error(line), args.wrangler);
  const target = kitTarget(manifest);
  const cacheRoot = resolve(args.cache ?? join(kitRoot, ".zig"));
  seedBearssl(kitRoot, cacheRoot);

  // The CLI's bundler and the runtime's wrapper: whatever `sproutboat build --target sproutd` compiles, the kit compiles.
  const bundler = await loadBundler(kitRoot);
  const projectDir = dirname(resolve(args.wrangler));
  const { code: bundle, inputs } = await bundleApp(project, bundler, projectDir);
  const commonDataEnd = generationCommonDataEnd(kitRoot);
  const baked = planAssets(
    project,
    dirname(resolve(args.wrangler)),
    Buffer.byteLength(bundle, "utf8") + Buffer.byteLength(JSON.stringify(project.baked), "utf8"),
    commonDataEnd,
  );
  // The wrapper gets the manifest and the files; where they came from is for the inputs file.
  const assets = baked === undefined ? undefined : { manifest: baked.manifest, files: baked.files };
  // The files read from outside the project: the bundle's, and the baked assets' directory when it is outside too.
  const inputsFile = inputsText(outsideInputs(inputs, projectDir), outsideAssetDirs(baked, projectDir));
  const wrap = await loadWrapper(kitRoot);
  const source = generatedSource(project, bundle, loadPrelude(kitRoot), assets, wrap);

  // The compile's own scratch tree: kept when it fails (its log names the app's compile error), removed when it does not.
  const work = mkdtempSync(join(tmpdir(), `sproutd-kit-${manifest.abi.slice(0, 8)}-`));
  const generated = join(work, "generated.js");
  writeFileSync(generated, source);
  const moduleOut = join(work, "module.so");
  try {
    const child = Bun.spawnSync(
      [process.execPath, join(kitRoot, "build/a21/compile-app.ts"), join(kitRoot, "generation"), generated, moduleOut, "--name", project.name, "--work", work],
      {
        cwd: kitRoot,
        env: { ...process.env, ...linkEnv(), SPROUTD_CACHE: cacheRoot, SPROUTD_BUN: process.execPath, SPROUTD_TARGET: target },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const stdout = child.stdout.toString();
    const stderr = child.stderr.toString();
    const verdict = lastJson(stdout);
    const status = isString(verdict?.status) ? verdict.status : undefined;
    if (child.exitCode !== 0 || status !== "admitted") {
      if (status === "abi_rejected") {
        const changed = Array.isArray(verdict?.changed) ? verdict.changed.join(", ") : "the shared runtime";
        // compile-app prints the changed units as `units`.
        const changedUnits = Array.isArray(verdict?.units) ? verdict.units : Array.isArray(verdict?.changedUnits) ? verdict.changedUnits : [];
        const units = changedUnits.length ? ` (units: ${changedUnits.join(", ")})` : "";
        if (isString(verdict?.bun))
          refuse("abi", `the app compiles the shared runtime differently from this generation in: ${changed}${units}, and ${verdict.bun}: run the compile with the Bun the generation was built with`);
        refuse(
          "abi",
          `the app compiles the shared runtime differently from this generation in: ${changed}${units}. The module would change the runtime every app shares, so it is refused; fix the app's use of the shared code`,
        );
      }
      if (status === "import_rejected") {
        const imports = Array.isArray(verdict?.imports) ? verdict.imports : [];
        const listed = imports
          .slice(0, 8)
          .map((r: unknown) => (isObject(r) && isString(r.symbol) ? `${r.symbol}${isString(r.reason) ? ` (${r.reason})` : ""}` : String(r)))
          .join("; ");
        refuse(
          "abi",
          `the app binds to ${imports.length || "some"} symbol(s) outside generation ${manifest.abi.slice(0, 8)}'s app ABI${listed ? `: ${listed}` : ""}. A module that did could break on a later generation of the same app ABI, so it is refused`,
        );
      }
      if (status === "compile_failed") {
        const compiler = Array.isArray(verdict?.compiler) ? verdict.compiler.join("\n") : "";
        // The compiler's own words name neither the assets nor the room; with baked assets the refusal does.
        const staticData = staticDataRefusal(compiler, baked?.stats, commonDataEnd, manifest.abi);
        if (staticData !== undefined) throw staticData;
        refuse(
          "compile",
          `the app did not compile for generation ${manifest.abi.slice(0, 8)}${compiler ? `:\n${compiler}` : ""}${verdict?.log ? `\nlog: ${String(verdict.log)}` : ""}`,
        );
      }
      if (status === "compile_timeout") {
        const reason = isString(verdict?.reason) ? verdict.reason : "the compile timed out";
        // Load, not the app: a crash to retry, never "refused".
        console.error(`sproutd kit: ${reason}; retry, or raise SPROUTD_COMPAT_TIMEOUT_S`);
        process.exitCode = 1;
        throw new Error(reason);
      }
      const tail = (stderr || stdout).trim().split("\n").slice(-6).join("\n");
      console.error(`sproutd kit: the compile driver failed (exit ${child.exitCode})${tail ? `:\n${tail}` : ""}`);
      process.exitCode = 1;
      throw new Error(`compile driver exit ${child.exitCode}`);
    }
    const written = writeLayout(args.out, project, moduleOut, inputsFile);
    rmSync(work, { recursive: true, force: true });
    return written;
  } catch (error) {
    // A refusal is not a partly written build; a crash keeps its scratch tree (the compile's log names the app's error).
    throw error;
  }
}

if (import.meta.main) {
  const started = performance.now();
  try {
    const written = await compile(process.argv.slice(2));
    console.log(
      JSON.stringify({
        out: written.dir,
        files: written.files,
        moduleBytes: written.moduleBytes,
        moduleSha256: written.moduleSha,
        changed: written.changed,
        compileMs: Math.round(performance.now() - started),
      }),
    );
  } catch (error) {
    if (error instanceof CompileRefusal) {
      for (const refusal of error.refusals) console.error(JSON.stringify({ reason: refusal.reason, field: refusal.field }));
      process.exit(2);
    }
    if (process.exitCode === undefined || process.exitCode === 0) console.error(String(error));
    process.exit(process.exitCode ?? 1);
  }
}
