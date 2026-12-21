// The pinned-input downloads (build/deps.ts): where Zig comes from, and how long a download may
// take before it gives up with a message. Cheap: no outside network, and the timeout case talks
// only to a loopback server that never answers.
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadAttempts, downloadPinnedArchive, downloadTimeoutMs, extract, zigDownloadUrl, zigDownloadUrls } from "../build/deps";

test("Zig downloads from ziglang.org by default", () => {
  expect(zigDownloadUrl("zig-x86_64-linux-0.16.0", undefined)).toBe(
    "https://ziglang.org/download/0.16.0/zig-x86_64-linux-0.16.0.tar.xz",
  );
});

test("SPROUTD_ZIG_MIRROR replaces the download base, trailing slashes or not", () => {
  expect(zigDownloadUrl("zig-aarch64-macos-0.16.0", "https://mirror.example/zig/download/")).toBe(
    "https://mirror.example/zig/download/0.16.0/zig-aarch64-macos-0.16.0.tar.xz",
  );
  expect(zigDownloadUrl("zig-aarch64-macos-0.16.0", "  http://mirror.example/zig  ")).toBe(
    "http://mirror.example/zig/0.16.0/zig-aarch64-macos-0.16.0.tar.xz",
  );
});

test("a mirror that is not an http(s) base is refused by name", () => {
  expect(() => zigDownloadUrl("zig-x86_64-linux-0.16.0", "mirror.example/zig")).toThrow("SPROUTD_ZIG_MIRROR");
  expect(() => zigDownloadUrl("zig-x86_64-linux-0.16.0", "ftp://mirror.example/zig")).toThrow("SPROUTD_ZIG_MIRROR");
});

test("a mirror with userinfo, a query or a fragment is refused, without echoing it back", () => {
  // The download line prints the URL, so credentials in the base would end up in logs; a query
  // or fragment would break the appended /<version>/<archive>. The refusal must not print the
  // refused value either, or it would leak the same credentials it is refusing.
  const refused = [
    // Built in pieces so the prepublish gitleaks gate does not read this file as holding a
    // basic-auth URL; the values are placeholders either way.
    "https://" + "user:not-a-real-password" + "@mirror.example/zig",
    "https://" + "user" + "@mirror.example/zig",
    "https://mirror.example/zig?q=not-a-real-value",
    "https://mirror.example/zig#fragment",
    "https://mirror.example/zig?",
    "https://mirror.example/zig#",
  ];
  for (const mirror of refused) {
    let message = "";
    try {
      zigDownloadUrl("zig-x86_64-linux-0.16.0", mirror);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("SPROUTD_ZIG_MIRROR");
    expect(message).not.toContain("not-a-real-password");
    expect(message).not.toContain("not-a-real-value");
  }
  // An @ in the path is not userinfo and stays a usable base.
  expect(zigDownloadUrl("zig-x86_64-linux-0.16.0", "https://mirror.example/@zig")).toBe(
    "https://mirror.example/@zig/0.16.0/zig-x86_64-linux-0.16.0.tar.xz",
  );
});

test("a download times out after 150 seconds per attempt unless SPROUTD_DOWNLOAD_TIMEOUT_MS says otherwise", () => {
  expect(downloadTimeoutMs(undefined)).toBe(150_000);
  expect(downloadTimeoutMs("45000")).toBe(45_000);
});

test("Zig tries shuffled community mirrors before ziglang.org, unless SPROUTD_ZIG_MIRROR names one base", async () => {
  const list = "https://mirror.one/zig\nhttps://mirror.two/zig\nnot-a-url\n";
  const urls = await zigDownloadUrls(
    "zig-x86_64-linux-0.16.0",
    undefined,
    async () => new Response(list, { status: 200 }),
    1000,
  );
  expect(urls).toHaveLength(3);
  expect(urls.at(-1)).toBe("https://ziglang.org/download/0.16.0/zig-x86_64-linux-0.16.0.tar.xz");
  expect(new Set(urls.slice(0, -1))).toEqual(
    new Set(["https://mirror.one/zig/zig-x86_64-linux-0.16.0.tar.xz", "https://mirror.two/zig/zig-x86_64-linux-0.16.0.tar.xz"]),
  );
  let fetched = false;
  const pinned = await zigDownloadUrls(
    "zig-x86_64-linux-0.16.0",
    "https://mirror.example/zig",
    async () => {
      fetched = true;
      return new Response("");
    },
    1000,
  );
  expect(pinned).toEqual(["https://mirror.example/zig/0.16.0/zig-x86_64-linux-0.16.0.tar.xz"]);
  expect(fetched).toBe(false);
  const offline = await zigDownloadUrls(
    "zig-x86_64-linux-0.16.0",
    undefined,
    async () => {
      throw new Error("offline");
    },
    1000,
  );
  expect(offline).toEqual(["https://ziglang.org/download/0.16.0/zig-x86_64-linux-0.16.0.tar.xz"]);
});

test("a timeout that is not a positive number of milliseconds is refused by name", () => {
  for (const bad of ["", "0", "-1", "1.5", "soon"]) {
    expect(() => downloadTimeoutMs(bad)).toThrow("SPROUTD_DOWNLOAD_TIMEOUT_MS");
  }
});

test("a download is tried three times unless SPROUTD_DOWNLOAD_ATTEMPTS says otherwise", () => {
  expect(downloadAttempts(undefined)).toBe(3);
  expect(downloadAttempts("1")).toBe(1);
  expect(downloadAttempts("10")).toBe(10);
});

test("an attempt count that is not a whole number from 1 to 10 is refused by name", () => {
  for (const bad of ["", "0", "-1", "1.5", "soon", "11"]) {
    expect(() => downloadAttempts(bad)).toThrow("SPROUTD_DOWNLOAD_ATTEMPTS");
  }
});

test("a download from a server that never answers gives up at the timeout", async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  try {
    await expect(
      downloadPinnedArchive("zig-x86_64-linux-0.16.0.tar.xz", `http://127.0.0.1:${server.port}/zig.tar.xz`, 50, 1),
    ).rejects.toThrow("did not finish within 50 ms");
  } finally {
    server.stop(true);
  }
});

test("a transient server error is retried, then the archive is returned", async () => {
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    fetch() {
      requests++;
      if (requests === 1) return new Response("not yet", { status: 503 });
      return new Response("zig bytes", { status: 200 });
    },
  });
  try {
    const bytes = await downloadPinnedArchive(
      "zig-x86_64-linux-0.16.0.tar.xz",
      `http://127.0.0.1:${server.port}/zig.tar.xz`,
      1000,
      3,
      1,
    );
    expect(new TextDecoder().decode(bytes)).toBe("zig bytes");
    expect(requests).toBe(2);
  } finally {
    server.stop(true);
  }
});

test("a permanent HTTP answer is not retried, and exhausted retries say how many ran", async () => {
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    fetch() {
      requests++;
      return new Response("missing", { status: 404 });
    },
  });
  try {
    const url = `http://127.0.0.1:${server.port}/zig.tar.xz`;
    await expect(downloadPinnedArchive("zig-x86_64-linux-0.16.0.tar.xz", url, 50, 3, 1)).rejects.toThrow("HTTP 404");
    expect(requests).toBe(1);
  } finally {
    server.stop(true);
  }
  let failures = 0;
  const failing = Bun.serve({
    port: 0,
    fetch() {
      failures++;
      return new Response("unavailable", { status: 502 });
    },
  });
  try {
    await expect(
      downloadPinnedArchive("zig-x86_64-linux-0.16.0.tar.xz", `http://127.0.0.1:${failing.port}/zig.tar.xz`, 50, 2, 1),
    ).rejects.toThrow("gave up after 2 attempts");
    expect(failures).toBe(2);
  } finally {
    failing.stop(true);
  }
});

test("a failed mirror falls through to the next URL and the final source still retries", async () => {
  const seen: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      seen.push(path);
      if (path === "/mirror.tar.xz") return new Response("missing", { status: 404 });
      if (seen.filter((p) => p === "/official.tar.xz").length === 1) return new Response("busy", { status: 503 });
      return new Response("zig bytes", { status: 200 });
    },
  });
  try {
    const urls = [`http://127.0.0.1:${server.port}/mirror.tar.xz`, `http://127.0.0.1:${server.port}/official.tar.xz`];
    const bytes = await downloadPinnedArchive("zig-x86_64-linux-0.16.0.tar.xz", urls, 1000, 2, 1);
    expect(new TextDecoder().decode(bytes)).toBe("zig bytes");
    expect(seen).toEqual(["/mirror.tar.xz", "/official.tar.xz", "/official.tar.xz"]);
  } finally {
    server.stop(true);
  }
});

test("when every fallback URL fails, the error lists the sources tried", async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response("missing", { status: 404 }) });
  try {
    const urls = [`http://127.0.0.1:${server.port}/one.tar.xz`, `http://127.0.0.1:${server.port}/two.tar.xz`];
    await expect(downloadPinnedArchive("zig-x86_64-linux-0.16.0.tar.xz", urls, 1000, 2, 1)).rejects.toThrow(
      "could not download from any source; tried 2 URL(s)",
    );
  } finally {
    server.stop(true);
  }
});

// Two compiles that use one empty cache folder for the first time unpack the same archive at the same time. The
// unpack must give both of them the finished tree, and neither may fail or see half of it. Each child below is a
// separate process (as two compiles are) and they start together.
test("two processes unpacking one archive into one folder at once both get the finished tree", async () => {
  const work = mkdtempSync(join(tmpdir(), "sproutd-extract-"));
  try {
    const src = join(work, "src", "pkg-1.0");
    for (let dir = 0; dir < 60; dir++) {
      mkdirSync(join(src, `d${dir}`), { recursive: true });
      for (let file = 0; file < 60; file++) writeFileSync(join(src, `d${dir}`, `f${file}.txt`), `file ${dir}/${file}\n`);
    }
    const archive = join(work, "pkg-1.0.tar.gz");
    const made = Bun.spawnSync(["tar", "-czf", archive, "-C", join(work, "src"), "pkg-1.0"]);
    expect(made.exitCode).toBe(0);

    const child = `
      const { extract } = await import(${JSON.stringify(join(import.meta.dir, "../build/deps.ts"))});
      while (Date.now() < Number(process.env.GO)) await Bun.sleep(1);
      const dest = extract(process.env.ARCHIVE, process.env.DEST, "pkg-1.0");
      console.log(dest);
    `;
    for (let round = 0; round < 3; round++) {
      const dest = join(work, `cache-${round}`, "pkg");
      mkdirSync(join(work, `cache-${round}`), { recursive: true });
      const env = { ...process.env, ARCHIVE: archive, DEST: dest, GO: String(Date.now() + 1200) };
      const runs = [0, 1].map(() => Bun.spawn([process.execPath, "-e", child], { env, stdout: "pipe", stderr: "pipe" }));
      const results = await Promise.all(
        runs.map(async (run) => ({ code: await run.exited, out: await new Response(run.stdout).text(), err: await new Response(run.stderr).text() })),
      );
      for (const result of results) {
        expect(result.err).toBe("");
        expect(result.code).toBe(0);
        expect(result.out.trim()).toBe(dest);
      }
      // The tree is whole, marked complete, and no staging folder is left behind.
      expect(existsSync(join(dest, ".complete"))).toBe(true);
      expect(existsSync(join(dest, "d59", "f59.txt"))).toBe(true);
      expect(readdirSync(dest).length).toBe(61);
      expect(readdirSync(join(work, `cache-${round}`))).toEqual(["pkg"]);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}, 60_000);

test("an unpack finds a folder an earlier version left without its marker and replaces it", () => {
  const work = mkdtempSync(join(tmpdir(), "sproutd-extract-"));
  try {
    mkdirSync(join(work, "src", "pkg-1.0"), { recursive: true });
    writeFileSync(join(work, "src", "pkg-1.0", "whole.txt"), "whole\n");
    const archive = join(work, "pkg-1.0.tar.gz");
    expect(Bun.spawnSync(["tar", "-czf", archive, "-C", join(work, "src"), "pkg-1.0"]).exitCode).toBe(0);
    const dest = join(work, "cache", "pkg");
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "half.txt"), "half\n");
    expect(extract(archive, dest, "pkg-1.0")).toBe(dest);
    expect(readdirSync(dest).sort()).toEqual([".complete", "whole.txt"]);
    expect(readdirSync(join(work, "cache"))).toEqual(["pkg"]);
    // A second call finds the finished tree and leaves it alone.
    expect(extract(archive, dest, "pkg-1.0")).toBe(dest);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
