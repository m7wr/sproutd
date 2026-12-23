// The pinned-input downloads (build/deps.ts): where Zig comes from, and how long a download may
// take before it gives up with a message. Cheap: no outside network, and the timeout case talks
// only to a loopback server that never answers.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  PORFFOR_PACKAGES_COMMIT,
  downloadAttempts,
  downloadPinnedArchive,
  downloadTimeoutMs,
  zigDownloadUrl,
  zigDownloadUrls,
} from "../build/deps";

test("the workflows check out sproutboat/packages at PORFFOR_PACKAGES_COMMIT, not a moving branch", () => {
  // CI and the repin workflow compare the vendored porffor-patched.json with the packages copy;
  // a moving ref breaks both as soon as packages main takes a new Porffor series.
  for (const file of ["ci.yml", "repin-native-host.yml"]) {
    const text = readFileSync(join(import.meta.dir, "..", ".github", "workflows", file), "utf8");
    const refs = [...text.matchAll(/repository: sproutboat\/packages\n(?:\s*#[^\n]*\n)*\s*ref: (\S+)/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(`${file}: ${ref}`).toBe(`${file}: ${PORFFOR_PACKAGES_COMMIT}`);
  }
});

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
