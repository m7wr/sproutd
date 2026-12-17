#!/usr/bin/env bun
// Pre-publish gate for the sproutd repository (repo-split slice S11).
//
// Five checks, all on the working tree, none of them touching product code:
//   0. No closed or archived path is in the tree (see "closed paths" below).
//   1. gitleaks on the tree (not history) with .gitleaks.toml.
//   2. cargo-deny licence check for deploy/api-rs with its deny.toml.
//   3. package.json and every Cargo.toml declare license = "Apache-2.0".
//   4. The test corpora are fetched at pinned commits, not vendored, and the
//      corpus NOTICE/THIRD-PARTY files record what is vendored.
//
// Usage: bun build/prepublish-check.ts [--skip-deny] [--moved-json <file>]
//   --moved-json   the Cloud repository's MOVED.json: also fail when one of its paths exists or is missing from the list below.
// Env:   GITLEAKS=/path/to/gitleaks   (default: on PATH)
//
// Exit code 0 when every check passes, 1 when a check fails, 2 when the gate
// itself cannot run (missing tool, malformed config). Reports go to
// out/prepublish/ (git-ignored). gitleaks findings are printed as file:line and
// rule id only: never a matched value.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const OUT = join(ROOT, "out", "prepublish");

type Result = { step: string; ok: boolean; details: string[] };
const results: Result[] = [];

const ok = (step: string, details: string[] = []) => ({ step, ok: true, details });
const bad = (step: string, details: string[]) => ({ step, ok: false, details });

type Run = { code: number; out: string; err: string };
function run(cmd: string[], cwd = ROOT): Run {
  const p = Bun.spawnSync({ cmd, cwd, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? -1, out: p.stdout.toString(), err: p.stderr.toString() };
}

const short = (s: string, n = 300) => (s.length > n ? `${s.slice(0, n)}…` : s);

// List files without relying on git (the gate also runs on a copied tree that
// has no .git). Only the top-level .git, node_modules and out directories (and the
// Rust build directory of the api crate) are skipped: those are never published, and
// a directory with one of those names deeper in the tree is walked like any other.
// There is no depth cap. A symlink is not followed: it is reported by the caller.
const SKIP_TOP = new Set([".git", "node_modules", "out", "deploy/api-rs/target"]);

function walk(dir: string, visit: (rel: string, isSymlink: boolean) => void, root = ROOT): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    const rel = relative(root, p).split("\\").join("/");
    if (SKIP_TOP.has(rel)) continue;
    const st = lstatSync(p);
    if (st.isSymbolicLink()) visit(rel, true);
    else if (st.isDirectory()) walk(p, visit, root);
    else visit(rel, false);
  }
}

// ------------------------------------------------------------ closed paths --
// The closed parts of sproutd live in the Cloud repository; archived notes and
// bench data live in the read-only archive and in object storage. None of them
// may be in this tree. The moved files are listed here by the sha256 of their
// path (Cloud's MOVED.json is the source), so the gate fails on a file coming
// back without this tree naming each one. Whole directories and the archived
// files are listed plainly.
const CLOSED_DIRS = ["deploy/adapter-rs", "prototype", "history"];
const CLOSED_FILES = [
  "docs/moved-to-cloud.md",
  ".github/workflows/quota-release.yml",
  "STAGE-A.md",
  "RESEARCH.md",
  "PORFFOR-UPGRADE.md",
  "ASYNC-IO.md",
  "docs/porffor-alpha-23.md",
  "docs/porffor-alpha-24.md",
  "docs/python-leftovers.md",
  "build/requalify.sh",
  "deploy/store-rs/MOVED.md",
];
// benchmarks/ is archived as a whole, at any depth. Only a top-level benchmarks/release/ harness may come back.
const BENCH_ALLOWED = "benchmarks/release/";
// sha256 of the lower-cased path of each moved file (case variants are caught by lower-casing the tree's path before hashing).
const MOVED_PATH_SHA256 = new Set<string>([
  "01c464e3650f85e0696c3028493f32ee2be589e045b1940e7349b53fd455d566",
  "0f52905e5088c23a462e1f550dcc15dbc29d42b22926122a5321625dc325f20d",
  "0fe8c5bd18c3ed8d0197ec4f4d41c5fca264810c56562156131318d5a372dc63",
  "12d6ef8b49f8b9560aed8a5684636b2e6af78a17cae877e8dff4ec4e548f409b",
  "13ef943cb07901fac4ab0b67cbb22a49c1e777fa4183d3cd642fd0305cecb0b6",
  "15f4b76ccf092ab6a846c42edf1423a1c9f173b97c8e48124935f3c5ccb0e668",
  "1b02340635957e94fe4e819cee4e9ed75d0991f58d3b0a217f42c7e3af3202f2",
  "1b7133a9d6b325a53638bcb7ac14c3ead584758d67d95ecbf84c668b677bc872",
  "222643bdea2f3a317597e89531c4ee621abb84349ec47099293a6d976d37c9c1",
  "227fdaebf13f5b35e49cb9b921ff06ceda14aa32a4527e8165c5fa2be42cb79a",
  "31883da865946650fa00280b6e99ffaf47ecfa1c34c6eff441754329a4c3eda9",
  "36fd04cb85429dbeecdb5a690098c801df8bb87146cabce88c76046ebb766cd0",
  "375afe2763d7363e6e2f02da2fc64721baebecf64f9e2ce95fdfb274bb865f60",
  "3c1747c41f3e92756884ddee97ce3ff9275cd0821e3b42f1bc6521bc3a707caf",
  "3df432dd400a60eaa41f513b4468828c5dd5ac15895dd2dd6c585c2b364d7480",
  "403d5ed784cf8ac16c31141fc1c2b3515f4112ab390da8426b977f8ca18252df",
  "41a6a9b7c83e592ae65c68e9b8c39436c76bfaeab59520475f32031a30f08192",
  "42211a2af5e3d51d0bb340b5e85cded25998b5d0b22a252b80b3b4fde2253774",
  "464be691d09908a90bc9efa272a45cc28556abe535529d18ba64ffa9d5cf649f",
  "4ca4aa43761b1f36f1de57d62cfbffee59cefb97a71215335eaa0bc0e610bb63",
  "4f18fe5fdbb16d8ffebdca38714dcce3004e61daaf42fb81c904ae1dee3e40f5",
  "4f3a742bcdcaeead607d2f564428e182e1452121ea9e1fadf08b3527a1f85c24",
  "676d2adbd0a9d437a967937d0c463e3f79afd1362b2b3521b63f6dd8474d5f7a",
  "685edb8abb22db0fa164414defb11749491881d8de1cd441ccd49a348ede1716",
  "6878cf0cb95a55540c448d4fb9681f0d3eeb8d7462c8a41043aa236390553ca8",
  "6a6d2dfa6c70c30470ddb2b6d9e2fa7ddf224cbddfc4f7a3017e56b74d082018",
  "6fabf968b21558f65db7e46081d41d27acfef5c681975ee91d236b7f5b612a23",
  "744a23887634f2f084cdeca67ff9f9765514148c4f21f13c44f7568552d6ae49",
  "745c7dd13caf1471b837f7331f58a738539042ad25ce167a2fdc943945146788",
  "76edbcf57c3f5d3edc63f30e72f45ae1e0e5353062ffae2baeb3524941663f3e",
  "77d92d784af027d34f951d375d98f7cb0ef2465a33a50f4b8a4022cbd0829e1b",
  "891ef7f756fb1e4463f044176d7c061d32711c3a088fd5768a80f1c374196393",
  "8c1e43508a9884fc325b09ed7931737515e293c587718fdb348394d732fe3742",
  "9b68e9c711f2be61b6ef70f5090db7c9be5f7e2c1758fdcd8be7acdf10405840",
  "a15c77e56751204e6ac8b05cee659e55f2b5b7eda3a77d52df101a1d46aa76d8",
  "a391f95e0c1bf9e022fc10d0127d61e47a0954404eb433c80ab1571f3b8ef537",
  "a5da0cdb3a977edd372c14b133f9fd38790c9c7deea1ed999f9be0cc248f5d47",
  "a7e046ea24eebabe0de5c5d43d1a0eea6e03c715343551d9574c9e2237090ca0",
  "aecadb15162270ac1034720983221622c6c821065a8a8f97c13dcdbfc82b9090",
  "aee3533b0ab1fb20115e5f6f6f570d18394a442226807c699a23a312389d5568",
  "b58d590ef05b221976c5888344a8f35eb7aa479968b15da6b9ab311ef4a526ff",
  "b722aae8c96c0af30aaa894e9f6e9a58bf78e9a73f522864a66909eba56a89ed",
  "bb207d052e299a37cce73f8b1face9a6bda211bdfcdd9cc40b2742bae2063d5d",
  "e022924459a9fd1a000e1991b786f653b75a74e0227384c47ae5139681202a77",
  "e60a52536875f663b852b66e76a5a40c2511da1d269960170d8220ce77abb68c",
  "ec6d6502d9eb82db9983aec6735a2b6af859aa337af9b35812a6026b78b4827e",
  "ecf96127e33982f0819ed0f015af8c1601bd74558116587f563b6020842a6c5c",
  "f3189a9ff79d84288f1af548a216a4ea52a69bae3fe651de93cd70c317dbedb3",
  "f7b153d6195132fb5ba16abbe9d79e3d6ed1b04a966249a863adc436dd1dee05",
  "f7f1dec644d6a9d6f2949356a0beb38513f11b26dc0e1d6ce6d4c2238ce42710",
  "fcc4876a2f19a8342b3db8b43bb3acb8c306cb276689fa15def8f2c60beb5eca",
  "fcf15fd58fb26ae5ef3d19bbc3314f6ac22fa9f5523c6fe1a54188db8007cf5b",
  "ff1bba44fecb6462cf1420ee36ca3ef08601304bcb0a186d9563b172b6782b5d",
]);
// Two moved files (deploy/adapter-rs/.gitignore and rustfmt.toml) have the same bytes as the open crate's own boilerplate
// (deploy/api-rs/.gitignore, rustfmt.toml), so their content is not a signal: they are caught by path only.
const SHARED_BOILERPLATE_SHA256 = new Set<string>([
  "b53ee26e6ff1da219b0563333a76d2c9ec19eec713d6ee54e11a1edacb0e9f3d",
  "c9511f04fe1c6229c42e745918ce10179dbbe5d70eba82e43a4412a33d2f7f5a",
]);
// sha256 of the content of each moved file (MOVED.json's files[].sha256) and of the other closed test removed from this tree:
// a moved file saved under another name or in another directory is still caught.
const MOVED_CONTENT_SHA256 = new Set<string>([
  "0109da6e45a5e5d9220b4c8db168725830e0dc39089f5374c81212051e66adf2",
  "081e78ec40bb11a43cd3bfddb2b07c7d292fbc11bb72acee34c22a60cd256132",
  "0c3dea47beccadd6977dd301fbabd7dda4f7126cb6d2d24d803c12d6c7fcf439",
  "10a60b820b731f959d5732b30d606742469a7478a9b2e34a057324b3bda3dcc0",
  "10c2b3c1e3476e090f0a2f77a9e0ae8394ba45ae641ec38c778cfca725df3337",
  "159d670c0e458a38e32b566f0bb5f0408e014640238e5140f34e8f1ad448c9ce",
  "16671939b971e5107cc98a3707307e494a0d48bbaff3fc257d032c4adaa2fe89",
  "1a76f813545cec7cb85f468f3446f171c6adf055a97268b0cbe46ed55d7ba091",
  "1c8ef81fe585e1524db57ddc8e76c1a89ab7987d7b6ca15cc0e2358b413d7eb7",
  "204cc1f8a2039a1d9f4b277162cf13728180e383dea8f41ae010f51bdfed5705",
  "24403a9774ea1a2504637349d907762dd4ab9ec36c998135b0f4f35b59079c89",
  "26604ffe76986fd3389a8c712875858c3383c8ef6a136825091bc5a5092f5306",
  "2b42168061a3e1389ac12bb79be011b861c9d4779151d4802f13da2a62bd1599",
  "2f711b0b79299940d4a9fae8cf0f9a9f457c69a81bcc46910a021a5f3c318c66",
  "3056b532e88275e1fe089b1703d1b0eb48300a7b608586c522cf447175cfbdec",
  "3a9feb0b661d99542d30207ca90e8ccef49e4bd354d79653be470705dd119e6b",
  "3e05cab301e597c91416a177d094d27209068ee6e4c429d1a5a3f22201222df7",
  "3fef4873a6688e2a537d8084e9a01c48d55b84bf8d8860a55b8380c97789da7b",
  "412a8b9ae8b3ad60253a4fe9a189389140ab7d3814a5122eba088b6503c1d4af",
  "42f747d905709b54078f543c1547207e8e4c83650920b3a97a456f3718fece96",
  "43168b8998486255eaac01102ad16fd7c9668a3c16ed6bdf9f35a47b05efbf38",
  "505859ba221023708567fc37029cbaa00d2cc6ba20745954332a98f4d229b27c",
  "507115351e66b5e1f0b7ed7279fc19368d9e08a05c0ffbe03eb915895cdbfb50",
  "5094abcb3749dc559a8ea175102a7dff150e2f20d6e69e2b8ffac4d565151734",
  "52c1442283977c3081904d8d103118629640d1eed6a06510af6b054232573235",
  "56ddbd74323e90a1018eed025ac054bf2e08fe076b52d6f0ef7dbd36e1ea838d",
  "5efc1349d75d32a95909a148ff8fa8506f73a4d7ab0c39153a50839d82a45902",
  "63ab7555fbce9d0e5afef93169fa4f79b551baa46d10df8cd5423dbe27ba5e67",
  "6859408b1d143da27197e469387e0d22dd7d894993c8e06a405a3bbc3053f12f",
  "6cd29dbbcf530a4e77d8e5cad6ddb386ea009d4e6703c1fc611df9e45a51b104",
  "6e12c7efedec702df638893b97c22bb9948d03c5b98665430f97dc1b1ccdbe29",
  "71edefae4d71f055c024dc39acc7b325642df62f74f014a944330f994bd6bbff",
  "72d86c04ce6fd81d5a577d54c973a1df7e21970511c6c715c0219653e483857e",
  "735b105c0d3f85dd3652ee4b81745b926fe2fa0b86d1e3069922109d4aa4f994",
  "76baf8c88c94352e48d645cd2e8ae2d3bf69c8a461a044958d6e5ebeb18a5460",
  "77546cf15ac2ea0866c07f37a0cca9141947314f58a1d0ad43b61463391fc333",
  "7e8650a52d6c1d9739645dd6662b25fa4d2ff84aea6c710c58a89540ce2ef509",
  "846022e59c585e5285994bfeeb341349f16e9e1e36a3add60898e05efffd5d14",
  "87aaa1f8ce108b911dee3f090cd735c23b52dea2159fa215e356f8392dacff27",
  "894bc6ab5b94ea6bb4b89e9bd47fe151e000ee90ba7a95c9e8651f41a1891013",
  "8d4d445df325762ce79b88e8db43848d21b2a7cf463d66b3f09ec0de1ef05e84",
  "943f8c58b2cd62dc63c1f4c6b237bdf4c4833e2a11a709d1911d24c63ef6c691",
  "964eca90d3c5c1c69f09535710a23383565c6dba550283d7d79664dd22e851b8",
  "99fdb9a81582cd068c736ac0f3c731e53debb80cecfdd27bfd30568d37b8659b",
  "9ca652c8aac541e128100b21d9a5ad802a19fe60709b7a4c07a0c73667e978ce",
  "9f75063a8f1ac6ad6bbaa3230bc236127404e9b667b631143b327a4e5f5cb4a3",
  "a1240974f460b9cb2e4ab4d73d95b6682fe7cb0e343aeeae5f2afbd2ee47fcdf",
  "a32ce040755fdfbcd5604f834b4083e9d3e5a67a838168c08292bea2a3daebfe",
  "a675ea5975fab175b506b07f1744e8821f5844b9eb4fe1699d1ad88629b8d2da",
  "b86484a448da002ab974f766f1997e679dc6d971b6b450b944017d146635520c",
  "be0a0c161786c9d2c7a11ad7eaf0d6a1a0e9d0ee2fb0b0352fe74b2a5731407c",
  "c19d4fecec57b15916bf7886670f2f0706440b9128b340ce66cec7c1b2dac1e8",
  "c31d7b2a344f3b62de71fb14490267442f2a0b1128b7bd9e730fe1215239feb7",
  "e142193b460a08ff883d40b49fc600c5ef255074854da5568ee8475a0cdd5270",
  "e2b72cd79e30710711ae45278dc7a4e1a8d26916513e37cae7bb81c2284d2f35",
  "e4deea8e7b30001ba1aa6013d54d1fe8bfe6e226aa714ff3b8a78f315b0f3e68",
  "f37d2c68a53fa8638ad1c2b20e02f9df90503886fe3dfe8171d36b015438e3e1",
]);
const sha = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");

// Names that must not appear anywhere in the tree, in any case and at any depth. The first
// match decides. These are the names the closed parts use (hostile tests, the quota
// product, the hardened sandbox, the closed fixtures, design notes and reviews).
const CLOSED_NAME_PATTERNS: [RegExp, string][] = [
  [/hostile/i, "a hostile test or fixture"],
  [/quota/i, "a quota file"],
  [/^proof-native-/i, "a closed proof fixture"],
  [/^data-helper-/i, "a closed data-helper test"],
  [/^sandbox-hardened/i, "the hardened sandbox"],
  [/^\d{3}-.*\.md$/i, "a numbered design or review note"],
  [/^architecture-review/i, "a review note"],
  [/red-team/i, "a red-team note"],
];
// Directory or file path parts that must not appear, in any case and at any depth.
const CLOSED_PATH_PARTS = [/(^|\/)[^/]*adapter-rs[^/]*(\/|$)/i];
// Paths (lower case) that match a pattern above on purpose. None today: add one with a reason.
const NAME_ALLOWED = new Set<string>([]);

export function closedPathIssues(movedJson?: string, root = ROOT, contentHashes: ReadonlySet<string> = MOVED_CONTENT_SHA256, pathHashes: ReadonlySet<string> = MOVED_PATH_SHA256): string[] {
  const issues: string[] = [];
  const files: { rel: string; symlink: boolean }[] = [];
  walk(root, (rel, symlink) => files.push({ rel, symlink }), root);
  const lowerFiles = CLOSED_FILES.map((c) => c.toLowerCase());
  const lowerDirs = CLOSED_DIRS.map((d) => d.toLowerCase());
  for (const { rel, symlink } of files) {
    const posix = rel;
    const lower = posix.toLowerCase();
    const base = lower.slice(lower.lastIndexOf("/") + 1);
    if (symlink) {
      issues.push(`${posix}: a symlink (the gate does not follow them; use a file)`);
      continue;
    }
    const content = sha(readFileSync(join(root, posix)));
    if (contentHashes.has(content)) issues.push(`${posix}: has the content of a file that moved to the Cloud repository`);
    else if (pathHashes.has(sha(lower))) issues.push(`${posix}: a file that moved to the Cloud repository`);
    else if (lowerFiles.includes(lower)) issues.push(`${posix}: not part of the public tree`);
    else if (lowerDirs.some((d) => lower.startsWith(`${d}/`))) issues.push(`${posix}: not part of the public tree`);
    else if (lower.startsWith("benchmarks/") && !lower.startsWith(BENCH_ALLOWED)) {
      issues.push(`${posix}: benchmarks/ is archived (only ${BENCH_ALLOWED} may be here)`);
    } else if (!NAME_ALLOWED.has(lower)) {
      const part = CLOSED_PATH_PARTS.find((re) => re.test(lower));
      const byName = CLOSED_NAME_PATTERNS.find(([re]) => re.test(base));
      if (part) issues.push(`${posix}: a closed or archived path name`);
      else if (byName) issues.push(`${posix}: ${byName[1]} (a closed name)`);
    }
  }
  for (const d of CLOSED_DIRS) if (existsSync(join(root, d))) issues.push(`${d}/: the directory must not exist`);
  if (movedJson) {
    try {
      const moved = (JSON.parse(readFileSync(movedJson, "utf8")) as { files?: { path: string; sha256?: string }[] }).files ?? [];
      if (moved.length === 0) issues.push(`${movedJson}: no files listed`);
      for (const { path, sha256 } of moved) {
        if (existsSync(join(root, path))) issues.push(`${path}: listed in MOVED.json but present`);
        if (!MOVED_PATH_SHA256.has(sha(path.toLowerCase()))) issues.push(`a MOVED.json path is not in MOVED_PATH_SHA256 (add the sha256 of its lower-case path): ${path}`);
        if (sha256 && !MOVED_CONTENT_SHA256.has(sha256) && !SHARED_BOILERPLATE_SHA256.has(sha256)) issues.push(`a MOVED.json file is not in MOVED_CONTENT_SHA256 (add its sha256): ${path}`);
      }
    } catch (e) {
      issues.push(`could not read ${movedJson}: ${short(String(e))}`);
    }
  }
  return issues.sort();
}

function checkClosedPaths(movedJson?: string): Result {
  const issues = closedPathIssues(movedJson);
  const shown = issues.slice(0, 50);
  if (issues.length > 50) shown.push(`… ${issues.length - 50} more`);
  return issues.length
    ? bad("closed paths", [`${issues.length} path(s) that must not be in the public tree`, ...shown])
    : ok("closed paths", ["no moved, closed or archived path is present"]);
}

// ---------------------------------------------------------------- gitleaks --
type Leak = { RuleID?: string; File?: string; StartLine?: number; EndLine?: number };
const secretFields = new Set(["Secret", "Match", "Author", "Email"]);

function runGitleaks(): Result {
  const bin = process.env.GITLEAKS || Bun.which("gitleaks");
  if (!bin) return bad("gitleaks", ["gitleaks is not installed; set GITLEAKS or put it on PATH (see docs/prepublish.md)"]);

  const version = run([bin, "version"]).out.trim();
  const m = version.match(/(\d+)\.(\d+)\.(\d+)/);
  // `gitleaks dir` replaced `detect --no-git` in 8.19.
  const modern = !m || Number(m[1]) > 8 || (Number(m[1]) === 8 && Number(m[2]) >= 19);
  const report = join(OUT, "gitleaks.json");
  const common = [
    "--config", join(ROOT, ".gitleaks.toml"),
    "--report-format", "json",
    "--report-path", report,
    "--no-banner",
    "--redact",
    "--exit-code", "0",
  ];
  const args = modern ? [bin, "dir", ROOT, ...common] : [bin, "detect", "--no-git", "--source", ROOT, ...common];
  const r = run(args);
  if (r.code !== 0 || !existsSync(report)) {
    return bad("gitleaks", [`gitleaks could not scan the tree (exit ${r.code})`, short(r.err.trim() || r.out.trim())]);
  }

  let leaks: Leak[];
  try {
    const raw = readFileSync(report, "utf8").trim();
    leaks = raw ? (JSON.parse(raw) as Leak[]) : [];
  } catch (e) {
    return bad("gitleaks", [`could not parse ${relative(ROOT, report)}: ${short(String(e))}`]);
  }
  // Defence in depth: even if a future report shape added a secret field, print
  // only the allowlisted keys below.
  for (const l of leaks) for (const k of Object.keys(l)) if (secretFields.has(k)) delete (l as Record<string, unknown>)[k];
  writeFileSync(report, `${JSON.stringify(leaks, null, 2)}\n`);

  const found = leaks.filter((l) => typeof l.RuleID === "string");
  const byRule = new Map<string, number>();
  for (const l of found) byRule.set(l.RuleID!, (byRule.get(l.RuleID!) ?? 0) + 1);
  const counts = [...byRule.entries()].sort((a, b) => b[1] - a[1]).map(([rule, n]) => `${rule}: ${n}`);
  if (found.length === 0) return ok("gitleaks", [`${version || "gitleaks"} · 0 findings · report ${relative(ROOT, report)}`]);
  const lines = found.slice(0, 50).map((l) => `${l.File ?? "?"}:${l.StartLine ?? "?"} ${l.RuleID ?? "?"}`);
  if (found.length > 50) lines.push(`… ${found.length - 50} more, see ${relative(ROOT, report)}`);
  return bad("gitleaks", [`${found.length} finding(s) by rule — ${counts.join(", ")}`, ...lines]);
}

// --------------------------------------------------------------- cargo-deny --
function runCargoDeny(): Result {
  const crate = join(ROOT, "deploy", "api-rs");
  if (!existsSync(join(crate, "Cargo.toml"))) return bad("cargo deny", ["deploy/api-rs/Cargo.toml is missing"]);
  if (!existsSync(join(crate, "deny.toml"))) return bad("cargo deny", ["deploy/api-rs/deny.toml is missing"]);
  const cargo = Bun.which("cargo");
  if (!cargo) return bad("cargo deny", ["cargo is not installed"]);
  if (!Bun.which("cargo-deny")) return bad("cargo deny", ["cargo-deny is not installed (cargo install cargo-deny --locked)"]);

  const log = join(OUT, "cargo-deny.log");
  const p = Bun.spawnSync({
    cmd: [cargo, "deny", "check", "licenses"],
    cwd: crate,
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = `${p.stdout.toString()}${p.stderr.toString()}`;
  writeFileSync(log, text);

  // cargo-deny prints one `error[<check>]: <text>` or `warning[...]` block per
  // finding; the crate is named in the text. Count by check and list the short
  // texts only (no secret values exist here, but keep the report terse).
  const findings = [...text.matchAll(/^(error|warning)\[([\w-]+)\]: (.+)$/gm)].map((m) => ({
    level: m[1]!,
    kind: m[2]!,
    text: m[3]!.trim(),
  }));
  const errors = findings.filter((f) => f.level === "error");
  const warnings = findings.filter((f) => f.level === "warning");
  const counts = new Map<string, number>();
  for (const f of errors) counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1);
  const summary = [...counts.entries()].map(([k, n]) => `${k}: ${n}`).join(", ");
  if (p.exitCode === 0) {
    return ok("cargo deny", [
      `licences: 0 rejected crates${warnings.length ? ` · ${warnings.length} warning(s)` : ""}`,
      `log ${relative(ROOT, log)}`,
    ]);
  }
  const detail = [`${errors.length} licence error(s)${summary ? ` — ${summary}` : ""}`];
  const lines = [...errors.slice(0, 10).map((f) => short(`${f.kind}: ${f.text}`, 200)),
                 ...warnings.slice(0, 5).map((f) => short(`warning ${f.kind}: ${f.text}`, 200))];
  return bad("cargo deny", [...detail, ...lines, `log ${relative(ROOT, log)}`]);
}

// ------------------------------------------------------------ licence fields --
const LICENCE = "Apache-2.0";

function licenceFieldIssues(): string[] {
  const issues: string[] = [];
  const pkgPath = join(ROOT, "package.json");
  if (!existsSync(pkgPath)) {
    issues.push("package.json is missing");
  } else {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { license?: string };
      if (pkg.license !== LICENCE) issues.push(`package.json license: ${pkg.license === undefined ? "missing" : JSON.stringify(pkg.license)} (expected "${LICENCE}")`);
    } catch (e) {
      issues.push(`package.json is not valid JSON: ${short(String(e))}`);
    }
  }

  const manifests: string[] = [];
  walk(ROOT, (rel) => {
    if (rel === "Cargo.toml" || rel.endsWith("/Cargo.toml")) manifests.push(rel);
  });
  if (manifests.length === 0) issues.push("no Cargo.toml found");
  manifests.sort();
  for (const rel of manifests) {
    const text = readFileSync(join(ROOT, rel), "utf8");
    const pkgBlock = text.split(/^\[/m).find((b) => b.startsWith("package]")) ?? "";
    const field = pkgBlock.match(/^\s*license\s*=\s*"([^"]+)"/m);
    const licenceFile = /^\s*license-file\s*=/m.test(pkgBlock);
    if (field?.[1] === LICENCE) continue;
    if (licenceFile) {
      issues.push(`${rel}: license-file instead of license = "${LICENCE}"`);
    } else {
      issues.push(`${rel}: license ${field?.[1] ? JSON.stringify(field[1]) : "missing"} (expected "${LICENCE}")`);
    }
  }
  return issues;
}

function checkLicenceFields(): Result {
  const issues = licenceFieldIssues();
  return issues.length ? bad("licence fields", issues) : ok("licence fields", ["package.json and every Cargo.toml say Apache-2.0"]);
}

// ----------------------------------------------------------------- corpora --
function checkCorpora(): Result {
  const details: string[] = [];
  const failures: string[] = [];
  const warnings: string[] = [];

  // 1. The Cloudflare examples are fetched at a pinned commit, never vendored.
  const fetcher = join(ROOT, "test", "fetch-examples.ts");
  if (!existsSync(fetcher)) {
    failures.push("test/fetch-examples.ts is missing; cannot verify the Cloudflare pin");
  } else {
    const src = readFileSync(fetcher, "utf8");
    const repo = src.match(/DOCS_REPO\s*=\s*"([^"]+)"/)?.[1];
    const sha = src.match(/DOCS_SHA\s*=\s*"([0-9a-f]{40})"/)?.[1];
    if (repo !== "https://github.com/cloudflare/cloudflare-docs") failures.push(`test/fetch-examples.ts DOCS_REPO is ${repo ?? "missing"}`);
    if (!sha) failures.push("test/fetch-examples.ts has no 40-hex DOCS_SHA pin");
    if (repo && sha) details.push(`cloudflare examples fetched from ${repo.replace("https://github.com/", "")} at ${sha}`);
  }

  // 2. No copied Cloudflare example corpus in the published tree.
  const vendored = join(ROOT, "test", "corpus", "cloudflare-examples");
  if (existsSync(vendored)) failures.push("test/corpus/cloudflare-examples is vendored; fetch it at the pin instead");

  // 3. benchmarks/ is archived and fails the closed-paths check above; a
  //    benchmarks/release/ harness must not carry copied handlers either.
  const releaseHandlers = join(ROOT, "benchmarks", "release", "handlers");
  if (existsSync(releaseHandlers)) failures.push("benchmarks/release/handlers holds copied handlers; fetch them at the pin instead");

  // 4. Any vendored corpus is recorded with its licence.
  for (const doc of ["NOTICE.md", "THIRD-PARTY.md"]) {
    const p = join(ROOT, "test", "corpus", doc);
    if (!existsSync(p)) {
      failures.push(`test/corpus/${doc} is missing`);
      continue;
    }
    const text = readFileSync(p, "utf8");
    if (doc === "NOTICE.md" && !/CC-BY-4\.0|CC BY 4\.0/.test(text)) failures.push("test/corpus/NOTICE.md does not record the Cloudflare examples licence");
    if (doc === "THIRD-PARTY.md" && !/MIT/.test(text)) failures.push("test/corpus/THIRD-PARTY.md does not record the second corpus licences");
  }

  // 5. Every top-level directory under test/corpus is described by the notice.
  const noticePath = join(ROOT, "test", "corpus", "NOTICE.md");
  if (existsSync(noticePath)) {
    const notice = readFileSync(noticePath, "utf8");
    const entries = readdirSync(join(ROOT, "test", "corpus"), { withFileTypes: true });
    for (const e of entries) {
      if (!e.name.endsWith(".md") && !notice.includes(e.name.replace(/\.(json|js)$/, ""))) {
        failures.push(`test/corpus/${e.name} is not described in test/corpus/NOTICE.md`);
      }
    }
  }

  const all = [...details, ...failures, ...warnings.map((w) => `warning: ${w}`)];
  return failures.length ? bad("corpora", all) : ok("corpora", all);
}

// -------------------------------------------------------------------- main --
function main(): never {
  mkdirSync(OUT, { recursive: true });
  const skipDeny = process.argv.includes("--skip-deny");
  const movedIdx = process.argv.indexOf("--moved-json");
  const movedJson = movedIdx >= 0 ? process.argv[movedIdx + 1] : undefined;
  if (movedIdx >= 0 && !movedJson) {
    console.error("--moved-json needs a file argument");
    process.exit(2);
  }
  results.push(checkClosedPaths(movedJson));
  results.push(runGitleaks());
  results.push(skipDeny ? ok("cargo deny", ["skipped (--skip-deny)"]) : runCargoDeny());
  results.push(checkLicenceFields());
  results.push(checkCorpora());

  const failed = results.filter((r) => !r.ok);
  console.log("pre-publish gate\n");
  for (const r of results) {
    console.log(`${r.ok ? "ok  " : "FAIL"} ${r.step}`);
    for (const d of r.details) console.log(`       ${d}`);
  }
  console.log(`\n${failed.length === 0 ? "PASS" : `FAIL — ${failed.length} check(s) need attention`}`);
  process.exit(failed.length === 0 ? 0 : 1);
}
if (import.meta.main) main();
