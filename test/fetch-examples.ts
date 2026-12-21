// Fetch Cloudflare's Workers examples at the pinned commit and write the 48 handlers A5 runs.
//   bun test/fetch-examples.ts OUT_DIR
//
// The apps are never stored in this repository (owner rule: fetched at a pinned commit, not copied).
// The handler is the JavaScript tab's `export default` block of each page, else the TypeScript tab's;
// a page with no tabs (or whose JavaScript tabs are old service-worker scripts) takes its first
// `export default` block. Python, Rust and other variants are skipped. The output is byte-identical to
// the corpus A5 measured on 2026-10-19 (test/corpus/cloudflare-examples at the time).
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const DOCS_REPO = "https://github.com/cloudflare/cloudflare-docs";
/** cloudflare-docs, the commit A5 took the examples from on 2026-10-19. */
export const DOCS_SHA = "d723a5f45258449d98bbac8c9dd3e6dba4cf6ccd";
/** pages under src/content/docs/workers/examples, minus index.mdx */
const EXPECTED = 48;

const git = (cwd: string, ...a: string[]) => {
  const p = Bun.spawnSync(["git", ...a], { cwd, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode) throw new Error(`git ${a.join(" ")}: ${p.stderr.toString().slice(-600)}`);
  return p.stdout.toString().trim();
};

type Block = { lang: string; code: string };
function blocks(text: string): Block[] {
  const found: Block[] = [];
  for (const m of text.matchAll(/```(\w*)[^\n]*\n([\s\S]*?)```/g)) found.push({ lang: m[1]!.toLowerCase(), code: m[2]! });
  return found;
}
function tabBlocks(src: string, label: string): Block[] {
  const at = src.indexOf(`<TabItem label="${label}"`);
  if (at < 0) return [];
  const end = src.indexOf("</TabItem>", at);
  return blocks(src.slice(at, end < 0 ? src.length : end));
}
const LANGS = ["js", "javascript", "ts", "typescript", "tsx"];
const handler = (b: Block | undefined) => (b && LANGS.includes(b.lang) && b.code.includes("export default") ? b : undefined);
function pick(src: string): { code: string; ext: "js" | "ts" } | null {
  const js = handler(tabBlocks(src, "JavaScript").find((b) => handler(b) && !b.lang.startsWith("t")));
  if (js) return { code: js.code, ext: "js" };
  const ts = handler(tabBlocks(src, "TypeScript").find(handler));
  if (ts) return { code: ts.code, ext: "ts" };
  const any = handler(blocks(src).find(handler));
  if (any) return { code: any.code, ext: any.lang.startsWith("ts") ? "ts" : "js" };
  return null;
}

/** Fetch the pinned pages into `cacheDir` and write the handlers to `outDir`. */
export function fetchExamples(outDir: string, cacheDir?: string) {
  const out = resolve(outDir);
  const cache = resolve(cacheDir ?? process.env.SPROUTD_EXAMPLES_CACHE ?? join(out, "..", "cloudflare-docs"));
  const atPinnedCommit = () => existsSync(join(cache, ".git")) && git(cache, "rev-parse", "HEAD") === DOCS_SHA;

  if (!atPinnedCommit()) {
    rmSync(cache, { recursive: true, force: true });
    mkdirSync(cache, { recursive: true });
    git(cache, "init", "-q");
    git(cache, "remote", "add", "origin", DOCS_REPO);
    git(cache, "config", "core.sparseCheckout", "true");
    git(cache, "sparse-checkout", "init", "--cone");
    git(cache, "sparse-checkout", "set", "src/content/docs/workers/examples");
    git(cache, "fetch", "-q", "--depth", "1", "origin", DOCS_SHA);
    git(cache, "checkout", "-q", "FETCH_HEAD");
    if (!atPinnedCommit()) throw new Error(`${cache} is not at ${DOCS_SHA}`);
  }

  mkdirSync(out, { recursive: true });
  const dir = join(cache, "src/content/docs/workers/examples");
  const pages = readdirSync(dir).filter((f) => f.endsWith(".mdx") && f !== "index.mdx").sort();
  const written: string[] = [];
  for (const file of pages) {
    const id = file.replace(/\.mdx$/, "");
    const found = pick(readFileSync(join(dir, file), "utf8"));
    if (!found) { console.error(`no handler in ${file}`); continue; }
    writeFileSync(join(out, `${id}.${found.ext}`), found.code);
    written.push(`${id}.${found.ext}`);
  }
  if (written.length !== EXPECTED) throw new Error(`extracted ${written.length} handlers, expected ${EXPECTED} at ${DOCS_SHA}`);
  return { repo: DOCS_REPO, sha: DOCS_SHA, pages: pages.length, handlers: written.length, out };
}

if (import.meta.main) {
  const outArg = process.argv[2] ?? (() => { throw new Error("usage: bun test/fetch-examples.ts OUT_DIR"); })();
  console.log(JSON.stringify(fetchExamples(outArg)));
}
