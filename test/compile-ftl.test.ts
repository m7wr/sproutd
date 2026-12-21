// The Porffor child's JIT setting (SPROUTD_PORFFOR_FTL=on|off|auto): the setting's parser, the CPU count it reads (cgroup
// quota files and the affinity count stand in through parameters, so the host's own CPUs never decide a test), the one-CPU
// rule, and what a real scan puts into the child's environment.
//   bun test test/compile-ftl.test.ts
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { affinityCpus, cgroupCpuQuota, cpuListCount, parsePorfforFtl, porfforFtlOff, porfforJitEnv, scanPrograms, usableCpus } from "../vendor/toolchain/a21/compile/index";

const dirs: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "sproutd-ftl-test-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function write(path: string, body: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
}

/** A cgroup v2 tree: the process is in /work/app; `own` is that group's cpu.max, `parent` is /work's. */
function v2(own: string | undefined, parent: string | undefined) {
  const dir = scratch();
  if (own !== undefined) write(join(dir, "root/work/app/cpu.max"), `${own}\n`);
  if (parent !== undefined) write(join(dir, "root/work/cpu.max"), `${parent}\n`);
  mkdirSync(join(dir, "root/work/app"), { recursive: true });
  write(join(dir, "proc"), "0::/work/app\n");
  return { proc: join(dir, "proc"), root: join(dir, "root") };
}

describe("the setting", () => {
  test("on, off and auto; anything else is auto", () => {
    expect(parsePorfforFtl("on")).toBe("on");
    expect(parsePorfforFtl("off")).toBe("off");
    expect(parsePorfforFtl(" OFF ")).toBe("off");
    expect(parsePorfforFtl("auto")).toBe("auto");
    expect(parsePorfforFtl(undefined)).toBe("auto");
    expect(parsePorfforFtl("")).toBe("auto");
    expect(parsePorfforFtl("maybe")).toBe("auto");
    expect(parsePorfforFtl("0")).toBe("auto");
  });
});

describe("the cgroup CPU quota", () => {
  test("v2: quota over period, in CPUs; max is no limit", () => {
    const a = v2("100000 100000", undefined);
    expect(cgroupCpuQuota(a.proc, a.root)).toBe(1);
    const b = v2("50000 100000", undefined);
    expect(cgroupCpuQuota(b.proc, b.root)).toBe(0.5);
    const c = v2("400000 100000", undefined);
    expect(cgroupCpuQuota(c.proc, c.root)).toBe(4);
    const d = v2("max 100000", undefined);
    expect(cgroupCpuQuota(d.proc, d.root)).toBeUndefined();
  });

  test("v2: the lowest limit from the process's group up wins", () => {
    const a = v2("max 100000", "100000 100000");
    expect(cgroupCpuQuota(a.proc, a.root)).toBe(1);
    const b = v2("200000 100000", "100000 100000");
    expect(cgroupCpuQuota(b.proc, b.root)).toBe(1);
    const c = v2("100000 100000", "400000 100000");
    expect(cgroupCpuQuota(c.proc, c.root)).toBe(1);
  });

  test("v1: cfs quota over period; -1 is no limit", () => {
    const dir = scratch();
    write(join(dir, "root/cpu/work/cpu.cfs_quota_us"), "100000\n");
    write(join(dir, "root/cpu/work/cpu.cfs_period_us"), "100000\n");
    write(join(dir, "proc"), "12:cpu,cpuacct:/work\n4:memory:/work\n");
    expect(cgroupCpuQuota(join(dir, "proc"), join(dir, "root"))).toBe(1);
    write(join(dir, "root/cpu/work/cpu.cfs_quota_us"), "-1\n");
    expect(cgroupCpuQuota(join(dir, "proc"), join(dir, "root"))).toBeUndefined();
    write(join(dir, "root/cpu/work/cpu.cfs_quota_us"), "150000\n");
    expect(cgroupCpuQuota(join(dir, "proc"), join(dir, "root"))).toBe(1.5);
  });

  test("nothing to read is undefined", () => {
    expect(cgroupCpuQuota("/nonexistent-proc-cgroup", "/nonexistent-cgroup")).toBeUndefined();
    const a = v2(undefined, undefined);
    expect(cgroupCpuQuota(a.proc, a.root)).toBeUndefined();
    const dir = scratch();
    write(join(dir, "proc"), "garbage without colons\n");
    expect(cgroupCpuQuota(join(dir, "proc"), join(dir, "root"))).toBeUndefined();
  });
});

describe("the affinity count", () => {
  test("a kernel CPU list: ranges and singles", () => {
    expect(cpuListCount("0")).toBe(1);
    expect(cpuListCount("0-3")).toBe(4);
    expect(cpuListCount("0-3,6")).toBe(5);
    expect(cpuListCount("0,2,4-5\n")).toBe(4);
    expect(cpuListCount("")).toBeUndefined();
    expect(cpuListCount("a-b")).toBeUndefined();
    expect(cpuListCount("3-1")).toBeUndefined();
  });

  test("read from /proc/self/status text: Cpus_allowed_list; no usable line falls back to the host's own count", () => {
    const dir = scratch();
    write(join(dir, "one"), "Name:\tbun\nCpus_allowed:\t1\nCpus_allowed_list:\t0\nMems_allowed_list:\t0\n");
    expect(affinityCpus(join(dir, "one"))).toBe(1);
    write(join(dir, "four"), "Cpus_allowed_list:\t0-3\n");
    expect(affinityCpus(join(dir, "four"))).toBe(4);
    write(join(dir, "none"), "Name:\tbun\n");
    expect(affinityCpus(join(dir, "none"))).toBeGreaterThanOrEqual(1);
    expect(affinityCpus(join(dir, "missing"))).toBeGreaterThanOrEqual(1);
  });
});

describe("usable CPUs and the rule", () => {
  test("the lower of the affinity count and the quota", () => {
    expect(usableCpus(4, undefined)).toBe(4);
    expect(usableCpus(undefined, 0.5)).toBe(0.5);
    expect(usableCpus(4, 1)).toBe(1);
    expect(usableCpus(1, 4)).toBe(1);
    expect(usableCpus(undefined, undefined)).toBeUndefined();
  });

  test("auto turns FTL off at one usable CPU or fewer, and only then", () => {
    expect(porfforFtlOff("auto", 1)).toBe(true);
    expect(porfforFtlOff("auto", 0.5)).toBe(true);
    expect(porfforFtlOff("auto", 1.5)).toBe(false);
    expect(porfforFtlOff("auto", 2)).toBe(false);
    expect(porfforFtlOff("auto", 16)).toBe(false);
    // Unsure: today's behaviour (FTL on).
    expect(porfforFtlOff("auto", undefined)).toBe(false);
  });

  test("on and off win over what the host has", () => {
    expect(porfforFtlOff("off", 64)).toBe(true);
    expect(porfforFtlOff("off", undefined)).toBe(true);
    expect(porfforFtlOff("on", 1)).toBe(false);
    expect(porfforFtlOff("on", 0.25)).toBe(false);
  });

  test("the child's environment: BUN_JSC_useFTLJIT=0 or nothing", () => {
    expect(porfforJitEnv({}, 1)).toEqual({ BUN_JSC_useFTLJIT: "0" });
    expect(porfforJitEnv({}, 8)).toEqual({});
    expect(porfforJitEnv({}, undefined)).toEqual({});
    expect(porfforJitEnv({ SPROUTD_PORFFOR_FTL: "off" }, 8)).toEqual({ BUN_JSC_useFTLJIT: "0" });
    expect(porfforJitEnv({ SPROUTD_PORFFOR_FTL: "on" }, 1)).toEqual({});
    expect(porfforJitEnv({ SPROUTD_PORFFOR_FTL: "auto" }, 1)).toEqual({ BUN_JSC_useFTLJIT: "0" });
    expect(porfforJitEnv({ SPROUTD_PORFFOR_FTL: "nonsense" }, 8)).toEqual({});
  });
});

describe("a scan", () => {
  /** A scan whose compiler is a script that prints its environment and fails: the log is what the child saw. */
  async function childEnv(environment: Record<string, string>, cpus?: number): Promise<string[]> {
    const dir = scratch();
    const frozen = join(dir, "frozen");
    const interfaceBytes = '{"format": 1}\n';
    write(join(frozen, "app-0/interface.json"), interfaceBytes);
    write(join(frozen, "manifest.json"), JSON.stringify({ abi: "test", interfaceSha256: createHash("sha256").update(interfaceBytes).digest("hex") }) + "\n");
    write(
      join(frozen, "app-0/metadata.json"),
      JSON.stringify({ appUnit: "worker.js", fnBase: { "worker.js": 1 }, dbase: { "worker.js": 0 }, zbase: {}, fnrecBase: {}, fnNameOff: [0], imageEnd: 16, staticEnd: 0, funcs: [{}], globals: [] }),
    );
    write(join(frozen, "app-0/metadata.json.bin"), "");
    write(join(frozen, "app-0/shared-prelude.js"), "");
    write(join(frozen, "app-0/anchor-ns.js"), "");
    write(join(frozen, "app-0/app.js"), "");
    write(join(frozen, "app-0/worker.js"), 'if (new URL(request.url).pathname === "/runtime-init") {}\n');
    write(join(frozen, "app-0/c/porf.h"), "");
    write(join(frozen, "app-0/c/porf_main.c"), "void p_main__main(void) {\n\tp_a__mod_b();\n}\n");
    write(join(frozen, "app-0/c/worker.js.0.c"), "void p_a__mod_b(void) {\n}\n");
    const bun = join(dir, "fake-bun");
    write(bun, "#!/bin/sh\n/usr/bin/env\nexit 3\n");
    chmodSync(bun, 0o755);
    const { rows } = await scanPrograms({
      frozen,
      specs: [{ id: 0, family: "t", body: "return 1;" }],
      outDir: join(dir, "out"),
      bun,
      jobs: 1,
      slim: false,
      useCache: false,
      cacheRoot: join(dir, "cache"),
      failFast: false,
      allowRejected: new Set(),
      timeoutSeconds: 20,
      environment: { PATH: "/usr/bin:/bin", TMPDIR: dir, BUN_JSC_useFTLJIT: "1", ...environment },
      ...(cpus === undefined ? {} : { usableCpus: cpus }),
    });
    expect(rows[0]!.status).toBe("compile_failed");
    return readFileSync(join(dir, "out/app-0/compile.log"), "utf8").split("\n").filter(Boolean);
  }

  test("auto on one usable CPU: the child has BUN_JSC_useFTLJIT=0, and none of the daemon's own JSC settings", async () => {
    const env = await childEnv({}, 1);
    expect(env).toContain("BUN_JSC_useFTLJIT=0");
    expect(env).not.toContain("BUN_JSC_useFTLJIT=1");
    expect(env.some((l) => l.startsWith("SPROUTD_PORFFOR_FTL="))).toBe(false);
  });

  test("auto on a multi-core host, and on, leave the child's environment as it was", async () => {
    expect((await childEnv({}, 8)).some((l) => l.startsWith("BUN_JSC_useFTLJIT="))).toBe(false);
    expect((await childEnv({ SPROUTD_PORFFOR_FTL: "on" }, 1)).some((l) => l.startsWith("BUN_JSC_useFTLJIT="))).toBe(false);
  });

  test("off sets it on a multi-core host", async () => {
    expect(await childEnv({ SPROUTD_PORFFOR_FTL: "off" }, 8)).toContain("BUN_JSC_useFTLJIT=0");
  });
});
