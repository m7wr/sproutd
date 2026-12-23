// `sproutd`: the binary-first front door of the open sproutd (docs/operations.md, "Open mode"). The same executable as
// native-host, reached by the name it is run under (`sproutd` is a link to it): main() hands over to sproutd_main() below when argv[0] is `sproutd`.
//
//   sproutd serve TARGET... [--listen [HOST:]PORT | -s http=[HOST|*]:PORT] [--state DIR | --data-dir DIR] [--runtime DIR] [--reap-ms N] [--memory-mb N]
//                           [--cpu-ms N] [--wall-ms N] [--rescan-ms N] [--remove-grace-ms N] [--shutdown-delay-ms N] [--experimental] [-w] [-h]
//   sproutd status | health | list [--verbose | --json] | isolation | logs ID [LINES] | tail ID... | reload [ID] | token [--state DIR]
//   sproutd service install [--listen [HOST:]PORT] | uninstall | status
//
// TARGET is a wrangler.json, wrangler.jsonc or wrangler.toml (one app; a TOML file is read through the JSON copy the build writes beside the module), a directory holding one (one app), or a directory of such directories (an apps folder, watched). An app is
// compiled ahead of time: its directory holds `module.so` (or `.sproutboat/build/sproutd/module.so`) and the wrangler file, which `sproutboat build` writes
// beside it with a `build.json`. Read from the file at serve time: routes (`routes` / `workers_dev`), limits, service bindings and `vars`. Secrets come from
// `.dev.vars` (Wrangler's local secrets file) and `secrets.env` in the app's directory. Binding NAMES (KV, D1, R2, Durable Objects, queues) are compiled into the
// module, so serve only checks the file against build.json and says when a rebuild is needed; their data lives under the state directory. See src/sproutd-wrangler.h.
//
// What this process is: a small supervisor. It writes the daemon's config, runs `native-host serve` as its child with the open sandbox provider
// (`sandbox open`: rlimits, no uid, no cgroup, no Landlock or seccomp: src/sandbox-open.h), and then keeps the daemon in step with the folder:
// a new, changed or removed app is made a deploy, an unhost/host or a remove on the daemon's own admin socket (0600, in a 0700 directory, used by this process
// alone). Operators talk to this process instead: an HTTP API on a unix socket (0600) that needs a bearer token (src/sproutd-serve.h, "the operator API"). A deploy is the
// engine's blue/green one: the new version takes over between requests, and a module that fails to load leaves the old version serving.
//
// Every module is copied once, hashed as it is copied, and the daemon is told to deploy the copy, so a file being rewritten while it is read never
// changes what the daemon loaded (the copy is the version). A removed folder is a removal only after a grace period: an atomic swap that renames
// the old folder away and the new one in must not take an app down for the moment between the two renames. Removing never deletes data.
//
// Linux only (inotify, signalfd, prctl): like the rest of the daemon.
#pragma once
#include "app-ports.h"
#include "assets-serve.h"
#include "limit-ranges.h"
#include "module-abi.h"
#include "sha256.h"
#include "sproutd-wrangler.h"
#include <algorithm>
#include <arpa/inet.h>
#include <cerrno>
#include <csignal>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <dirent.h>
#include <fcntl.h>
#include <map>
#include <netinet/in.h>
#include <poll.h>
#include <set>
#include <string>
#include <strings.h>
#include <sys/inotify.h>
#include <sys/prctl.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <vector>

namespace sproutd_cli {

static double mono() { timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return (double)t.tv_sec + (double)t.tv_nsec / 1e9; }
static void say(const std::string& line) { fprintf(stderr, "sproutd: %s\n", line.c_str()); }

static bool read_file(const std::string& path, std::string& out, size_t limit = 64u << 20) {
  int fd = open(path.c_str(), O_RDONLY | O_CLOEXEC);
  if (fd < 0) return false;
  out.clear();
  char buf[65536];
  ssize_t n;
  while ((n = read(fd, buf, sizeof(buf))) > 0) {
    out.append(buf, (size_t)n);
    if (out.size() > limit) { close(fd); return false; }
  }
  close(fd);
  return n == 0;
}
// Write FILE atomically: a temporary beside it, fsynced, renamed over it.
static bool write_atomic(const std::string& path, const std::string& data, mode_t mode) {
  const std::string tmp = path + ".tmp" + std::to_string(getpid());
  int fd = open(tmp.c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC | O_NOFOLLOW, mode);
  if (fd < 0) return false;
  size_t at = 0;
  while (at < data.size()) {
    ssize_t n = write(fd, data.data() + at, data.size() - at);
    if (n < 0) { if (errno == EINTR) continue; close(fd); unlink(tmp.c_str()); return false; }
    at += (size_t)n;
  }
  const bool synced = !fsync(fd);
  close(fd);
  if (!synced || rename(tmp.c_str(), path.c_str())) { unlink(tmp.c_str()); return false; }
  return true;
}
static bool is_dir(const std::string& path) { struct stat st; return !stat(path.c_str(), &st) && S_ISDIR(st.st_mode); }
static bool is_file(const std::string& path) { struct stat st; return !stat(path.c_str(), &st) && S_ISREG(st.st_mode); }
static std::string dirname_of(const std::string& p) { const size_t s = p.rfind('/'); return s == std::string::npos ? "." : s == 0 ? "/" : p.substr(0, s); }
static std::string basename_of(const std::string& p) { const size_t s = p.rfind('/'); return s == std::string::npos ? p : p.substr(s + 1); }
static std::string absolute(const std::string& p) {
  char* real = realpath(p.c_str(), nullptr);
  if (real) { std::string out = real; free(real); return out; }
  char cwd[4096];
  if (p.empty() || p[0] == '/' || !getcwd(cwd, sizeof(cwd))) return p;
  return std::string(cwd) + "/" + p;
}
static bool mkdir_private(const std::string& path) {
  if (mkdir(path.c_str(), 0700) && errno != EEXIST) return false;
  struct stat st;
  if (lstat(path.c_str(), &st) || !S_ISDIR(st.st_mode) || st.st_uid != geteuid()) return false;
  if ((st.st_mode & 077) && chmod(path.c_str(), 0700)) return false;
  return true;
}

// ---- the admin socket, as a client ----

// Send LINE to the daemon's admin socket and read everything it answers until it closes. Empty `out` and false on a failure.
static bool admin_call(const std::string& socket_path, const std::string& line, std::string& out, int timeout_ms = 60000) {
  out.clear();
  sockaddr_un a{};
  a.sun_family = AF_UNIX;
  if (socket_path.size() >= sizeof(a.sun_path)) return false;
  memcpy(a.sun_path, socket_path.c_str(), socket_path.size() + 1);
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return false;
  if (connect(fd, (sockaddr*)&a, sizeof(a))) { close(fd); return false; }
  const std::string text = line + "\n";
  if (send(fd, text.data(), text.size(), MSG_NOSIGNAL) != (ssize_t)text.size()) { close(fd); return false; }
  shutdown(fd, SHUT_WR);
  const double until = mono() + timeout_ms / 1000.0;
  for (;;) {
    const int left = (int)((until - mono()) * 1000);
    if (left <= 0) { close(fd); return false; }
    pollfd p{fd, POLLIN, 0};
    const int r = poll(&p, 1, left);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) { close(fd); return false; }
    char buf[8192];
    const ssize_t n = read(fd, buf, sizeof(buf));
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) break;
    out.append(buf, (size_t)n);
    if (out.size() > (64u << 20)) break;
  }
  close(fd);
  while (!out.empty() && (out.back() == '\n' || out.back() == '\r')) out.pop_back();
  return true;
}
static bool ok_reply(const std::string& reply) { return !reply.compare(0, 2, "ok"); }

// ---- the apps folder ----

struct Desired {
  std::string id, dir, module, wrangler;
  std::string release;  // the release directory's name when the app is served from `current/` (empty for the flat layout)
  std::vector<std::string> routes, services, notes, alerts;  // alerts: notes that are said without --verbose
  std::string assets;  // the daemon's config token for the app's static assets (assetsrv::encode), empty for none
  // The app's environment (wrangler vars, .dev.vars, secrets.env, merged: the daemon's secrets file as text; empty for none).
  std::string env_text;
  long cpu_ms = -1;
  long port = 0;  // dev.port: the listen port the app asks for (0 none). Whether it gets it is decided against the daemon's (src/app-ports.h, resolve_ports)
  // What the files are now, for "stable for two scans" and for noticing a change cheaply.
  std::string stamp;
};

struct Options {
  std::vector<std::string> targets;
  std::string state, runtime, listen_host = "127.0.0.1";
  long port = 8787, reap_ms = 300000, memory_mb = -1, cpu_ms = -1, wall_ms = -1, rescan_ms = 1000, grace_ms = 5000;
  // The polite stop (workerd's shutdownDelayMs): after the first SIGTERM the daemon goes on serving this long, with /ready already answering 503, before it drains.
  long shutdown_delay_ms = 5000;
  bool experimental = false;  // --experimental: accept the partly served wrangler fields (sproutd::field_table, kind P) and the experimental assets forms
  // --verbose, or SPROUTD_VERBOSE=1: print what a start also knows (notes about each app, the state directory, the admin API, the isolation report, the open
  // provider's notice). Without it `sproutd serve` prints the serving line, one line per app, and errors: like workerd, which prints nothing at start.
  bool verbose = false;
};

static std::string stamp_of(const std::string& path) {
  struct stat st;
  if (stat(path.c_str(), &st)) return "-";
  return std::to_string((long long)st.st_size) + "." + std::to_string((long long)st.st_mtim.tv_sec) + "." + std::to_string((long long)st.st_mtim.tv_nsec) + "." + std::to_string((unsigned long long)st.st_ino);
}

// The directory an app's files are read from. An app folder that holds a `current` symbolic link to a directory is served from that release (apps/NAME/current ->
// releases/TS/): the module, the wrangler file, build.json and the assets come from the release, while `secrets.env` and `.dev.vars` stay in the app folder, so a code
// deploy never drops the secrets. Without such a link the folder itself is the app (the flat layout). `current` must be a symbolic link: a real directory of that name is
// an app of its own in an apps folder, and a switch of the link is one atomic rename. A link to a directory with no module in it is not a release (it may be an assets directory).
static bool is_release_link(const std::string& dir) {
  struct stat st;
  // The link must lead to a release, a directory that holds a module: an app whose `current` is a link to its assets directory (wrangler `assets.directory`) is a flat app.
  return !lstat((dir + "/current").c_str(), &st) && S_ISLNK(st.st_mode) && (is_file(dir + "/current/module.so") || is_file(dir + "/current/.sproutboat/build/sproutd/module.so"));
}
static std::string release_dir(const std::string& dir) { return is_release_link(dir) ? dir + "/current" : dir; }

static std::string find_wrangler(const std::string& dir) {
  // Wrangler's order: the first of these wins and the rest are not read (Wrangler's findWranglerConfig).
  const std::string base = release_dir(dir);
  for (const char* n : {"wrangler.json", "wrangler.jsonc", "wrangler.toml"}) if (is_file(base + "/" + n)) return base + "/" + n;
  return "";
}
static std::string find_module(const std::string& dir) {
  const std::string base = release_dir(dir);
  for (const char* n : {"module.so", ".sproutboat/build/sproutd/module.so"}) if (is_file(base + "/" + n)) return base + "/" + n;
  return "";
}

// One app directory: its module (none yet means it is still being built: not an error), its wrangler file and its secrets. Errors that make the app
// unservable as written go to `problem`.
static bool read_app(const std::string& dir, const std::string& wrangler_override, bool experimental, Desired& d, std::string& problem, bool& building) {
  building = false;
  d = Desired();
  d.dir = dir;
  d.module = find_module(dir);
  if (d.module.empty()) { building = true; return false; }
  d.wrangler = wrangler_override.empty() ? find_wrangler(dir) : wrangler_override;
  // The daemon reads JSON only. A wrangler.toml project is read through the JSON copy of it that `sproutd build` writes beside the module
  // (the kit parses the TOML, with the same field rules as a JSON file); `d.wrangler` stays the TOML, for messages and for the directory
  // `assets.directory` is relative to.
  std::string read_from = d.wrangler;
  if (d.wrangler.size() > 5 && d.wrangler.compare(d.wrangler.size() - 5, 5, ".toml") == 0) {
    read_from = dirname_of(d.module) + "/wrangler.jsonc";
    if (!is_file(read_from)) { problem = d.wrangler + ": a wrangler.toml is served from the JSON copy `sproutd build` writes beside the module, and " + read_from + " is missing: run sproutd build (or sproutd serve) on the project"; return false; }
  }
  std::string text = "{}";
  if (!read_from.empty() && !read_file(read_from, text, 1u << 20)) { problem = "cannot read " + read_from; return false; }
  sproutd::AppConfig c;
  std::string fallback = basename_of(dir);
  sproutd::ReadOptions read_options;
  read_options.experimental = experimental;
  if (!sproutd::read_wrangler(text, fallback, c, problem, read_options)) { problem = (d.wrangler.empty() ? dir : d.wrangler) + ": " + problem; return false; }
  d.id = c.name;
  d.routes = c.routes;
  d.services = c.services;
  if (c.assets.present) {
    // The directory is relative to the wrangler file, as Wrangler reads it; it must exist now (like workerd, an app whose assets are missing is not served).
    const std::string base = d.wrangler.empty() ? dir : dirname_of(d.wrangler);
    std::string where = c.assets.directory[0] == '/' ? c.assets.directory : base + "/" + c.assets.directory;
    if (!is_dir(where)) { problem = (d.wrangler.empty() ? dir : d.wrangler) + ": assets.directory: " + c.assets.directory + ": not a directory (run the build that makes it first)"; return false; }
    // The working parts of static assets are on by default. `_headers`, `_redirects` and `.assetsignore` are not applied yet (#62): without
    // --experimental an app whose directory holds one is refused, naming it and the flag; with the flag it is served and the file ignored, as before.
    if (!experimental) {
      for (const char* name : {"_headers", "_redirects", ".assetsignore"}) {
        if (is_file(where + "/" + name)) {
          problem = (d.wrangler.empty() ? dir : d.wrangler) + ": assets.directory: " + c.assets.directory + ": " + name + " is not applied yet: remove it, or start `sproutd serve --experimental` to serve the files without it";
          return false;
        }
      }
    }
    assetsrv::Conf ac;
    ac.dir = absolute(where);
    assetsrv::parse_html(c.assets.html, ac.html);
    assetsrv::parse_not_found(c.assets.not_found, ac.not_found);
    ac.worker = c.assets.worker;
    ac.first_all = c.assets.first_all;
    ac.first = c.assets.first;
    d.assets = assetsrv::encode(ac);
  }
  d.cpu_ms = c.cpu_ms;
  d.port = c.dev_port;
  d.notes = c.notes;
  d.alerts = c.alerts;
  // The environment: the file's string vars, then .dev.vars (Wrangler's local secrets file), then secrets.env (the daemon's format), later ones winning.
  sproutd::EnvList vars = c.vars, dev_vars, secrets_env;
  const std::string dev_path = dir + "/.dev.vars", secrets_path = dir + "/secrets.env";
  std::string raw;
  if (is_file(dev_path)) {
    if (!read_file(dev_path, raw, 1u << 20)) { problem = "cannot read " + dev_path; return false; }
    sproutd::parse_dotenv(raw, dev_vars, d.notes, ".dev.vars");
  }
  if (is_file(secrets_path)) {
    if (!read_file(secrets_path, raw, 1u << 20)) { problem = "cannot read " + secrets_path; return false; }
    std::string why;
    if (!sproutd::parse_secrets_env(raw, secrets_env, why)) { problem = secrets_path + ": " + why; return false; }
  }
  d.env_text = sproutd::env_file_text({&vars, &dev_vars, &secrets_env});
  if (d.env_text.size() > sproutd::kEnvFileMax) { problem = dir + ": the app's vars and secrets are " + std::to_string(d.env_text.size()) + " bytes; the daemon takes at most " + std::to_string(sproutd::kEnvFileMax); return false; }
  // The build's own account of the module (build.json beside it): what the file may change without a build, and what it may not.
  const std::string info_path = dirname_of(d.module) + "/build.json";
  if (is_file(info_path)) {
    sproutd::BuildInfo built;
    std::string why;
    if (!read_file(info_path, raw, 1u << 20) || !sproutd::read_build_info(raw, built, why)) d.notes.push_back(info_path + " is not a build.json this daemon reads" + (why.empty() ? "" : ": " + why) + ": bindings and vars are whatever the module was built with");
    else {
      std::vector<std::string> names;
      for (const auto* list : {&vars, &dev_vars, &secrets_env}) for (const auto& e : *list) names.push_back(e.first);
      sproutd::compare_build(c, built, names, d.notes);
    }
  } else {
    d.notes.push_back("no build.json beside the module: vars and bindings are whatever the module was built with (`sproutboat build` writes one)");
  }
  d.release = is_release_link(dir) ? basename_of(absolute(dir + "/current")) : "";
  d.stamp = d.release + "|" + stamp_of(d.module) + "|" + stamp_of(read_from) + "|" + stamp_of(dev_path) + "|" + stamp_of(secrets_path) + "|" + stamp_of(info_path);
  return true;
}

struct Scan {
  std::map<std::string, Desired> apps;
  std::vector<std::string> problems, watch_dirs;
  std::set<std::string> building;
  std::set<std::string> held;  // directories whose files cannot be served as written right now (a bad wrangler file, a malformed secrets.env)
  std::map<std::string, std::string> why_held;  // held directory -> what is wrong (`POST /reload/ID` answers with it)
  bool incomplete = false;  // a target could not be read (not "it is gone"): what the scan did not list is unknown, so nothing is removed on its word
  std::map<std::string, std::string> held_id;  // held directory -> the app id its files name, when they could be read that far (an app held for its ABI)
};

// The line for an app whose module was built for another runtime ABI (src/module-abi.h), or "" to serve it. Such an app is held with this
// reason (named, and an earlier version of it keeps serving) instead of reaching a worker that aborts with status 134 and is started
// again on each request. The runtime's ABI is read once; a module's again only when its file changes.
static std::string other_abi_refusal(const Options& o, const Desired& d) {
  static std::string runtime_dir;
  static std::vector<std::string> runtime;
  if (runtime_dir != o.runtime) {
    runtime_dir = o.runtime;
    std::string bytes;
    runtime = read_file(o.runtime + "/module-a.so", bytes) ? moduleabi::abi_strings(bytes) : std::vector<std::string>();
  }
  struct Seen { std::string stamp; std::vector<std::string> strings; bool holds_runtime = false; };
  static std::map<std::string, Seen> seen;  // module path -> what its file held at that stamp
  auto& e = seen[d.module];
  const std::string stamp = stamp_of(d.module);
  if (e.stamp != stamp) {
    std::string bytes;
    e = Seen();
    e.stamp = stamp;
    if (read_file(d.module, bytes)) {
      e.strings = moduleabi::abi_strings(bytes);
      e.holds_runtime = runtime.size() == 1 && moduleabi::holds(bytes, runtime[0]);
    }
  }
  const moduleabi::Check c = moduleabi::compare(e.strings, runtime, e.holds_runtime);
  return c.verdict == moduleabi::Verdict::other ? moduleabi::refusal(d.id, d.module, c, d.release) : "";
}

// Every target, now.
static Scan scan(const Options& o) {
  Scan s;
  auto add = [&](Desired&& d, const std::string& from) {
    if (s.apps.count(d.id)) { s.problems.push_back(from + ": the app id " + d.id + " is already taken by " + s.apps[d.id].dir); return; }
    s.apps.emplace(d.id, std::move(d));
  };
  auto one = [&](const std::string& dir, const std::string& wrangler) {
    s.watch_dirs.push_back(dir);
    // A release (`current/`) is not watched: it is complete before the link is switched, and the switch is a rename in the app folder, which is watched.
    if (!is_release_link(dir)) {
      if (!find_module(dir).empty()) s.watch_dirs.push_back(dirname_of(find_module(dir)));
      else if (is_dir(dir + "/.sproutboat/build/sproutd")) s.watch_dirs.push_back(dir + "/.sproutboat/build/sproutd");
    }
    Desired d;
    std::string problem;
    bool building = false;
    // A module built for another runtime ABI is held like a broken file, with the reason (sproutd#200).
    if (read_app(dir, wrangler, o.experimental, d, problem, building) && (problem = other_abi_refusal(o, d)).empty()) add(std::move(d), dir);
    else if (building) s.building.insert(dir);
    else { s.problems.push_back(problem); s.held.insert(dir); s.why_held[dir] = problem; if (!d.id.empty()) s.held_id[dir] = d.id; }
  };
  for (const std::string& t : o.targets) {
    if (is_file(t)) one(dirname_of(t), t);  // a wrangler file: one app, its directory
    else if (is_dir(t)) {
      if (!find_wrangler(t).empty() || !find_module(t).empty()) one(t, "");
      else {
        s.watch_dirs.push_back(t);
        std::vector<std::string> names;
        // A folder that cannot be listed (or listed to the end) says nothing about which apps are in it: see Scan::incomplete.
        int listing = 0;
        if (DIR* d = opendir(t.c_str())) {
          errno = 0;
          while (dirent* e = readdir(d)) if (e->d_name[0] != '.') names.push_back(e->d_name);
          listing = errno;
          closedir(d);
        } else listing = errno;
        if (listing) { s.incomplete = true; s.problems.push_back(t + ": cannot read the folder (" + strerror(listing) + "); no app is removed while it cannot be read"); }
        std::sort(names.begin(), names.end());
        for (const std::string& n : names) {
          struct stat st;
          if (stat((t + "/" + n).c_str(), &st)) { if (errno != ENOENT && errno != ENOTDIR) s.incomplete = true; continue; }  // a link to nothing is not an app; an entry that cannot be looked at is not known to be gone
          if (S_ISDIR(st.st_mode)) one(t + "/" + n, "");
        }
      }
    } else {
      struct stat st;
      if (stat(t.c_str(), &st) && errno != ENOENT && errno != ENOTDIR) { s.incomplete = true; s.problems.push_back(t + ": cannot be read (" + strerror(errno) + "); no app is removed while it cannot be read"); }
      else s.problems.push_back(t + ": no such file or directory");
    }
  }
  // A route can belong to one app: the first app by id keeps it, a later one is told. (A config that routed one name to two apps would not start.)
  std::map<std::string, std::string> taken;
  for (auto& [id, d] : s.apps) {
    std::vector<std::string> kept;
    for (const auto& r : d.routes) {
      auto t = taken.emplace(r, id);
      if (t.second) kept.push_back(r);
      else s.problems.push_back("route " + r + " of " + id + " is already routed to " + t.first->second);
    }
    d.routes = kept;
  }
  return s;
}

// ---- the daemon, as a child ----

struct Deployed {
  std::string sha, secrets_sha, hosts, limits, services, assets;
  long port = 0;  // the listen port the daemon has open for the app
  std::string copy, secrets_copy;  // the staged files' names (in mods/) the daemon was last given
  // What the daemon was given before the last deploy: the version it goes back to when it rolls the last one back (probation).
  std::string prev_sha, prev_secrets_sha, prev_copy, prev_secrets_copy;
};

struct Serve {
  Options o;
  std::string data, conf, mods, admin, admin_note;
  pid_t daemon = -1;
  int out_fd = -1, inotify_fd = -1, signal_fd = -1;
  std::map<std::string, Deployed> applied;           // what the daemon holds for each app, as this process last made it
  std::map<std::string, std::string> staged_sha;     // app -> sha of its staged module copy
  std::map<std::string, std::string> failed;         // app -> "sha:secretsSha" that did not load: not tried again until it changes
  std::map<std::string, std::string> last_stamp;     // app -> stamp at the previous scan (stable for two scans before it is read)
  std::map<std::string, double> missing_since;
  std::map<std::string, std::string> app_dir;        // app -> the directory it was last read from (a broken edit there keeps the app, it does not remove it)
  std::map<std::string, int> watches;                // directory -> watch descriptor
  std::set<std::string> reported;                    // problems already said
  bool watching = true, inotify_failed = false;
  // What the last reconcile did to each app it looked at (the row POST /reload answers with).
  //   result: "deployed" (a module, its environment or its settings were applied), "unchanged", "refused" (the daemon or the files refused it; the previous version serves),
  //   "rolled_back" (the daemon rolled this build back during probation and it is not sent again until the folder changes).
  //   warnings: things the deploy did not get that do not make it fail (the app serves by hostname anyway). Today one kind, "port": the app's own listen port (dev.port) was refused;
  //   the module result is not touched (a deploy whose only trouble is its port is "deployed", or "unchanged" when nothing else changed).
  struct Warning { std::string kind; long port = 0; std::string reason; };
  struct Outcome { std::string result = "unchanged", reason, version; std::vector<Warning> warnings; };
  std::map<std::string, Outcome> outcome;
  // A build the daemon rolled back during its probation: KEY (module sha : secrets sha) is what the folder held then. While the folder holds that same key the build is not
  // deployed again (a deploy of it would clear the daemon's rolled-back mark and put the bad build back, once a scan).
  struct RolledBack { std::string key, version, reason; long long at = 0; };
  std::map<std::string, RolledBack> rolled_back;
  std::map<std::string, std::string> failed_why;     // app -> why the build in `failed` was refused

  // The staged copies of an app's files, kept while its files' stamp does not change: a module is read and hashed when it changes, not every scan.
  struct Staged { std::string stamp, sha, copy, secrets_sha, secrets_copy; };
  std::map<std::string, Staged> cache;
  bool staged(const Desired& d, Staged& out) {
    Staged& c = cache[d.id];
    if (c.stamp != d.stamp || c.sha.empty()) {
      Staged n;
      n.stamp = d.stamp;
      if (!stage(d.id, d.module, ".so", 0644, n.sha, n.copy)) { say("cannot read " + d.module); return false; }
      if (!d.env_text.empty() && !stage_text(d.id, d.env_text, ".secrets", 0600, n.secrets_sha, n.secrets_copy)) { say("cannot write the environment of " + d.id + " into " + mods); return false; }
      c = n;
    }
    out = c;
    return true;
  }
  // Copy FILE to MODS/ID-SHA16.EXT as it is hashed: what is hashed is what is copied. Returns the sha (hex, 64) and the copy's path.
  bool stage(const std::string& id, const std::string& file, const char* ext, mode_t mode, std::string& sha, std::string& copy) {
    std::string data_in;
    if (!read_file(file, data_in)) return false;
    return stage_text(id, data_in, ext, mode, sha, copy);
  }
  bool stage_text(const std::string& id, const std::string& text, const char* ext, mode_t mode, std::string& sha, std::string& copy) {
    sha = sha256_hex(text);
    copy = mods + "/" + id + "-" + sha.substr(0, 16) + ext;
    if (is_file(copy)) { struct stat st; if (!stat(copy.c_str(), &st) && (size_t)st.st_size == text.size()) return true; }
    return write_atomic(copy, text, mode);
  }
  // Remove the staged files of ID (ID-<16 hex>.so and .secrets) except the ones named in KEEP (file names, not paths).
  void prune(const std::string& id, const std::set<std::string>& keep) {
    DIR* d = opendir(mods.c_str());
    if (!d) return;
    std::vector<std::string> doomed;
    const std::string prefix = id + "-";
    while (dirent* e = readdir(d)) {
      const std::string n = e->d_name;
      if (n.compare(0, prefix.size(), prefix) || n.size() < prefix.size() + 17) continue;
      const std::string hex = n.substr(prefix.size(), 16);
      if (hex.find_first_not_of("0123456789abcdef") != std::string::npos || n[prefix.size() + 16] != '.') continue;
      if (!keep.count(n)) doomed.push_back(n);
    }
    closedir(d);
    for (const auto& n : doomed) unlink((mods + "/" + n).c_str());
  }

  // The address of each route: HOST or HOST/PREFIX on this serve's port, as a browser or curl takes it ("visits.localhost" -> "http://visits.localhost:8787/").
  static std::string urls(const std::vector<std::string>& routes, long port) {
    if (routes.empty()) return "(no host name)";
    std::string out;
    for (const auto& r : routes) {
      const size_t slash = r.find('/');
      const std::string host = r.substr(0, slash);
      out += (out.empty() ? "" : " ") + std::string("http://") + host + ":" + std::to_string(port) + (slash == std::string::npos ? "/" : r.substr(slash) + (r.back() == '/' ? "" : "/"));
    }
    return out;
  }
  static std::string join(const std::vector<std::string>& v, const char* sep) { std::string out; for (const auto& s : v) { if (!out.empty()) out += sep; out += s; } return out; }
  std::string limits_words(const Desired& d) const {
    std::string w;
    const long cpu = d.cpu_ms >= 0 ? d.cpu_ms : o.cpu_ms;
    if (cpu >= 0) w += " cpu-ms " + std::to_string(cpu);
    if (o.wall_ms >= 0) w += " wall-ms " + std::to_string(o.wall_ms);
    if (o.memory_mb >= 0) w += " memory-mb " + std::to_string(o.memory_mb);
    return w;
  }

  // The daemon's config: the settings, and every app found so far (the daemon starts them asleep: `boot lazy`).
  std::string config_text(const Scan& s, std::map<std::string, Deployed>& boot) {
    std::string c = "# written by sproutd serve: do not edit; it is rewritten at every start\n";
    c += "runtime " + o.runtime + "\nstate " + data + "\nport " + std::to_string(o.port) + "\n";
    if (o.listen_host != "127.0.0.1") c += "listen " + o.listen_host + "\n";
    if (!o.verbose) c += "quiet\n";  // the daemon prints no start notices but errors (src/native-host.cpp, `quiet`)
    c += "admin " + admin + "\nsandbox open\nboot lazy\nreap-ms " + std::to_string(o.reap_ms) + "\ndrain-ms 10000\n";
    c += "shutdown-delay-ms " + std::to_string(o.shutdown_delay_ms) + "\nready-path on\n";
    // Each app's own port: on a cold start nothing is held, so the lowest id keeps a port two ask for. The daemon would drop a bad line's port too, but the refusal is made here
    // so that the reconcile after the start says it (a refused port is a warning on the reload row).
    std::map<std::string, long> granted;
    {
      std::vector<appports::Ask> asks;
      for (const auto& [id, d] : s.apps) asks.push_back({id, d.port});
      std::map<std::string, std::string> refused;
      std::set<std::string> on_main;
      appports::resolve(asks, {}, o.port, granted, refused, on_main);
    }
    for (const auto& [id, d] : s.apps) {
      Staged st;
      if (!staged(d, st)) continue;
      c += "app " + id + " " + st.copy + "\n";
      Deployed dep;
      if (granted.count(id)) { c += "app-port " + id + " " + std::to_string(granted[id]) + "\n"; dep.port = granted[id]; }
      dep.sha = st.sha;
      dep.copy = basename_of(st.copy);
      if (!st.secrets_copy.empty()) { c += "secrets " + id + " " + st.secrets_copy + "\n"; dep.secrets_sha = st.secrets_sha; dep.secrets_copy = basename_of(st.secrets_copy); }
      for (const auto& r : d.routes) c += "host " + id + " " + r + "\n";
      const std::string lim = limits_words(d);
      if (!lim.empty()) c += "limits " + id + lim + "\n";
      if (!d.services.empty()) c += "services " + id + " " + join(d.services, ",") + "\n";
      if (!d.assets.empty()) c += "assets " + id + " " + d.assets + "\n";
      dep.hosts = join(d.routes, " ");
      dep.limits = lim;
      dep.services = join(d.services, ",");
      dep.assets = d.assets;
      boot[id] = dep;
    }
    return c;
  }

  std::map<std::string, std::string> held_said;  // held directory -> the reason said for it: forgotten once the directory is served again, so a second hold is said again
  void report(const Scan& s) {
    for (auto it = held_said.begin(); it != held_said.end();) {
      if (s.held.count(it->first)) { ++it; continue; }
      reported.erase(it->second);
      it = held_said.erase(it);
    }
    for (const auto& [dir, why] : s.why_held) held_said[dir] = why;
    for (const auto& p : s.problems) if (reported.insert(p).second) say("skipped: " + p);
    for (const auto& [id, d] : s.apps) {
      for (const auto& n : d.alerts) if (reported.insert(id + ": " + n).second) say(id + ": " + n);
      for (const auto& n : d.notes) if (reported.insert(id + ": " + n).second && o.verbose) say(id + ": " + n);
    }
  }

  // ---- watching ----
  void watch(const Scan& s) {
    if (!watching || inotify_fd < 0) return;
    std::set<std::string> want(s.watch_dirs.begin(), s.watch_dirs.end());
    for (const auto& dir : want) {
      if (watches.count(dir) || !is_dir(dir)) continue;
      const int wd = inotify_add_watch(inotify_fd, dir.c_str(), IN_CREATE | IN_MOVED_TO | IN_MOVED_FROM | IN_DELETE | IN_DELETE_SELF | IN_MOVE_SELF | IN_CLOSE_WRITE | IN_ATTRIB);
      if (wd < 0) { if (!inotify_failed) { inotify_failed = true; say(std::string("cannot watch folders (") + strerror(errno) + "): rescanning every " + std::to_string(o.rescan_ms) + " ms instead"); } continue; }
      watches[dir] = wd;
    }
    for (auto it = watches.begin(); it != watches.end();) {
      if (want.count(it->first) && is_dir(it->first)) { ++it; continue; }
      inotify_rm_watch(inotify_fd, it->second);
      it = watches.erase(it);
    }
  }
  // True when anything happened in a watched directory. A directory that was replaced (an atomic swap) drops its watch: forget it, so the next scan re-adds.
  bool drain_events() {
    bool any = false;
    char buf[8192] __attribute__((aligned(__alignof__(inotify_event))));
    for (;;) {
      const ssize_t n = read(inotify_fd, buf, sizeof(buf));
      if (n <= 0) break;
      any = true;
      for (char* p = buf; p < buf + n;) {
        const auto* e = (const inotify_event*)p;
        if (e->mask & (IN_IGNORED | IN_DELETE_SELF | IN_MOVE_SELF)) for (auto it = watches.begin(); it != watches.end(); ++it) if (it->second == e->wd) { watches.erase(it); break; }
        p += sizeof(inotify_event) + e->len;
      }
    }
    return any;
  }

  // ---- reconcile: make the daemon hold what the folder holds ----
  std::string admin_line(const std::string& line) { std::string r; if (!admin_call(admin, line, r)) return "error the daemon did not answer"; return r; }

  struct Live { std::string state, module; std::set<std::string> hosts; };
  bool read_list(std::map<std::string, Live>& live) {
    std::string r;
    if (!admin_call(admin, "list", r)) return false;
    size_t at = 0;
    while (at < r.size()) {
      size_t end = r.find('\n', at);
      if (end == std::string::npos) end = r.size();
      const std::string line = r.substr(at, end - at);
      at = end + 1;
      if (line.compare(0, 4, "app ")) continue;
      std::vector<std::string> w;
      size_t p = 0;
      while ((p = line.find_first_not_of(' ', p)) != std::string::npos) { size_t q = line.find(' ', p); w.push_back(line.substr(p, q == std::string::npos ? std::string::npos : q - p)); if (q == std::string::npos) break; p = q; }
      if (w.size() < 4) continue;
      Live l;
      l.state = w[2];
      l.module = w[3];
      for (size_t i = 4; i < w.size(); i++) l.hosts.insert(w[i]);
      live[w[1]] = l;
    }
    return true;
  }
  // The daemon's ports (the admin verb `ports`): `port ID PORT open` or `port ID PORT refused WHY`.
  struct LivePort { long port = 0; bool open = false; std::string why; };
  bool read_ports(std::map<std::string, LivePort>& out) {
    std::string r;
    if (!admin_call(admin, "ports", r) || (!ok_reply(r) && r.find("\nok ") == std::string::npos)) return false;  // the reply is lines of `port ...` then `ok N`
    size_t at = 0;
    while (at < r.size()) {
      size_t end = r.find('\n', at);
      if (end == std::string::npos) end = r.size();
      const std::string line = r.substr(at, end - at);
      at = end + 1;
      if (line.compare(0, 5, "port ")) continue;
      const size_t a = line.find(' ', 5), b = a == std::string::npos ? a : line.find(' ', a + 1), c = b == std::string::npos ? b : line.find(' ', b + 1);
      if (a == std::string::npos || b == std::string::npos) continue;
      LivePort p;
      p.port = strtol(line.c_str() + a + 1, nullptr, 10);
      const std::string state = line.substr(b + 1, c == std::string::npos ? std::string::npos : c - b - 1);
      p.open = state == "open";
      if (c != std::string::npos) p.why = line.substr(c + 1);
      out[line.substr(5, a - 5)] = p;
    }
    return true;
  }
  static std::string vid_of(const std::string& module_path) {
    const std::string n = basename_of(module_path);
    return n.size() == 19 && !n.compare(16, 3, ".so") ? n.substr(0, 16) : "";
  }

  // The daemon's account of each app after a deploy (the admin verb `deploy-status`): whether the version that serves is still on probation, and its last probation rollback.
  struct DeployStatus { bool probation = false, rolled = false; std::string version, reason; long long at = 0; };
  bool read_deploy_status(std::map<std::string, DeployStatus>& out) {
    std::string r;
    if (!admin_call(admin, "deploy-status", r) || !ok_reply(r) || r.size() < 4) return false;
    sproutd::Json j;
    std::string why;
    if (!sproutd::parse_jsonc(r.substr(3), j, why) || j.type != sproutd::Json::Arr) return false;
    for (const auto& e : j.a) {
      const sproutd::Json *id = e.get("id"), *probation = e.get("probation"), *version = e.get("rolledBackVersion"), *at = e.get("rolledBackAt"), *reason = e.get("rolledBackReason");
      if (!id || id->type != sproutd::Json::Str) continue;
      DeployStatus d;
      d.probation = probation && probation->type == sproutd::Json::Bool && probation->b;
      d.rolled = at && at->type == sproutd::Json::Num;
      if (d.rolled) { d.at = (long long)at->n; if (version && version->type == sproutd::Json::Str) d.version = version->s; if (reason && reason->type == sproutd::Json::Str) d.reason = reason->s; }
      out[id->s] = d;
    }
    return true;
  }

  // One pass. `first`: the daemon has just started from this folder, and `applied` holds what its config said. `only`: look at that app alone (POST /reload/ID): the others
  // are not deployed, and nothing is removed.
  void reconcile(bool first, const std::string& only = "") {
    Scan s = scan(o);
    report(s);
    watch(s);
    outcome.clear();
    std::map<std::string, Live> live;
    if (!read_list(live)) { say("the daemon did not answer `list`"); return; }
    // Each app's own port: who gets what, given what the daemon holds now (a running app keeps its port; a new one cannot take it) and what is asked. Ports an app gave up or
    // moves are released before any is claimed, so a port can pass from one app to another in one pass whatever their order.
    std::map<std::string, LivePort> live_ports;
    read_ports(live_ports);
    std::map<std::string, long> granted;
    std::map<std::string, std::string> port_refused;
    std::set<std::string> port_on_main;
    {
      std::vector<appports::Ask> asks;
      std::map<std::string, long> holding;
      for (const auto& [id, d] : s.apps) asks.push_back({id, d.port});
      for (const auto& [id, p] : live_ports) if (p.open) holding[id] = p.port;
      appports::resolve(asks, holding, port_actual ? port_actual : o.port, granted, port_refused, port_on_main);
      for (const auto& [id, d] : s.apps) {
        if (!only.empty() && id != only) continue;
        auto lp = live_ports.find(id);
        if (lp == live_ports.end() || !lp->second.open) continue;
        const long want = granted.count(id) ? granted[id] : 0;
        if (lp->second.port != want) {
          const std::string r = admin_line("app-port " + id + " -");
          if (ok_reply(r)) { lp->second.open = false; if (applied.count(id)) applied[id].port = 0; }
        }
      }
    }
    const double now = mono();
    for (const auto& [id, d] : s.apps) {
      if (!only.empty() && id != only) continue;
      missing_since.erase(id);
      app_dir[id] = d.dir;
      // A file still being written: wait until it is the same at two scans.
      const std::string seen = last_stamp.count(id) ? last_stamp[id] : "";
      last_stamp[id] = d.stamp;
      auto have = live.find(id);
      const bool in_config = first && applied.count(id);
      if (!in_config && !trust_stamps && seen != d.stamp) { dirty_again = true; continue; }
      Staged st;
      if (!staged(d, st)) { outcome[id] = {"refused", "cannot read " + d.module, ""}; continue; }
      const std::string &sha = st.sha, &copy = st.copy, &secrets_sha = st.secrets_sha, &secrets_copy = st.secrets_copy;
      const std::string version = sha.substr(0, 16);
      const std::string key = sha + ":" + secrets_sha;
      Deployed& dep = applied[id];
      // The daemon serves another version than the one this process last gave it, and it says it rolled that one back during probation: remember the build, so that
      // the folder (which still holds it) is not deployed again. The daemon's mark is cleared by a deploy of the same module, which is what the next lines would send.
      if (have != live.end() && !dep.sha.empty() && vid_of(have->second.module) != dep.sha.substr(0, 16)) {
        std::map<std::string, DeployStatus> status;
        auto it = read_deploy_status(status) ? status.find(id) : status.end();
        if (it != status.end() && it->second.rolled && it->second.version == dep.sha.substr(0, 16)) {
          RolledBack rb;
          rb.key = dep.sha + ":" + dep.secrets_sha;
          rb.version = it->second.version;
          rb.reason = it->second.reason;
          rb.at = it->second.at;
          rolled_back[id] = rb;
          say("rolled back " + id + " " + rb.version + " (the daemon's probation: " + rb.reason + "); not deployed again until the folder changes");
          // What the daemon went back to is what this process gave it before (when the live module says so); otherwise it is not known.
          if (!dep.prev_sha.empty() && vid_of(have->second.module) == dep.prev_sha.substr(0, 16)) { dep.sha = dep.prev_sha; dep.secrets_sha = dep.prev_secrets_sha; dep.copy = dep.prev_copy; dep.secrets_copy = dep.prev_secrets_copy; }
          else { dep.sha.clear(); dep.secrets_sha.clear(); }
          dep.prev_sha.clear();
        }
      }
      auto rb = rolled_back.find(id);
      if (rb != rolled_back.end() && rb->second.key != key) { rolled_back.erase(rb); rb = rolled_back.end(); }  // the folder changed: judged afresh
      const bool loaded = have != live.end() && vid_of(have->second.module) == version && dep.sha == sha && dep.secrets_sha == secrets_sha;
      Outcome out;
      out.version = have != live.end() ? vid_of(have->second.module) : "";
      if (!loaded && rb != rolled_back.end()) {
        out = {"rolled_back", rb->second.reason, out.version};
        outcome[id] = out;
        continue;
      }
      if (!loaded && failed[id] == key) { out = {"refused", failed_why[id], out.version}; }
      if (!loaded && failed[id] != key) {
        std::string line = "deploy " + id + " " + copy + (secrets_copy.empty() ? "" : " " + secrets_copy);
        const std::string r = admin_line(line);
        if (ok_reply(r)) {
          const bool secrets_only = dep.sha == sha && !dep.sha.empty();
          say((have == live.end() ? "deployed " : secrets_only ? "redeployed (environment changed) " : "redeployed ") + id + " " + version);
          // Keep what the daemon may still point at: the new files, the ones it had before, and the module it reports live.
          std::set<std::string> keep = {basename_of(copy), dep.copy};
          if (!secrets_copy.empty()) keep.insert(basename_of(secrets_copy));
          if (!dep.secrets_copy.empty()) keep.insert(dep.secrets_copy);
          if (have != live.end()) keep.insert(basename_of(have->second.module));
          if (!dep.sha.empty() && dep.sha != sha) { dep.prev_sha = dep.sha; dep.prev_secrets_sha = dep.secrets_sha; dep.prev_copy = dep.copy; dep.prev_secrets_copy = dep.secrets_copy; }
          dep.sha = sha;
          dep.secrets_sha = secrets_sha;
          dep.copy = basename_of(copy);
          dep.secrets_copy = secrets_copy.empty() ? "" : basename_of(secrets_copy);
          failed.erase(id);
          failed_why.erase(id);
          if (have == live.end()) have = live.emplace(id, Live{"awake", copy, {}}).first;
          prune(id, keep);
          out = {"deployed", "", version};
        } else {
          failed[id] = key;
          failed_why[id] = r;
          say("deploy of " + id + " " + version + " refused (the previous version keeps serving): " + r);
          out = {"refused", r, out.version};
          std::set<std::string> keep = {basename_of(copy), dep.copy, dep.secrets_copy};
          if (!secrets_copy.empty()) keep.insert(basename_of(secrets_copy));
          if (have != live.end()) keep.insert(basename_of(have->second.module));
          prune(id, keep);
          if (have == live.end()) { outcome[id] = out; continue; }
        }
      }
      if (have == live.end()) { outcome[id] = out; continue; }
      // Hosts: the file's routes against the daemon's.
      const std::set<std::string> want(d.routes.begin(), d.routes.end());
      std::string hosts = join(d.routes, " ");
      // A setting applied counts as a deploy; one refused is said on the row too (the module result stays unless it was "unchanged").
      auto applied_now = [&]() { if (out.result == "unchanged") out = {"deployed", "", out.version}; };
      auto refused_now = [&](const std::string& what) { if (out.result == "unchanged" || out.result == "deployed") out = {"refused", what, out.version}; };
      if (have->second.hosts != want) {
        for (const auto& h : have->second.hosts) if (!want.count(h)) admin_line("unhost " + h);
        for (const auto& h : want) if (!have->second.hosts.count(h)) {
          const std::string r = admin_line("host " + id + " " + h);
          if (!ok_reply(r)) { say(id + ": route " + h + " not taken: " + r); refused_now("route " + h + " not taken: " + r); }
        }
        dep.hosts = hosts;
        applied_now();
      }
      const std::string lim = limits_words(d);
      if (lim != dep.limits && !lim.empty()) {
        const std::string r = admin_line("limits " + id + lim);
        if (ok_reply(r)) { dep.limits = lim; applied_now(); } else { say(id + ": limits refused: " + r); refused_now("limits refused: " + r); }
      }
      if (d.assets != dep.assets) {
        const std::string r = admin_line("assets " + id + " " + (d.assets.empty() ? "-" : d.assets));
        if (ok_reply(r)) { dep.assets = d.assets; applied_now(); } else { say(id + ": assets refused: " + r); refused_now("assets refused: " + r); }
      }
      std::vector<Warning> warnings;
      {
        // A refused port is a warning, not a refusal: the module is deployed and the app serves by hostname, so the row keeps its result and carries the warning.
        auto lp = live_ports.find(id);
        const long have_port = lp != live_ports.end() && lp->second.open ? lp->second.port : 0;
        const long want_port = granted.count(id) ? granted[id] : 0;
        auto port_warning = [&](const std::string& why) {
          const std::string line = id + ": " + why + "; the app is served by hostname without its port";
          if (reported.insert(line).second) say(line);
          warnings.push_back({"port", d.port, appports::reason(why, d.port)});
        };
        if (want_port > 0 && have_port != want_port) {
          const std::string r = admin_line("app-port " + id + " " + std::to_string(want_port));
          if (ok_reply(r)) {
            dep.port = want_port;
            say(id + ": listening on port " + std::to_string(want_port) + (o.listen_host != "127.0.0.1" && o.listen_host != "::1" ? " (beyond this machine, like the main port; there is no TLS)" : ""));
            applied_now();
          } else port_warning(r.compare(0, 6, "error ") ? r : r.substr(6));
        } else if (want_port == 0 && port_refused.count(id)) {
          // Refused here, before the daemon was asked: ask it, so that it records the refusal too (GET /apps, `list --json` and the `ports` verb show it) in its own words.
          if (lp == live_ports.end() || lp->second.open || lp->second.port != d.port) admin_line("app-port " + id + " " + std::to_string(d.port));
          port_warning(port_refused[id]);
        } else if (port_on_main.count(id)) {
          // dev.port is the main port (wrangler writes 8787, which is also this serve's default): no refusal and no listener of its own, the app is reached on the main listener by hostname.
          const std::string line = id + ": dev.port " + std::to_string(d.port) + " is this daemon's own port; the app is reached on it by hostname, no port of its own is opened";
          if (reported.insert(line).second) say(line);
        }
      }
      const std::string svc = join(d.services, ",");
      if (svc != dep.services) {
        const std::string r = admin_line("services " + id + " " + (svc.empty() ? "-" : svc));
        if (ok_reply(r)) { dep.services = svc; applied_now(); } else { say(id + ": services refused: " + r); refused_now("services refused: " + r); }
      }
      out.warnings = warnings;
      outcome[id] = out;
    }
    // Apps the daemon holds that the folder no longer has: removed after the grace period (never at once: a swap renames the old folder away first).
    if (!only.empty()) return;
    if (s.incomplete) return;  // a target could not be read this round (said by report): an app missing from it is not known to be gone
    for (const auto& [id, l] : live) {
      if (s.apps.count(id)) continue;
      bool building_here = false;
      for (const auto& b : s.building) if (basename_of(b) == id) building_here = true;
      if (app_dir.count(id) && (s.held.count(app_dir[id]) || s.building.count(app_dir[id]))) building_here = true;  // its files are broken or rebuilding at the moment: the last good version keeps serving
      if (building_here) { missing_since.erase(id); continue; }
      auto m = missing_since.emplace(id, now).first;
      if (now - m->second < o.grace_ms / 1000.0) { dirty_again = true; continue; }
      const std::string r = admin_line("remove " + id);
      if (ok_reply(r)) { say("removed " + id + " (its folder is gone; its data is kept: the admin verb `purge` deletes it)"); applied.erase(id); failed.erase(id); failed_why.erase(id); rolled_back.erase(id); last_stamp.erase(id); missing_since.erase(id); app_dir.erase(id); cache.erase(id); prune(id, {}); }
      else say("cannot remove " + id + ": " + r);
    }
  }
  bool dirty_again = false;

  // ---- the operator API: HTTP over a unix socket (0600, in the 0700 directory), a bearer token required ----
  //   GET /status        {"ok":true,"pid","daemon","uptime_s","listen","state","isolation","apps","awake"}
  //   GET /apps          [{"id","state","pid","version","hosts":[...],"probation","rolledBackAt","rolledBackVersion","rolledBackReason"}]
  //                      `version` is what serves now; `probation` is true while the daemon still judges it (its first requests after a deploy); the rolledBack fields are the
  //                      daemon's last probation rollback of the app (null when there is none, or after a deploy of another version)
  //   GET /logs/ID[?lines=N]   the app's last lines (a JSON array, N up to 1000, default 100)
  //   GET /tail/ID[,ID...]|*   log lines, requests and exceptions as JSON lines, until the client closes
  //   POST /reload       rescan the targets now and deploy what changed (an operator who just wrote files does not wait for the scan):
  //                      {"ok":true,"apps":N,"results":[ROW...]}, ROW = {"id","version","result","reason","warnings"}, one per app looked at (not apps still waiting for a scan).
  //                      warnings: [{"kind":"port","port":N,"reason":"..."}], empty for none: the app's own port (dev.port) was refused (below 1024, another app's, held by another program).
  //                      The app is deployed and serves by hostname; the row's result is not "refused" for that.
  //   POST /reload/ID    the same for the app ID alone (its id, the wrangler `name`): the row ({"ok":true,"id","version","result","reason"}), 404 for an id with no folder.
  //                      It answers after the swap, not after probation: "deployed" means the new version serves; the verdict on its first requests is
  //                      GET /apps (`probation`, `rolledBackAt`, `rolledBackReason`). result: deployed | unchanged | refused | rolled_back.
  // The token is 32 random bytes in hex, made on the first start into STATE/admin.token (0600) and kept: a restart does not change it.
  // The daemon's own admin socket (daemon.sock, same directory) is an internal line protocol; only this process talks to it.
  struct ApiConn { int fd = -1, upstream = -1; std::string in; double deadline = 0; };
  std::string api, token, token_path;
  int api_fd = -1;
  std::vector<ApiConn> conns;
  long port_actual = 0;
  double started = 0;
  bool trust_stamps = false;

  static std::string jstr(const std::string& s) {
    std::string out = "\"";
    for (unsigned char c : s) {
      if (c == '"') out += "\\\"";
      else if (c == '\\') out += "\\\\";
      else if (c == '\n') out += "\\n";
      else if (c < 0x20) { char b[8]; snprintf(b, sizeof(b), "\\u%04x", c); out += b; }
      else out += (char)c;
    }
    return out + "\"";
  }
  static bool ct_equal(const std::string& a, const std::string& b) {
    unsigned char diff = a.size() == b.size() ? 0 : 1;
    for (size_t i = 0; i < a.size(); i++) diff |= (unsigned char)(a[i] ^ b[i % std::max<size_t>(b.size(), 1)]);
    return diff == 0 && !b.empty();
  }
  static bool token_valid(const std::string& t) { return t.size() == 64 && t.find_first_not_of("0123456789abcdef") == std::string::npos; }
  // The token: read from PATH when it is a good one of ours, else made (O_EXCL, 0600) and written.
  static bool load_or_make_token(const std::string& path, std::string& token) {
    struct stat st;
    if (!lstat(path.c_str(), &st)) {
      if (S_ISREG(st.st_mode) && st.st_uid == geteuid() && read_file(path, token, 256)) {
        while (!token.empty() && (token.back() == '\n' || token.back() == '\r')) token.pop_back();
        if (token_valid(token)) { if ((st.st_mode & 077) && chmod(path.c_str(), 0600)) return false; return true; }
      }
      unlink(path.c_str());  // not ours, not a file, or not a token: replace it
    }
    unsigned char raw[32];
    int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return false;
    size_t got = 0;
    while (got < sizeof(raw)) { ssize_t n = read(fd, raw + got, sizeof(raw) - got); if (n <= 0) { if (n < 0 && errno == EINTR) continue; close(fd); return false; } got += (size_t)n; }
    close(fd);
    static const char hex[] = "0123456789abcdef";
    token.clear();
    for (unsigned char b : raw) { token += hex[b >> 4]; token += hex[b & 15]; }
    return write_atomic(path, token + "\n", 0600);
  }

  bool api_listen() {
    sockaddr_un a{};
    a.sun_family = AF_UNIX;
    if (api.size() >= sizeof(a.sun_path)) return false;
    memcpy(a.sun_path, api.c_str(), api.size() + 1);
    api_fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
    if (api_fd < 0) return false;
    unlink(api.c_str());
    const mode_t old = umask(077);
    const int r = bind(api_fd, (sockaddr*)&a, sizeof(a));
    umask(old);
    if (r || chmod(api.c_str(), 0600) || listen(api_fd, 16)) { close(api_fd); api_fd = -1; return false; }
    return true;
  }

  static bool send_all(int fd, const std::string& data, int timeout_ms = 3000) {
    size_t at = 0;
    const double until = mono() + timeout_ms / 1000.0;
    while (at < data.size()) {
      const ssize_t n = send(fd, data.data() + at, data.size() - at, MSG_NOSIGNAL | MSG_DONTWAIT);
      if (n > 0) { at += (size_t)n; continue; }
      if (n < 0 && errno == EINTR) continue;
      if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
        const int left = (int)((until - mono()) * 1000);
        if (left <= 0) return false;
        pollfd p{fd, POLLOUT, 0};
        poll(&p, 1, left);
        continue;
      }
      return false;
    }
    return true;
  }
  static void respond(int fd, int status, const char* reason, const char* type, const std::string& body, const std::string& extra = "") {
    send_all(fd, "HTTP/1.1 " + std::to_string(status) + " " + reason + "\r\nContent-Type: " + type + "\r\nContent-Length: " + std::to_string(body.size()) + "\r\nCache-Control: no-store\r\n" + extra + "Connection: close\r\n\r\n" + body);
  }
  static void respond_json(int fd, int status, const char* reason, const std::string& body) { respond(fd, status, reason, "application/json", body + "\n"); }
  static bool id_ok(const std::string& id) {
    if (id.empty() || id.size() > 64) return false;
    for (char c : id) if (!(isalnum((unsigned char)c) || c == '-' || c == '_')) return false;
    return true;
  }

  struct AppRow { std::string id, state, module, version; long pid = -1; std::vector<std::string> hosts; long port = 0; std::string port_refused; };
  bool list_apps(std::vector<AppRow>& rows) {
    std::string r;
    if (!admin_call(admin, "list", r)) return false;
    size_t at = 0;
    while (at < r.size()) {
      size_t end = r.find('\n', at);
      if (end == std::string::npos) end = r.size();
      const std::string line = r.substr(at, end - at);
      at = end + 1;
      if (line.compare(0, 4, "app ")) continue;
      std::vector<std::string> w;
      size_t p = 0;
      while ((p = line.find_first_not_of(' ', p)) != std::string::npos) { size_t q = line.find(' ', p); w.push_back(line.substr(p, q == std::string::npos ? std::string::npos : q - p)); if (q == std::string::npos) break; p = q; }
      if (w.size() < 4) continue;
      AppRow row;
      row.id = w[1];
      row.state = w[2];
      if (!row.state.compare(0, 4, "pid:")) { row.pid = strtol(row.state.c_str() + 4, nullptr, 10); row.state = "awake"; }
      row.module = w[3];
      row.version = vid_of(w[3]);
      for (size_t i = 4; i < w.size(); i++) row.hosts.push_back(w[i]);
      rows.push_back(std::move(row));
    }
    std::map<std::string, LivePort> ports;
    if (read_ports(ports)) for (auto& row : rows) {
      auto p = ports.find(row.id);
      if (p == ports.end()) continue;
      if (p->second.open) row.port = p->second.port;
      else row.port_refused = "port " + std::to_string(p->second.port) + " refused: " + p->second.why;
    }
    return true;
  }

  std::string targets_json() { std::string out = "["; for (size_t i = 0; i < o.targets.size(); i++) out += (i ? "," : "") + jstr(o.targets[i]); return out + "]"; }
  std::string isolation_text() { std::string r; return admin_call(admin, "isolation", r, 5000) && ok_reply(r) && r.size() > 3 ? r.substr(3) : ""; }

  // One app's row of a reload: result deployed | unchanged | refused | rolled_back, the reason for the last two, and the warnings (a refused port).
  std::string result_row(const std::string& id, const Outcome& out, bool request_ok = false) {
    std::string warnings;
    for (const auto& w : out.warnings) warnings += std::string(warnings.empty() ? "" : ",") + "{\"kind\":" + jstr(w.kind) + ",\"port\":" + std::to_string(w.port) + ",\"reason\":" + jstr(w.reason) + "}";
    return std::string("{") + (request_ok ? "\"ok\":true," : "") + "\"id\":" + jstr(id) + ",\"version\":" + (out.version.empty() ? "null" : jstr(out.version)) + ",\"result\":" + jstr(out.result) + ",\"reason\":" + (out.reason.empty() ? "null" : jstr(out.reason)) + ",\"warnings\":[" + warnings + "]}";
  }

  // One complete request. Returns true when the connection is finished (closed by the caller), false when it became a stream.
  bool api_handle(ApiConn& c) {
    const size_t line_end = c.in.find("\r\n");
    const std::string first = c.in.substr(0, line_end);
    const size_t s1 = first.find(' '), s2 = first.rfind(' ');
    if (s1 == std::string::npos || s2 == s1 || first.compare(s2 + 1, 5, "HTTP/")) { respond_json(c.fd, 400, "Bad Request", "{\"error\":\"not an HTTP request\"}"); return true; }
    const std::string method = first.substr(0, s1), target = first.substr(s1 + 1, s2 - s1 - 1);
    std::string bearer;
    for (size_t at = line_end + 2; at < c.in.size();) {
      size_t end = c.in.find("\r\n", at);
      if (end == std::string::npos || end == at) break;
      std::string h = c.in.substr(at, end - at);
      at = end + 2;
      const size_t colon = h.find(':');
      if (colon == std::string::npos) continue;
      std::string name = h.substr(0, colon);
      for (char& ch : name) ch = (char)tolower((unsigned char)ch);
      if (name != "authorization") continue;
      size_t v = colon + 1;
      while (v < h.size() && (h[v] == ' ' || h[v] == '\t')) v++;
      if (!strncasecmp(h.c_str() + v, "bearer ", 7)) { bearer = h.substr(v + 7); while (!bearer.empty() && (bearer.back() == ' ' || bearer.back() == '\t')) bearer.pop_back(); }
    }
    if (!ct_equal(bearer, token)) { respond(c.fd, 401, "Unauthorized", "application/json", "{\"error\":\"a bearer token is required (the file admin.token in the state directory)\"}\n", "WWW-Authenticate: Bearer\r\n"); return true; }
    std::string path = target, query;
    if (const size_t q = target.find('?'); q != std::string::npos) { path = target.substr(0, q); query = target.substr(q + 1); }
    auto need = [&](const char* want) { if (method == want) return true; respond_json(c.fd, 405, "Method Not Allowed", "{\"error\":\"use " + std::string(want) + "\"}"); return false; };
    if (path == "/status") {
      if (!need("GET")) return true;
      std::vector<AppRow> rows;
      if (!list_apps(rows)) { respond_json(c.fd, 502, "Bad Gateway", "{\"ok\":false,\"error\":\"the daemon did not answer\"}"); return true; }
      long awake = 0;
      for (const auto& r : rows) if (r.state == "awake") awake++;
      const std::string shown = o.listen_host.find(':') != std::string::npos ? "[" + o.listen_host + "]" : o.listen_host;
      respond_json(c.fd, 200, "OK", "{\"ok\":true,\"pid\":" + std::to_string(getpid()) + ",\"daemon\":" + std::to_string((long)daemon) + ",\"uptime_s\":" + std::to_string((long)(mono() - started)) + ",\"listen\":" + jstr(shown + ":" + std::to_string(port_actual)) + ",\"state\":" + jstr(o.state) + ",\"isolation\":" + jstr(isolation_text()) + ",\"targets\":" + targets_json() + ",\"apps\":" + std::to_string(rows.size()) + ",\"awake\":" + std::to_string(awake) + "}");
      return true;
    }
    if (path == "/apps") {
      if (!need("GET")) return true;
      std::vector<AppRow> rows;
      if (!list_apps(rows)) { respond_json(c.fd, 502, "Bad Gateway", "{\"ok\":false,\"error\":\"the daemon did not answer\"}"); return true; }
      std::map<std::string, DeployStatus> status;
      read_deploy_status(status);
      std::string body = "[";
      for (size_t i = 0; i < rows.size(); i++) {
        const AppRow& r = rows[i];
        const auto st = status.find(r.id);
        const bool rolled = st != status.end() && st->second.rolled;
        body += std::string(i ? "," : "") + "{\"id\":" + jstr(r.id) + ",\"state\":" + jstr(r.state) + ",\"pid\":" + (r.pid >= 0 ? std::to_string(r.pid) : "null") + ",\"version\":" + jstr(r.version) + ",\"hosts\":[";
        for (size_t k = 0; k < r.hosts.size(); k++) body += (k ? "," : "") + jstr(r.hosts[k]);
        body += std::string("],\"port\":") + (r.port > 0 ? std::to_string(r.port) : "null") + ",\"portRefused\":" + (r.port_refused.empty() ? "null" : jstr(r.port_refused)) + ",\"probation\":" + (st != status.end() && st->second.probation ? "true" : "false") + ",\"rolledBackAt\":" + (rolled ? std::to_string(st->second.at) : "null") + ",\"rolledBackVersion\":" + (rolled ? jstr(st->second.version) : "null") + ",\"rolledBackReason\":" + (rolled ? jstr(st->second.reason) : "null") + "}";
      }
      respond_json(c.fd, 200, "OK", body + "]");
      return true;
    }
    if (!path.compare(0, 6, "/logs/")) {
      if (!need("GET")) return true;
      const std::string id = path.substr(6);
      long lines = 100;
      if (!query.compare(0, 6, "lines=")) { char* end = nullptr; lines = strtol(query.c_str() + 6, &end, 10); if (*end || lines < 1 || lines > 1000) { respond_json(c.fd, 400, "Bad Request", "{\"error\":\"lines is 1 to 1000\"}"); return true; } }
      if (!id_ok(id)) { respond_json(c.fd, 400, "Bad Request", "{\"error\":\"not an app id\"}"); return true; }
      const std::string r = admin_line("logs " + id + " " + std::to_string(lines));
      if (!ok_reply(r)) { respond_json(c.fd, r.find("unknown app") != std::string::npos ? 404 : 502, r.find("unknown app") != std::string::npos ? "Not Found" : "Bad Gateway", "{\"error\":" + jstr(r) + "}"); return true; }
      respond_json(c.fd, 200, "OK", r.substr(3));
      return true;
    }
    if (!path.compare(0, 6, "/tail/")) {
      if (!need("GET")) return true;
      std::string ids = path.substr(6), line = "tail";
      size_t p = 0;
      while (p <= ids.size()) {
        size_t q = ids.find(',', p);
        if (q == std::string::npos) q = ids.size();
        const std::string one = ids.substr(p, q - p);
        if (one != "*" && !id_ok(one)) { respond_json(c.fd, 400, "Bad Request", "{\"error\":\"not an app id\"}"); return true; }
        line += " " + one;
        p = q + 1;
      }
      sockaddr_un a{};
      a.sun_family = AF_UNIX;
      memcpy(a.sun_path, admin.c_str(), admin.size() + 1);
      int up = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
      if (up < 0 || connect(up, (sockaddr*)&a, sizeof(a)) || !send_all(up, line + "\n")) { if (up >= 0) close(up); respond_json(c.fd, 502, "Bad Gateway", "{\"error\":\"the daemon did not answer\"}"); return true; }
      std::string head;
      const double until = mono() + 5;
      while (head.find('\n') == std::string::npos && mono() < until) {
        pollfd pf{up, POLLIN, 0};
        if (poll(&pf, 1, 200) > 0) { char buf[512]; const ssize_t n = read(up, buf, sizeof(buf)); if (n <= 0) break; head.append(buf, (size_t)n); }
      }
      const size_t nl = head.find('\n');
      if (nl == std::string::npos || head.compare(0, 2, "ok")) { close(up); const std::string why = nl == std::string::npos ? "the daemon did not answer" : head.substr(0, nl); respond_json(c.fd, why.find("unknown app") != std::string::npos ? 404 : 502, why.find("unknown app") != std::string::npos ? "Not Found" : "Bad Gateway", "{\"error\":" + jstr(why) + "}"); return true; }
      if (!send_all(c.fd, "HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n" + head.substr(nl + 1))) { close(up); return true; }
      c.upstream = up;
      return false;
    }
    if (path == "/reload") {
      if (!need("POST")) return true;
      trust_stamps = true;
      dirty_again = false;
      reconcile(false);
      trust_stamps = false;
      std::vector<AppRow> rows;
      list_apps(rows);
      std::string results = "[";
      for (const auto& [id, out] : outcome) results += std::string(results.size() > 1 ? "," : "") + result_row(id, out);
      respond_json(c.fd, 200, "OK", "{\"ok\":true,\"apps\":" + std::to_string(rows.size()) + ",\"results\":" + results + "]}");
      return true;
    }
    if (!path.compare(0, 8, "/reload/")) {
      if (!need("POST")) return true;
      const std::string id = path.substr(8);
      if (!id_ok(id)) { respond_json(c.fd, 400, "Bad Request", "{\"error\":\"not an app id\"}"); return true; }
      trust_stamps = true;
      dirty_again = false;
      reconcile(false, id);
      trust_stamps = false;
      auto it = outcome.find(id);
      if (it != outcome.end()) { respond_json(c.fd, 200, "OK", result_row(id, it->second, true)); return true; }
      // Not an app the folder describes now: a folder that is still being built, or one whose files cannot be served as written, answers with what is wrong.
      Scan again = scan(o);
      for (const auto& b : again.building) if (basename_of(b) == id) { respond_json(c.fd, 200, "OK", result_row(id, Outcome{"refused", "no module.so in " + b + " yet (the build has not finished)", ""}, true)); return true; }
      for (const auto& h : again.held) if (basename_of(h) == id || (again.held_id.count(h) && again.held_id[h] == id)) { respond_json(c.fd, 200, "OK", result_row(id, Outcome{"refused", again.why_held[h], ""}, true)); return true; }
      respond_json(c.fd, 404, "Not Found", "{\"ok\":false,\"id\":" + jstr(id) + ",\"error\":\"no app with this id in the folders sproutd serve watches\"}");
      return true;
    }
    respond_json(c.fd, 404, "Not Found", "{\"error\":\"no such route (GET /status, GET /apps, GET /logs/ID, GET /tail/ID, POST /reload, POST /reload/ID)\"}");
    return true;
  }
  void api_close(size_t i) {
    if (conns[i].fd >= 0) close(conns[i].fd);
    if (conns[i].upstream >= 0) close(conns[i].upstream);
    conns.erase(conns.begin() + (long)i);
  }
  void api_accept() {
    for (;;) {
      const int fd = accept4(api_fd, nullptr, nullptr, SOCK_NONBLOCK | SOCK_CLOEXEC);
      if (fd < 0) return;
      ucred cred{};
      socklen_t len = sizeof(cred);
      if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) || cred.uid != geteuid() || conns.size() >= 64) { close(fd); continue; }
      ApiConn c;
      c.fd = fd;
      c.deadline = mono() + 5;
      conns.push_back(std::move(c));
    }
  }
  // After poll: read what came, answer complete requests, move stream bytes, drop the dead and the slow.
  void api_service(const std::vector<pollfd>& fds, size_t first_conn_fd) {
    // fds[first_conn_fd + 2*k] is conns[k].fd and fds[first_conn_fd + 2*k + 1] its upstream (or -1).
    std::vector<bool> drop(conns.size(), false);
    for (size_t k = 0; k < conns.size(); k++) {
      ApiConn& c = conns[k];
      const pollfd& cp = fds[first_conn_fd + 2 * k];
      const pollfd& up = fds[first_conn_fd + 2 * k + 1];
      if (c.upstream >= 0) {
        if (up.revents & (POLLIN | POLLHUP)) {
          char buf[8192];
          const ssize_t n = read(c.upstream, buf, sizeof(buf));
          if (n <= 0 || !send_all(c.fd, std::string(buf, (size_t)n))) drop[k] = true;
        }
        if (cp.revents & (POLLIN | POLLHUP | POLLERR)) { char sink[256]; const ssize_t n = read(c.fd, sink, sizeof(sink)); if (n == 0 || (n < 0 && errno != EAGAIN && errno != EINTR)) drop[k] = true; }
        continue;
      }
      if (cp.revents & (POLLIN | POLLHUP | POLLERR)) {
        char buf[4096];
        const ssize_t n = read(c.fd, buf, sizeof(buf));
        if (n == 0 || (n < 0 && errno != EAGAIN && errno != EINTR)) { drop[k] = true; continue; }
        if (n > 0) c.in.append(buf, (size_t)n);
        if (c.in.size() > 8192) { respond_json(c.fd, 431, "Request Header Fields Too Large", "{\"error\":\"too large\"}"); drop[k] = true; continue; }
        if (c.in.find("\r\n\r\n") != std::string::npos) { if (api_handle(c)) drop[k] = true; else c.in.clear(); }
      }
      if (!drop[k] && c.upstream < 0 && mono() > c.deadline) { respond_json(c.fd, 408, "Request Timeout", "{\"error\":\"no complete request in 5 s\"}"); drop[k] = true; }
    }
    for (size_t k = conns.size(); k-- > 0;) if (drop[k]) api_close(k);
  }

  // ---- the daemon process ----
  bool start_daemon(std::string& first_line) {
    int pipefd[2];
    if (pipe2(pipefd, O_CLOEXEC)) return false;
    daemon = fork();
    if (daemon < 0) return false;
    if (!daemon) {
      prctl(PR_SET_PDEATHSIG, SIGTERM);
      dup2(pipefd[1], 1);
      sigset_t none;
      sigemptyset(&none);
      sigprocmask(SIG_SETMASK, &none, nullptr);
      char arg0[] = "native-host", arg1[] = "serve";
      std::string c = conf;
      char* args[] = {arg0, arg1, c.data(), nullptr};
      execv("/proc/self/exe", args);
      _exit(126);
    }
    close(pipefd[1]);
    out_fd = pipefd[0];
    first_line.clear();
    const double until = mono() + 60;
    while (mono() < until) {
      pollfd p{out_fd, POLLIN, 0};
      const int r = poll(&p, 1, 200);
      if (r > 0) {
        char buf[4096];
        const ssize_t n = read(out_fd, buf, sizeof(buf));
        if (n <= 0) break;
        first_line.append(buf, (size_t)n);
        if (first_line.find('\n') != std::string::npos) { first_line.resize(first_line.find('\n')); return true; }
      }
      int status;
      if (waitpid(daemon, &status, WNOHANG) == daemon) { daemon = -1; return false; }
    }
    return false;
  }
};

static void usage() {
  fprintf(stderr,
    "usage: sproutd serve [options] TARGET...   (sproutd serve -h lists every option and every wrangler field)\n"
    "       sproutd status | health | list [--verbose | --json] | isolation | logs ID [LINES] | tail ID... | reload [ID] | token [--state DIR]\n"
    "       sproutd service install [--listen [HOST:]PORT] | uninstall | status\n"
    "TARGET: a wrangler.json, wrangler.jsonc or wrangler.toml, a directory with one, or a directory of app directories (watched). Apps are compiled ahead of time (module.so).\n"
    "Listens on 127.0.0.1:8787 unless -s http=ADDR or --listen says otherwise (a public address needs a proxy in front for HTTPS).\n");
}

// The wrangler fields, from the same table the file reader checks against (src/sproutd-wrangler.h), so the help cannot differ from what is accepted.
static std::string fields_help() {
  std::string out;
  auto list = [&](const char* title, char kind) {
    std::string line;
    std::string block = std::string(title) + "\n";
    bool any = false;
    for (const auto& r : sproutd::field_table()) {
      if (r.kind != kind) continue;
      any = true;
      if (line.size() + strlen(r.name) + 2 > 74) { block += "    " + line + "\n"; line.clear(); }
      line += (line.empty() ? "" : ", ") + std::string(r.name);
    }
    if (!line.empty()) block += "    " + line + "\n";
    if (any) out += block;
  };
  list("  served from the file (read at serve time; binding names are checked against build.json):", 'S');
  list("  taken by the build (the compiled module carries them; serve has nothing to do):", 'B');
  list("  meaningless when self-hosted (accepted quietly):", 'H');
  list("  no engine here (the build refuses them; serve takes only an app already compiled that names one, and says so at start: vpc_services and vpc_networks always, the others with --verbose):", 'U');
  out += "  partly served: need --experimental, and an app that uses one without the flag is refused:\n";
  for (const auto& r : sproutd::field_table()) if (r.kind == 'P') out += std::string("    ") + r.name + ": " + r.caveat + "\n";
  for (const auto& r : sproutd::field_table()) if (r.kind == 'S' && r.caveat[0]) out += std::string("  note: ") + r.name + ": " + r.caveat + "\n";
  for (const auto& r : sproutd::field_table()) if (r.kind == 'U' && r.caveat[0]) out += std::string("  note: ") + r.name + ": " + r.caveat + "\n";
  return out;
}

static std::string help_text() {
  return std::string(
    "sproutd serve: serve compiled Sproutboat apps from their wrangler files, as one normal user.\n"
    "\n"
    "Usage:\n"
    "  sproutd serve [options] TARGET...\n"
    "  sproutd status | health | list [--verbose | --json] | isolation | logs ID [LINES] | tail ID... | reload [ID] | token [--state DIR]\n"
    "  sproutd service install [--listen [HOST:]PORT] | uninstall | status\n"
    "\n"
    "TARGET is a wrangler.json, wrangler.jsonc or wrangler.toml, a directory holding one, or a directory of such directories (an apps folder, watched).\n"
    "An app is compiled ahead of time: its directory holds module.so (or .sproutboat/build/sproutd/module.so), the wrangler file,\n"
    "and build.json (written by 'sproutd build'). sproutd serve compiles a project first when its source changed. Add .dev.vars or secrets.env for secrets.\n"
    "\n"
    "Output is plain text: the serving line, one line per app with its hostnames, what the apps print, and errors. The small commands print one line per result with\n"
    "a check or cross mark; colour is used on a terminal only, never when piped or with NO_COLOR. --json prints the operator API's JSON instead.\n"
    "\n"
    "sproutd list prints APP, STATE, PID and MEMORY (PSS in MiB) for each app and a total. --verbose adds each app's version, its own port (dev.port) and hostnames and a closing\n"
    "'ok N' line (SPROUTD_VERBOSE=1 does the same); --json prints one JSON document with every field.\n"
    "\n"
    "Options:\n"
    "  -s, --socket-addr http=ADDR        Serve on ADDR, as in -s http=*:8080: HOST:PORT, :PORT or PORT, '*' for every interface\n"
    "      --listen [HOST:]PORT           The same in sproutd's own spelling (default 127.0.0.1:8787; HOST an IP address or 'localhost')\n"
    "      --data-dir DIR                 Keep state in DIR (default PROJECT/.wrangler/state/sproutd/, PROJECT the first TARGET's directory;\n"
    "      --state DIR                    an existing PROJECT/.sproutd from an earlier sproutd is kept). --state is the same option\n"
    "  -w, --watch                        Reload when files change (always on: accepted for muscle memory)\n"
    "      --experimental                 Allow the partly served wrangler fields and the experimental static-assets forms listed below\n"
    "      --verbose                      Also print what a start knows: notes about each app, the state directory, the admin API, the isolation\n"
    "                                     report and the open provider's notice (SPROUTD_VERBOSE=1 does the same)\n"
    "      --shutdown-delay-ms N          After the first SIGTERM keep serving N ms (default 5000, 0 to 120000) before the drain;\n"
    "                                     SPROUTD_SHUTDOWN_DELAY_MS sets the default\n"
    "      --runtime DIR                  The generation's native-host directory (default: this executable's)\n"
    "      --reap-ms N                    Stop an idle app after N ms (default 300000)\n"
    "      --memory-mb N, --cpu-ms N, --wall-ms N   Limits for every app (a wrangler limits.cpu_ms of one app wins for its CPU)\n"
    "      --rescan-ms N                  Folder rescan interval (default 1000)\n"
    "      --remove-grace-ms N            How long a vanished app folder may stay away before the app is removed (default 5000)\n"
    "  -h, --help                         Print this help\n"
    "\n"
    "Readiness and stopping:\n"
    "  GET /ready on the listen port answers 200 'ok' while serving and 503 'draining' from the first SIGTERM, for any Host that no\n"
    "  app route claims (a load balancer probing the address, not an app's name). On SIGTERM the daemon goes on serving for\n"
    "  --shutdown-delay-ms, then drains: it stops accepting, finishes the requests in flight and exits. A second SIGTERM skips the\n"
    "  delay and drains at once; one more exits at once. SIGINT drains at once, with no delay. The supervisor's grace period must\n"
    "  cover the delay plus the drain.\n"
    "\n"
    "Wrangler fields (the top level of each app's file; any other field is an error that names it):\n") + fields_help() +
    "  env sections are not read: the file's top level is what is served. Routes: HOST or HOST/PREFIX, no wildcard hostnames.\n"
    "\n"
    "Binding caveats:\n"
    "  KV, D1, R2, Durable Objects and queues keep their data under STATE/data/ID, private to each app; their names are compiled into the module,\n"
    "  so a name the file adds or drops needs 'sproutboat build' again (serve says which). Vars that are strings and secrets are read at serve time.\n"
    "  Cron triggers and non-string vars are compiled in. The Cache API is partial and has no wrangler field. Static assets are served by sproutd itself\n"
    "  from the directory beside the wrangler file, before the worker, and never wake the app; the files, env.ASSETS, run_worker_first, html_handling and\n"
    "  not_found_handling work without --experimental. _headers, _redirects, .assetsignore, base_path and other assets.* fields need --experimental\n"
    "  (and are not applied), and baked assets over the module's static-data budget are refused at build; see docs/operations.md, \"Static assets\".\n"
    "  Apps run with rlimits only\n"
    "  (no uid, cgroup, Landlock or seccomp): run apps you trust.\n";
}

// [HOST:]PORT, [V6]:PORT, HOST, or PORT. HOST is an IP literal.
static bool parse_listen(const std::string& text, std::string& host, long& port, std::string& error) {
  std::string h = text, p;
  if (!h.empty() && h[0] == '[') {
    const size_t close_bracket = h.find(']');
    if (close_bracket == std::string::npos) { error = "unbalanced ["; return false; }
    p = close_bracket + 1 < h.size() && h[close_bracket + 1] == ':' ? h.substr(close_bracket + 2) : "";
    h = h.substr(1, close_bracket - 1);
  } else if (h.find(':') != std::string::npos && h.find(':') == h.rfind(':')) {
    p = h.substr(h.find(':') + 1);
    h = h.substr(0, h.find(':'));
  } else if (h.find(':') == std::string::npos && !h.empty() && h.find_first_not_of("0123456789") == std::string::npos) {
    p = h;
    h.clear();
  }
  if (!p.empty() && !parse_number(p.c_str(), 0, 65535, port)) { error = "bad port \"" + p + "\""; return false; }
  if (!h.empty()) {
    // '*' is every interface (resolved by wildcard_host); anything else must be an address the daemon can bind.
    in_addr a4;
    in6_addr a6;
    if (h != "*" && h != "localhost" && inet_pton(AF_INET, h.c_str(), &a4) != 1 && inet_pton(AF_INET6, h.c_str(), &a6) != 1) { error = "\"" + h + "\" is not an IP address (use *, localhost or an address)"; return false; }
    host = h == "localhost" ? "127.0.0.1" : h;
  }
  return true;
}

// NAME is "admin.sock" (the operator API, token required) or "daemon.sock" (the daemon's own admin socket, an internal line protocol).
static std::string admin_socket_for(const std::string& state, bool create, const char* name = "admin.sock") {
  const std::string natural = state + "/" + name;
  if (natural.size() < 100) return natural;
  // sun_path holds 107 bytes: a long state path gets a short private directory of its own.
  const std::string dir = "/tmp/sproutd-" + std::to_string(geteuid()) + "-" + sha256_hex(state).substr(0, 10);
  if (create && !mkdir_private(dir)) return "";
  return dir + "/" + name;
}

static std::string find_admin(const std::string& state) {
  std::string path;
  if (read_file(state + "/admin.path", path, 4096)) { while (!path.empty() && path.back() == '\n') path.pop_back(); return path; }
  return admin_socket_for(state, false);
}

// Does anything accept connections on this socket?
static bool socket_alive(const std::string& path) {
  sockaddr_un a{};
  a.sun_family = AF_UNIX;
  if (path.size() >= sizeof(a.sun_path)) return false;
  memcpy(a.sun_path, path.c_str(), path.size() + 1);
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return false;
  const bool up = !connect(fd, (sockaddr*)&a, sizeof(a));
  close(fd);
  return up;
}

// '*' (every interface): '::' when this machine has IPv6 (the daemon listens on 127.0.0.1 beside it), else 0.0.0.0.
static std::string wildcard_host() {
  const int fd = socket(AF_INET6, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return "0.0.0.0";
  sockaddr_in6 a{};
  a.sin6_family = AF_INET6;
  const bool ok = !bind(fd, (sockaddr*)&a, sizeof(a));
  close(fd);
  return ok ? "::" : "0.0.0.0";
}

// The state directory when none is given: PROJECT/.wrangler/state/sproutd, where workerd puts its own (.wrangler/state/workerd). An earlier sproutd kept it in
// PROJECT/.sproutd: that directory, when it is there and the new one is not, keeps being used (its data is the apps' data), and LEGACY says so.
static std::string default_state(const std::string& project, bool* legacy = nullptr) {
  const std::string fresh = project + "/.wrangler/state/sproutd", old = project + "/.sproutd";
  if (legacy) *legacy = false;
  if (!is_dir(fresh) && is_dir(old)) { if (legacy) *legacy = true; return old; }
  return fresh;
}
// mkdir -p, for the default state directory only (an explicit one must have its parent already).
static bool mkdir_p(const std::string& path) {
  for (size_t at = path.find('/', 1); at != std::string::npos; at = path.find('/', at + 1)) {
    const std::string part = path.substr(0, at);
    if (mkdir(part.c_str(), 0755) && errno != EEXIST) return false;
  }
  return !mkdir(path.c_str(), 0755) || errno == EEXIST;
}

static int serve_main(int argc, char** argv) {
  Serve S;
  Options& o = S.o;
  if (const char* env = getenv("SPROUTD_SHUTDOWN_DELAY_MS")) {
    if (!parse_number(env, 0, 120000, o.shutdown_delay_ms)) { fprintf(stderr, "sproutd: SPROUTD_SHUTDOWN_DELAY_MS needs a number from 0 to 120000\n"); return 2; }
  }
  if (const char* env = getenv("SPROUTD_VERBOSE")) o.verbose = !strcmp(env, "1");
  for (int i = 2; i < argc; i++) {
    const std::string a = argv[i];
    auto value = [&](long lo, long hi, long& out) { std::string why; if (!parse_option_number(a, i + 1 < argc ? argv[i + 1] : nullptr, lo, hi, out, why)) { fprintf(stderr, "sproutd: %s\n", why.c_str()); return false; } i++; return true; };
    if (a == "--listen") {
      std::string error;
      if (i + 1 >= argc || !parse_listen(argv[i + 1], o.listen_host, o.port, error)) { fprintf(stderr, "sproutd: --listen needs [HOST:]PORT (HOST an IP address)%s%s\n", error.empty() ? "" : ": ", error.c_str()); return 2; }
      i++;
    }
    else if (a == "-h" || a == "--help") { fputs(help_text().c_str(), stdout); return 0; }
    else if (a == "-s" || a == "--socket-addr") {
      // workerd's spelling: NAME=ADDR. The one socket is called http.
      std::string spec = i + 1 < argc ? argv[i + 1] : "", error;
      const size_t eq = spec.find('=');
      if (eq == std::string::npos || spec.compare(0, eq, "http") != 0) { fprintf(stderr, "sproutd: %s needs http=ADDR (serve has one socket, named http), as in -s http=*:8080\n", a.c_str()); return 2; }
      if (!parse_listen(spec.substr(eq + 1), o.listen_host, o.port, error)) { fprintf(stderr, "sproutd: %s %s: ADDR is [HOST:]PORT or *:PORT%s%s\n", a.c_str(), spec.c_str(), error.empty() ? "" : ": ", error.c_str()); return 2; }
      i++;
    }
    else if ((a == "--state" || a == "--data-dir") && i + 1 < argc) o.state = argv[++i];
    else if (a == "-w" || a == "--watch") {}
    else if (a == "--experimental") o.experimental = true;
    else if (a == "--verbose") o.verbose = true;
    else if (a == "--shutdown-delay-ms") { if (!value(0, 120000, o.shutdown_delay_ms)) return 2; }
    else if (a == "--runtime" && i + 1 < argc) o.runtime = argv[++i];
    else if (a == "--reap-ms") { if (!value(1, 86400000, o.reap_ms)) return 2; }
    else if (a == "--memory-mb") { if (!value(LIMIT_MEMORY_MB.lo, LIMIT_MEMORY_MB.hi, o.memory_mb)) return 2; }  // the daemon's ranges (src/limit-ranges.h)
    else if (a == "--cpu-ms") { if (!value(LIMIT_CPU_MS.lo, LIMIT_CPU_MS.hi, o.cpu_ms)) return 2; }
    else if (a == "--wall-ms") { if (!value(LIMIT_WALL_MS.lo, LIMIT_WALL_MS.hi, o.wall_ms)) return 2; }
    else if (a == "--rescan-ms") { if (!value(100, 600000, o.rescan_ms)) return 2; }
    else if (a == "--remove-grace-ms") { if (!value(0, 3600000, o.grace_ms)) return 2; }
    else if (!a.empty() && a[0] == '-') { fprintf(stderr, "sproutd: unknown option %s\n", a.c_str()); usage(); return 2; }
    else o.targets.push_back(absolute(a));
  }
  if (o.targets.empty()) { usage(); return 2; }
  if (o.runtime.empty()) { char self[4096]; const ssize_t n = readlink("/proc/self/exe", self, sizeof(self) - 1); if (n <= 0) return 2; self[n] = 0; o.runtime = dirname_of(self); }
  o.runtime = absolute(o.runtime);
  if (!is_file(o.runtime + "/module-a.so") || !is_file(o.runtime + "/libsprout-native.so")) { fprintf(stderr, "sproutd: %s has no module-a.so and libsprout-native.so (--runtime DIR: the generation's native-host directory)\n", o.runtime.c_str()); return 2; }
  if (o.listen_host == "*") o.listen_host = wildcard_host();
  if (o.state.empty()) {
    const std::string project = is_file(o.targets[0]) ? dirname_of(o.targets[0]) : o.targets[0];
    bool legacy = false;
    o.state = default_state(project, &legacy);
    if (legacy && o.verbose) say("state: using " + o.state + ", from an earlier sproutd (move it to " + project + "/.wrangler/state/sproutd to use the new default)");
    else if (!legacy && !mkdir_p(o.state)) { fprintf(stderr, "sproutd: cannot make %s (--data-dir DIR keeps state elsewhere)\n", o.state.c_str()); return 2; }
  }
  o.state = absolute(o.state.empty() ? "." : o.state);
  if (!is_dir(dirname_of(o.state))) { fprintf(stderr, "sproutd: %s: no such directory\n", dirname_of(o.state).c_str()); return 2; }
  if (!mkdir_private(o.state)) { fprintf(stderr, "sproutd: cannot use %s as the state directory (it must be a directory of yours)\n", o.state.c_str()); return 2; }
  S.data = o.state + "/data";
  S.conf = o.state + "/serve.conf";
  S.mods = o.state + "/mods";
  if (!mkdir_private(S.data) || !mkdir_private(S.mods)) { fprintf(stderr, "sproutd: cannot make %s\n", o.state.c_str()); return 2; }
  S.admin = admin_socket_for(o.state, true, "daemon.sock");
  S.api = admin_socket_for(o.state, true, "admin.sock");
  if (S.admin.empty() || S.api.empty()) { fprintf(stderr, "sproutd: cannot make a directory for the admin sockets\n"); return 2; }
  // One serve per state: a second would fight the first over the sockets and the port.
  if (socket_alive(S.api) || socket_alive(S.admin)) { fprintf(stderr, "sproutd: a serve already answers on %s (stop it first, or use another --state)\n", S.api.c_str()); return 2; }
  S.token_path = o.state + "/admin.token";
  if (!S.load_or_make_token(S.token_path, S.token)) { fprintf(stderr, "sproutd: cannot make the admin token %s\n", S.token_path.c_str()); return 2; }
  S.started = mono();

  // Signals and the folder watch.
  sigset_t block;
  sigemptyset(&block);
  for (int sig : {SIGTERM, SIGINT, SIGHUP, SIGCHLD}) sigaddset(&block, sig);
  sigprocmask(SIG_BLOCK, &block, nullptr);
  S.signal_fd = signalfd(-1, &block, SFD_CLOEXEC | SFD_NONBLOCK);
  S.inotify_fd = inotify_init1(IN_CLOEXEC | IN_NONBLOCK);
  if (S.inotify_fd < 0) S.inotify_failed = true;

  Scan first = scan(o);
  S.report(first);
  if (first.apps.empty() && o.verbose) say("no app yet: waiting for one to appear in " + (o.targets.size() == 1 ? o.targets[0] : std::string("the targets")));
  std::map<std::string, Deployed> boot;
  const std::string conf_text = S.config_text(first, boot);
  if (!write_atomic(S.conf, conf_text, 0600)) { fprintf(stderr, "sproutd: cannot write %s\n", S.conf.c_str()); return 2; }
  S.applied = boot;
  for (const auto& [id, d] : first.apps) S.last_stamp[id] = d.stamp;
  std::string ready;
  if (!S.start_daemon(ready)) {
    fprintf(stderr, "sproutd: the daemon did not start (its messages are above; the config is %s)\n", S.conf.c_str());
    if (S.daemon > 0) { kill(S.daemon, SIGKILL); waitpid(S.daemon, nullptr, 0); }
    return 1;
  }
  long port = o.port;
  { const size_t p = ready.find("\"port\":"); if (p != std::string::npos) port = strtol(ready.c_str() + p + 7, nullptr, 10); }
  S.port_actual = port;
  if (!S.api_listen()) {
    fprintf(stderr, "sproutd: cannot listen on %s\n", S.api.c_str());
    kill(S.daemon, SIGTERM);
    waitpid(S.daemon, nullptr, 0);
    return 1;
  }
  write_atomic(o.state + "/admin.path", S.api + "\n", 0600);
  const std::string shown = o.listen_host == "127.0.0.1" ? "127.0.0.1" : o.listen_host;
  std::string isolation;
  if (o.verbose) { std::string r; if (admin_call(S.admin, "isolation", r, 5000) && ok_reply(r)) isolation = r.substr(3); }
  say("serving " + std::to_string(first.apps.size()) + " app(s) on http://" + (shown.find(':') != std::string::npos ? "[" + shown + "]" : shown) + ":" + std::to_string(port) + (isolation.empty() ? "" : " (" + isolation + ")"));
  {
    // The ports the daemon opened for the apps (an app's own `dev.port`), and those it could not: said here, beside the routes.
    std::map<std::string, Serve::LivePort> opened;
    S.read_ports(opened);
    const std::string shown_host = shown.find(':') != std::string::npos ? "[" + shown + "]" : shown;
    bool routed = false;
    for (const auto& [id, d] : first.apps) {
      auto p = opened.find(id);
      say("  " + id + " -> " + Serve::urls(d.routes, port) + (p != opened.end() && p->second.open ? " and http://" + shown_host + ":" + std::to_string(p->second.port) + "/" : ""));
      if (!d.routes.empty()) routed = true;
      if (p != opened.end() && !p->second.open) say("  " + id + ": " + p->second.why + "; the app is served by hostname without its port");
    }
    // The address above answers 404 on its own: the frontend picks the app from the Host header. Said once, since this was the first thing a new user hit.
    if (routed) say("apps are routed by host name: open an address listed above; a request to http://" + shown_host + ":" + std::to_string(port) + "/ or with another Host answers 404");
  }
  if (o.listen_host != "127.0.0.1" && o.listen_host != "::1") {
    // The apps' own ports are bound on the same addresses as the main port: each is one more door, with no TLS, to one app.
    std::map<std::string, Serve::LivePort> app_ports;
    S.read_ports(app_ports);
    std::string ports;
    for (const auto& [id, p] : app_ports) if (p.open) ports += (ports.empty() ? "" : ", ") + std::to_string(p.port) + " (" + id + ")";
    say("listening beyond this machine: the apps run as this user with no sandbox but their limits, and there is no TLS: put a proxy in front of it" + (ports.empty() ? "" : "; the apps' own ports are open on the same addresses: " + ports));
  }
  if (o.verbose) say("admin API " + S.api + " (mode 0600; a bearer token from " + S.token_path + " is required); state " + o.state);

  // The loop: events from the folder, signals, and a rescan every --rescan-ms.
  double next_scan = mono() + o.rescan_ms / 1000.0;
  bool stopping = false;
  int exit_code = 0;
  int signals_seen = 0;
  S.dirty_again = false;
  S.reconcile(true);
  for (;;) {
    std::vector<pollfd> fds = {{S.signal_fd, POLLIN, 0}, {S.inotify_fd, POLLIN, 0}, {S.out_fd, POLLIN, 0}, {stopping ? -1 : S.api_fd, POLLIN, 0}};
    const size_t first_conn = fds.size();
    double wake = next_scan;
    for (const auto& c : S.conns) {
      fds.push_back({c.fd, POLLIN, 0});
      fds.push_back({c.upstream, POLLIN, 0});
      if (c.upstream < 0) wake = std::min(wake, c.deadline);
    }
    const int wait = std::max(0, (int)((wake - mono()) * 1000));
    const int r = poll(fds.data(), (nfds_t)fds.size(), stopping ? 200 : wait);
    bool changed = false;
    // The connections the array was built for first (a new one has no pollfd yet), then new ones.
    if (!S.conns.empty()) S.api_service(fds, first_conn);
    if (r > 0 && (fds[3].revents & POLLIN)) S.api_accept();
    if (r > 0 && (fds[0].revents & POLLIN)) {
      signalfd_siginfo si;
      while (read(S.signal_fd, &si, sizeof(si)) == (ssize_t)sizeof(si)) {
        if (si.ssi_signo == SIGHUP) changed = true;
        else if (si.ssi_signo == SIGTERM || si.ssi_signo == SIGINT) {
          signals_seen++;
          // SIGTERM: the daemon keeps serving for --shutdown-delay-ms (/ready says 503) and then drains; a second SIGTERM skips the delay, a third exits at once.
          // SIGINT: no delay, the drain starts now (SIGUSR1 is the daemon's word for that).
          if (S.daemon > 0) kill(S.daemon, si.ssi_signo == SIGINT ? SIGUSR1 : SIGTERM);
          if (!stopping) say(si.ssi_signo == SIGINT || o.shutdown_delay_ms == 0 ? "stopping: the daemon finishes the requests in flight first" : "stopping: serving " + std::to_string(o.shutdown_delay_ms) + " ms more (/ready answers 503), then the daemon finishes the requests in flight; a second SIGTERM skips the wait");
          stopping = true;
        }
      }
    }
    if (r > 0 && S.inotify_fd >= 0 && (fds[1].revents & POLLIN) && S.drain_events()) { changed = true; next_scan = std::min(next_scan, mono() + 0.15); }
    if (r > 0 && (fds[2].revents & (POLLIN | POLLHUP))) { char sink[4096]; const ssize_t n = read(S.out_fd, sink, sizeof(sink)); if (n == 0) { close(S.out_fd); S.out_fd = -1; } }
    if (S.daemon > 0) {
      int status = 0;
      if (waitpid(S.daemon, &status, WNOHANG) == S.daemon) {
        S.daemon = -1;
        exit_code = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
        if (!stopping) say("the daemon stopped (status " + std::to_string(exit_code) + "); stopping too");
        break;
      }
    }
    if (stopping) { if (S.daemon <= 0) break; if (signals_seen >= 3) { kill(S.daemon, SIGKILL); } continue; }
    (void)changed;
    if (mono() >= next_scan) {
      S.dirty_again = false;
      S.reconcile(false);
      next_scan = mono() + (S.dirty_again ? std::min<double>(o.rescan_ms, 300) : (double)o.rescan_ms) / 1000.0;
    }
  }
  for (auto& c : S.conns) { if (c.fd >= 0) close(c.fd); if (c.upstream >= 0) close(c.upstream); }
  unlink(S.admin.c_str());
  unlink(S.api.c_str());
  return exit_code;
}

// ---- the small commands: the operator API, from a shell ----

// The client's text output: marks and blocks as in the CLI output style. Colour is used on a terminal only, and never with NO_COLOR.
static bool client_color(int fd) {
  const char* no_color = getenv("NO_COLOR");
  if (no_color && *no_color) return false;
  const char* term = getenv("TERM");
  if (term && !strcmp(term, "dumb")) return false;
  return isatty(fd) != 0;
}
static const char* const client_ok_mark = "\xE2\x9C\x93";    // check mark
static const char* const client_fail_mark = "\xE2\x9C\x97";  // cross mark
static const char* const client_warn_mark = "!";
static const char* const client_dot = " \xC2\xB7 ";          // middle dot, the separator of a header value
static std::string client_paint(const std::string& text, const char* code, bool on) {
  if (!on || text.empty()) return text;
  return std::string("\x1b[") + code + "m" + text + "\x1b[0m";
}
static std::string client_mark(const char* mark, const char* code, int fd) { return client_paint(mark, code, client_color(fd)); }
static std::string client_pad(const std::string& s, size_t width) { return s.size() >= width ? s : s + std::string(width - s.size(), ' '); }
static std::string client_plural(size_t n, const char* one, const char* many) { return std::to_string(n) + " " + (n == 1 ? one : many); }
static void client_header(const std::string& version, const std::string& value) {
  printf("%s sproutd %s   %s\n", client_mark(client_ok_mark, "92", 1).c_str(), version.c_str(), client_paint(value, "2", client_color(1)).c_str());
}
static void client_step_ok(const std::string& step, const std::string& value) {
  printf("%s %s%s\n", client_mark(client_ok_mark, "92", 1).c_str(), client_pad(step, 17).c_str(), client_paint(value, "2", client_color(1)).c_str());
}
static void client_step_fail(const std::string& step, const std::string& value) {
  fprintf(stderr, "%s %s%s\n", client_mark(client_fail_mark, "31", 2).c_str(), client_pad(step, 17).c_str(), value.c_str());
}
static void client_error(const std::string& what, const std::string& why = "", const std::string& next = "") {
  fprintf(stderr, "%s %s\n", client_mark(client_fail_mark, "31", 2).c_str(), what.c_str());
  if (!why.empty()) fprintf(stderr, "  %s\n", why.c_str());
  if (!next.empty()) fprintf(stderr, "  next: %s\n", next.c_str());
}
static void client_warning(const std::string& text) {
  fprintf(stderr, "%s %s\n", client_mark(client_warn_mark, "33", 2).c_str(), text.c_str());
}
static void client_block(const std::string& label, const std::string& value) {
  printf("  %-10s %s\n", label.c_str(), value.c_str());
}

// The release version from the VERSION file beside the executable (as `sproutd --version` reads it), else beside the path it was invoked by.
static std::string client_version(const char* argv0) {
  auto from_dir = [](const std::string& dir) -> std::string {
    std::string text;
    if (dir.empty() || !read_file(dir + "/VERSION", text, 256)) return "";
    const size_t first = text.find_first_not_of(" \t\r\n");
    if (first == std::string::npos) return "";
    size_t end = text.find_first_of("\r\n", first);
    std::string v = text.substr(first, end == std::string::npos ? std::string::npos : end - first);
    while (!v.empty() && (v.back() == ' ' || v.back() == '\t')) v.pop_back();
    return v;
  };
  char self[4096];
  const ssize_t n = readlink("/proc/self/exe", self, sizeof(self) - 1);
  if (n > 0) {
    self[n] = 0;
    const std::string v = from_dir(dirname_of(self));
    if (!v.empty()) return v;
  }
  if (argv0 && strchr(argv0, '/')) {
    const std::string v = from_dir(dirname_of(argv0));
    if (!v.empty()) return v;
  }
  return "unknown";
}

// The isolation report of the daemon as a phrase: `shared-uid missing=uid-per-app,landlock-abi-4,seccomp,cgroup,disk-quota`
// becomes `shared user, open mode (not running: uid per app, landlock, seccomp, cgroup, disk quota)`.
static std::string client_isolation(const std::string& raw) {
  std::string s = raw;
  size_t a = s.find_first_not_of(" \t\r\n");
  size_t b = s.find_last_not_of(" \t\r\n");
  s = a == std::string::npos ? "" : s.substr(a, b - a + 1);
  if (s.compare(0, 10, "isolation ") == 0) {
    s = s.substr(10);
    a = s.find_first_not_of(" \t\r\n");
    s = a == std::string::npos ? "" : s.substr(a);
  }
  if (s.empty() || s == "unknown") return "unknown";
  std::vector<std::string> words, missing;
  size_t p = 0;
  while (p < s.size()) {
    const size_t q = s.find(' ', p);
    const std::string w = s.substr(p, q == std::string::npos ? std::string::npos : q - p);
    if (w.compare(0, 8, "missing=") == 0) {
      std::string list = w.substr(8);
      size_t i = 0;
      while (i <= list.size()) {
        const size_t j = list.find(',', i);
        const std::string item = list.substr(i, j == std::string::npos ? std::string::npos : j - i);
        if (!item.empty()) missing.push_back(item);
        if (j == std::string::npos) break;
        i = j + 1;
      }
    } else if (!w.empty()) words.push_back(w);
    if (q == std::string::npos) break;
    p = q + 1;
  }
  const std::string level = words.empty() ? "" : words[0];
  std::string out;
  if (level == "full") out = "full";
  else if (level == "uids") out = "separate user per app";
  else if (level == "shared-uid") out = "shared user";
  else if (level == "none") out = "none";
  else out = level.empty() ? "unknown" : level;
  auto has = [&](const char* item) { return std::find(missing.begin(), missing.end(), item) != missing.end(); };
  if (level == "shared-uid" && has("uid-per-app") && has("landlock-abi-4") && has("seccomp")) out += ", open mode";
  if (!missing.empty()) {
    std::string gaps;
    for (const auto& tok : missing) {
      std::string word = tok;
      if (word == "uid-per-app") word = "uid per app";
      else if (word == "landlock-abi-4" || word == "landlock-abi-6" || word == "landlock") word = "landlock";
      else if (word == "disk-quota") word = "disk quota";
      else { for (char& c : word) if (c == '-') c = ' '; }
      if (!gaps.empty()) gaps += ", ";
      gaps += word;
    }
    out += " (not running: " + gaps + ")";
  }
  return out;
}

static std::string client_error_text(const std::string& body) {
  sproutd::Json j;
  std::string why;
  if (sproutd::parse_jsonc(body, j, why)) {
    const sproutd::Json* err = j.get("error");
    if (err && err->type == sproutd::Json::Str) return err->s;
  }
  return body;
}
static void client_api_error(int status, const std::string& body, const std::string& id = "") {
  std::string err = client_error_text(body);
  if (err.compare(0, 6, "error ") == 0) err = err.substr(6);
  if (err == "unknown app" || err.compare(0, 12, "unknown app ") == 0) {
    std::string who = err.size() > 12 ? err.substr(12) : id;
    client_error("no app named " + who, "", "sproutd list");
    return;
  }
  if (err.compare(0, 19, "no app with this id") == 0) {
    client_error("no app named " + id + err.substr(19), "", "sproutd list");
    return;
  }
  if (err.empty()) err = "the serve answered " + std::to_string(status);
  client_error(err);
}
static std::string client_json_string(const sproutd::Json& j, const char* key, const std::string& fallback = "") {
  const sproutd::Json* v = j.get(key);
  return v && v->type == sproutd::Json::Str ? v->s : fallback;
}
static long client_json_num(const sproutd::Json& j, const char* key, long fallback = 0) {
  const sproutd::Json* v = j.get(key);
  return v && v->type == sproutd::Json::Num ? (long)v->n : fallback;
}
static std::string client_num_text(double n) {
  char buf[64];
  if (n == (double)(long long)n) snprintf(buf, sizeof(buf), "%lld", (long long)n);
  else {
    snprintf(buf, sizeof(buf), "%.3f", n);
    std::string s = buf;
    while (!s.empty() && s.back() == '0') s.pop_back();
    if (!s.empty() && s.back() == '.') s.pop_back();
    return s;
  }
  return buf;
}

// One NDJSON line of `sproutd tail` as text: a log line, a request summary, or an exception on stderr.
static void client_tail_line(const std::string& line) {
  sproutd::Json j;
  std::string why;
  if (!sproutd::parse_jsonc(line, j, why) || j.type != sproutd::Json::Obj) {
    printf("%s\n", line.c_str());
    fflush(stdout);
    return;
  }
  const std::string type = client_json_string(j, "type");
  const std::string app = client_json_string(j, "app");
  const std::string prefix = app.empty() ? "" : app + ": ";
  if (type == "log") {
    printf("%s%s\n", prefix.c_str(), client_json_string(j, "message").c_str());
  } else if (type == "exception") {
    fprintf(stderr, "%s %s%s\n", client_mark(client_fail_mark, "31", 2).c_str(), prefix.c_str(), client_json_string(j, "message").c_str());
  } else if (type == "request") {
    const std::string method = client_json_string(j, "method");
    const std::string event = client_json_string(j, "event");
    const std::string url = client_json_string(j, "url");
    const std::string outcome = client_json_string(j, "outcome");
    const sproutd::Json* st = j.get("status");
    const sproutd::Json* ms = j.get("ms");
    const sproutd::Json* cpu = j.get("cpu");
    std::string out = prefix;
    if (!method.empty()) out += method + " ";
    else if (!event.empty()) out += event + " ";
    if (!url.empty()) out += url + " ";
    if (st && st->type == sproutd::Json::Num) out += std::to_string((long)st->n) + " ";
    if (!outcome.empty()) out += outcome;
    if (ms && ms->type == sproutd::Json::Num) out += client_dot + client_num_text(ms->n) + " ms";
    if (cpu && cpu->type == sproutd::Json::Num) out += std::string(client_dot) + "cpu " + client_num_text(cpu->n) + " ms";
    const std::string detail = client_json_string(j, "detail");
    if (!detail.empty()) out += client_dot + detail;
    printf("%s\n", out.c_str());
  } else {
    printf("%s\n", line.c_str());
  }
  fflush(stdout);
}

// One request to the operator API, the token in a bearer header. Fills `status` and `body` (the whole answer, or for `stream` what has arrived when the
// server closes, written to stdout as it comes; `stream_text` formats each NDJSON line of `tail` as text instead of copying the JSON). False when nothing answers.
static bool api_request(const std::string& socket_path, const std::string& token, const std::string& method, const std::string& path, int& status, std::string& body, bool stream = false, bool stream_text = false) {
  status = 0;
  body.clear();
  sockaddr_un a{};
  a.sun_family = AF_UNIX;
  if (socket_path.size() >= sizeof(a.sun_path)) return false;
  memcpy(a.sun_path, socket_path.c_str(), socket_path.size() + 1);
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return false;
  if (connect(fd, (sockaddr*)&a, sizeof(a))) { close(fd); return false; }
  const std::string req = method + " " + path + " HTTP/1.1\r\nHost: sproutd\r\nAuthorization: Bearer " + token + "\r\nConnection: close\r\n\r\n";
  if (send(fd, req.data(), req.size(), MSG_NOSIGNAL) != (ssize_t)req.size()) { close(fd); return false; }
  std::string in, stream_pending;
  auto stream_out = [&](const char* data, size_t len) {
    if (!stream_text) { fwrite(data, 1, len, stdout); fflush(stdout); return; }
    stream_pending.append(data, len);
    for (;;) {
      const size_t nl = stream_pending.find('\n');
      if (nl == std::string::npos) break;
      std::string line = stream_pending.substr(0, nl);
      stream_pending.erase(0, nl + 1);
      if (!line.empty() && line.back() == '\r') line.pop_back();
      if (!line.empty()) client_tail_line(line);
    }
  };
  size_t head_end = std::string::npos;
  const double until = mono() + 120;
  for (;;) {
    if (!stream && mono() > until) break;
    char buf[8192];
    const ssize_t n = read(fd, buf, sizeof(buf));
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) break;
    in.append(buf, (size_t)n);
    if (head_end == std::string::npos && (head_end = in.find("\r\n\r\n")) != std::string::npos) {
      status = (int)strtol(in.c_str() + std::min<size_t>(9, in.size()), nullptr, 10);
      if (stream && status == 200) { stream_out(in.data() + head_end + 4, in.size() - head_end - 4); in.clear(); head_end = 0; continue; }
    } else if (stream && status == 200) { stream_out(in.data(), in.size()); in.clear(); }
  }
  if (stream && status == 200 && stream_text && !stream_pending.empty()) {
    if (stream_pending.back() == '\r') stream_pending.pop_back();
    if (!stream_pending.empty()) client_tail_line(stream_pending);
    stream_pending.clear();
  }
  close(fd);
  if (head_end == std::string::npos) return false;
  if (!(stream && status == 200)) body = in.substr(std::min(in.size(), head_end + 4));
  while (!body.empty() && (body.back() == '\n' || body.back() == '\r')) body.pop_back();
  return true;
}

// ---- memory, for `sproutd list` ----
// Read from /proc where the processes are visible: this client runs as the same user as the serve (the token file says so).

// The proportional set size of a process in KiB, from smaps_rollup (the figure the "idle PSS" rows of the benchmarks sum), or -1 when the process is
// gone or this user may not read it.
static long pss_kib(long pid) {
  std::string t;
  if (pid <= 0 || !read_file("/proc/" + std::to_string(pid) + "/smaps_rollup", t, 1u << 20)) return -1;
  size_t at = 0;
  while (at < t.size()) {
    size_t end = t.find('\n', at);
    if (end == std::string::npos) end = t.size();
    if (!t.compare(at, 4, "Pss:")) return strtol(t.c_str() + at + 4, nullptr, 10);
    at = end + 1;
  }
  return -1;
}

// ROOT and every process under it (the launcher, the daemon, the fork server, the workers), by the parent links in /proc/*/stat.
static std::vector<long> process_tree(long root) {
  std::map<long, std::vector<long>> kids;
  if (DIR* d = opendir("/proc")) {
    while (dirent* e = readdir(d)) {
      if (e->d_name[0] < '1' || e->d_name[0] > '9') continue;
      char* end = nullptr;
      const long pid = strtol(e->d_name, &end, 10);
      std::string st;
      if (*end || !read_file(std::string("/proc/") + e->d_name + "/stat", st, 16384)) continue;
      const size_t close_paren = st.rfind(')');  // the name in parentheses may hold anything; the fields follow the last one: " S PPID ..."
      if (close_paren == std::string::npos || close_paren + 4 >= st.size()) continue;
      kids[strtol(st.c_str() + close_paren + 4, nullptr, 10)].push_back(pid);
    }
    closedir(d);
  }
  std::vector<long> out = {root};
  std::set<long> seen = {root};
  for (size_t i = 0; i < out.size(); i++) {
    auto it = kids.find(out[i]);
    if (it == kids.end()) continue;
    for (long k : it->second) if (seen.insert(k).second) out.push_back(k);
  }
  return out;
}

static std::string mib_text(long kib) {
  char b[32];
  snprintf(b, sizeof(b), "%.1f MiB", (double)kib / 1024.0);
  return b;
}

// One row of a reload as a status line: deployed and unchanged on stdout, refused and rolled back on stderr with the reason.
static bool client_reload_row(const sproutd::Json& row, const std::string& fallback_id = "") {
  const std::string id = client_json_string(row, "id", fallback_id);
  const std::string result = client_json_string(row, "result", "unchanged");
  const std::string version = client_json_string(row, "version");
  const std::string reason = client_json_string(row, "reason");
  const bool ok = result == "deployed" || result == "unchanged";
  const std::string step = result == "rolled_back" ? "rolled back" : result;
  std::string value = id;
  if (ok && !version.empty()) value += client_dot + version;
  if (ok) client_step_ok(step, value);
  else {
    client_step_fail(step, value);
    if (!reason.empty()) fprintf(stderr, "  %s\n", reason.c_str());
  }
  const sproutd::Json* warnings = row.get("warnings");
  if (warnings && warnings->type == sproutd::Json::Arr) {
    for (const auto& w : warnings->a) {
      if (w.type != sproutd::Json::Obj) continue;
      const std::string kind = client_json_string(w, "kind");
      const std::string why = client_json_string(w, "reason");
      if (kind == "port") client_warning("port " + std::to_string(client_json_num(w, "port")) + " refused: " + why);
      else client_warning(why.empty() ? kind : why);
    }
  }
  return ok;
}

static int client_main(const std::string& command, int argc, char** argv) {
  // The state of the serve in the working directory: the new default, or the one an earlier sproutd made (whichever has a token).
  std::string state = getenv("SPROUTD_STATE") ? getenv("SPROUTD_STATE") : is_file("./.wrangler/state/sproutd/admin.token") || !is_file("./.sproutd/admin.token") ? "./.wrangler/state/sproutd" : "./.sproutd";
  std::vector<std::string> rest;
  bool as_json = false;
  for (int i = 2; i < argc; i++) {
    if (!strcmp(argv[i], "--state") && i + 1 < argc) state = argv[++i];
    else if (!strcmp(argv[i], "--json")) as_json = true;
    else rest.push_back(argv[i]);
  }
  state = absolute(state);
  const std::string socket_path = find_admin(state), token_path = state + "/admin.token";
  auto fail = [&](const std::string& why) { client_error(why); return 1; };
  if (command == "token" && rest.empty() && !as_json) {
    if (!is_file(token_path)) return fail("no admin token yet: start `sproutd serve` in this folder first");
    printf("%s\n", token_path.c_str());  // the path only: the token is not printed
    return 0;
  }
  std::string token;
  if (!read_file(token_path, token, 256)) return fail("cannot read the admin token " + token_path + " (start `sproutd serve` in this folder first, and run this as the same user)");
  while (!token.empty() && (token.back() == '\n' || token.back() == '\r')) token.pop_back();
  int status = 0;
  std::string body;
  auto call = [&](const char* method, const std::string& path, bool stream = false, bool stream_text = false) {
    if (!api_request(socket_path, token, method, path, status, body, stream, stream_text)) { fail("no serve answers on " + socket_path); return false; }
    if (status == 401) { fail("the admin token was refused (" + token_path + " is not the token of the serve on " + socket_path + ")"); return false; }
    return true;
  };
  auto field = [&](const sproutd::Json& j, const char* name) -> const sproutd::Json* { return j.get(name); };
  auto parse = [&](sproutd::Json& j) { std::string why; if (!sproutd::parse_jsonc(body, j, why)) { client_error("the answer was not JSON: " + why); return false; } return true; };
  if (command == "health" || command == "status") {
    if (!call("GET", "/status")) { if (as_json) printf("{\"ok\":false}\n"); return 1; }
    if (status != 200) {
      if (as_json) { printf("{\"ok\":false}\n"); return 1; }
      client_api_error(status, body);
      return 1;
    }
    if (command == "status") {
      if (as_json) { printf("%s\n", body.c_str()); return 0; }
      sproutd::Json j;
      if (!parse(j)) return 1;
      const std::string listen = client_json_string(j, "listen");
      const long apps = client_json_num(j, "apps"), uptime = client_json_num(j, "uptime_s");
      client_header(client_version(argv[0]), "serving " + client_plural((size_t)apps, "app", "apps") + " on " + listen + client_dot + "up " + std::to_string(uptime) + " s");
      const std::string state_text = client_json_string(j, "state");
      if (!state_text.empty()) client_block("state", state_text);
      client_block("isolation", client_isolation(client_json_string(j, "isolation", "unknown")));
      return 0;
    }
    sproutd::Json j;
    if (!parse(j)) return 1;
    const sproutd::Json *apps = field(j, "apps"), *awake = field(j, "awake"), *iso = field(j, "isolation");
    if (as_json) {
      printf("{\"ok\":true,\"apps\":%d,\"awake\":%d,\"isolation\":%s}\n", apps ? (int)apps->n : 0, awake ? (int)awake->n : 0, Serve::jstr(iso ? iso->s : "unknown").c_str());
      return 0;
    }
    client_step_ok("healthy", client_plural((size_t)(apps ? apps->n : 0), "app", "apps") + ", " + std::to_string((long)(awake ? awake->n : 0)) + " awake");
    client_block("isolation", client_isolation(iso ? iso->s : "unknown"));
    return 0;
  }
  if (command == "list") {
    // Default: APP, STATE, PID and MEMORY (PSS in MiB), and one total line. --verbose adds the version and the hostnames and the closing `ok N`
    // line (SPROUTD_VERBOSE=1 does the same, as for serve). --json is one document with every field.
    const char* env = getenv("SPROUTD_VERBOSE");
    bool verbose = env && !strcmp(env, "1");
    for (const auto& r : rest) {
      if (r == "--verbose") verbose = true;
      else { usage(); return 2; }
    }
    if (!call("GET", "/status")) return 1;
    if (status != 200) return fail("the serve answered " + std::to_string(status) + ": " + body);
    long launcher = -1, daemon_pid = -1;
    {
      sproutd::Json s;
      if (!parse(s)) return 1;
      const sproutd::Json *sp = field(s, "pid"), *dp = field(s, "daemon");
      if (sp && sp->type == sproutd::Json::Num) launcher = (long)sp->n;
      if (dp && dp->type == sproutd::Json::Num) daemon_pid = (long)dp->n;
    }
    if (!call("GET", "/apps")) return 1;
    if (status != 200) return fail("the serve answered " + std::to_string(status) + ": " + body);
    sproutd::Json j;
    if (!parse(j)) return 1;
    struct Row { std::string id, state, version, port_refused; long pid = -1, kib = -1, port = 0; std::vector<std::string> hosts; };
    std::vector<Row> rows;
    for (const auto& app : j.a) {
      const sproutd::Json *id = field(app, "id"), *st = field(app, "state"), *pid = field(app, "pid"), *version = field(app, "version"), *hosts = field(app, "hosts"), *port = field(app, "port"), *port_refused = field(app, "portRefused");
      Row r;
      if (port && port->type == sproutd::Json::Num) r.port = (long)port->n;
      if (port_refused && port_refused->type == sproutd::Json::Str) r.port_refused = port_refused->s;
      r.id = id ? id->s : "?";
      r.state = st ? st->s : "?";
      if (pid && pid->type == sproutd::Json::Num) r.pid = (long)pid->n;
      r.version = version ? version->s : "";
      if (hosts) for (const auto& h : hosts->a) r.hosts.push_back(h.s);
      rows.push_back(std::move(r));
    }
    // What sproutd holds: the launcher and everything under it (the daemon, the fork server, the awake apps' workers), each process counted once.
    std::set<long> pids;
    if (launcher > 0) for (long p : process_tree(launcher)) pids.insert(p);
    if (daemon_pid > 0) pids.insert(daemon_pid);
    for (const auto& r : rows) if (r.pid > 0) pids.insert(r.pid);
    std::map<long, long> pss;
    long total_kib = 0;
    for (long p : pids) { pss[p] = pss_kib(p); if (pss[p] >= 0) total_kib += pss[p]; }
    int awake = 0, unreadable = 0;
    for (auto& r : rows) {
      if (r.pid > 0) { r.kib = pss[r.pid]; if (r.kib < 0) unreadable++; }
      if (r.state == "awake") awake++;
    }
    if (launcher > 0 && pss[launcher] < 0) unreadable++;
    if (daemon_pid > 0 && pss[daemon_pid] < 0) unreadable++;
    const bool known = !pss.empty() && std::any_of(pss.begin(), pss.end(), [](const std::pair<const long, long>& kv) { return kv.second >= 0; });
    if (unreadable) fprintf(stderr, "sproutd: the memory of %d process%s is not readable by this user (run this as the user that runs the serve); the total leaves %s out\n", unreadable, unreadable == 1 ? "" : "es", unreadable == 1 ? "it" : "them");
    if (as_json) {
      std::string out = "{\"apps\":[";
      for (size_t i = 0; i < rows.size(); i++) {
        const Row& r = rows[i];
        out += std::string(i ? "," : "") + "{\"id\":" + Serve::jstr(r.id) + ",\"state\":" + Serve::jstr(r.state) + ",\"pid\":" + (r.pid >= 0 ? std::to_string(r.pid) : "null") + ",\"version\":" + Serve::jstr(r.version) + ",\"hosts\":[";
        for (size_t k = 0; k < r.hosts.size(); k++) out += (k ? "," : "") + Serve::jstr(r.hosts[k]);
        out += std::string("],\"port\":") + (r.port > 0 ? std::to_string(r.port) : "null") + ",\"portRefused\":" + (r.port_refused.empty() ? "null" : Serve::jstr(r.port_refused)) + ",\"pss_kib\":" + (r.kib >= 0 ? std::to_string(r.kib) : "null") + "}";
      }
      out += "],\"awake\":" + std::to_string(awake) + ",\"memory\":{\"pss_kib\":" + (known ? std::to_string(total_kib) : "null") + ",\"processes\":" + std::to_string(pss.size()) + ",\"launcher_pid\":" + (launcher > 0 ? std::to_string(launcher) : "null") + ",\"launcher_pss_kib\":" + (launcher > 0 && pss[launcher] >= 0 ? std::to_string(pss[launcher]) : "null") + ",\"daemon_pid\":" + (daemon_pid > 0 ? std::to_string(daemon_pid) : "null") + ",\"daemon_pss_kib\":" + (daemon_pid > 0 && pss[daemon_pid] >= 0 ? std::to_string(pss[daemon_pid]) : "null") + "}}";
      printf("%s\n", out.c_str());
      return 0;
    }
    // The table: text columns left, PID and MEMORY right, two spaces between, no trailing spaces.
    std::vector<std::vector<std::string>> table;
    if (!rows.empty()) {
      table.push_back({"APP", "STATE", "PID", "MEMORY"});
      if (verbose) { table[0].push_back("VERSION"); table[0].push_back("PORT"); table[0].push_back("HOSTS"); }
    }
    for (const auto& r : rows) {
      std::vector<std::string> cells = {r.id, r.state, r.pid > 0 ? std::to_string(r.pid) : "", r.pid > 0 ? (r.kib >= 0 ? mib_text(r.kib) : "n/a") : ""};
      if (verbose) {
        cells.push_back(r.version.empty() ? "-" : r.version);
        cells.push_back(r.port > 0 ? std::to_string(r.port) : !r.port_refused.empty() ? "refused" : "-");  // the reason is in --json (portRefused) and in the serve's output
        std::string hosts;
        for (const auto& h : r.hosts) hosts += (hosts.empty() ? "" : " ") + h;
        cells.push_back(hosts);
      }
      table.push_back(std::move(cells));
    }
    std::vector<size_t> width(verbose ? 7 : 4, 0);
    for (const auto& cells : table) for (size_t c = 0; c < cells.size(); c++) width[c] = std::max(width[c], cells[c].size());
    for (const auto& cells : table) {
      std::string line;
      for (size_t c = 0; c < cells.size(); c++) {
        const std::string pad(width[c] - cells[c].size(), ' ');
        line += (c ? "  " : "") + (c == 2 || c == 3 ? pad + cells[c] : cells[c] + pad);
      }
      while (!line.empty() && line.back() == ' ') line.pop_back();
      printf("%s\n", line.c_str());
    }
    printf("total (sproutd + %d app%s awake): %s\n", awake, awake == 1 ? "" : "s", known ? mib_text(total_kib).c_str() : "unknown");
    if (verbose) printf("ok %zu\n", rows.size());
    return 0;
  }
  if (command == "isolation" && rest.empty()) {
    if (!call("GET", "/status")) return 1;
    if (status != 200) {
      if (as_json) { fprintf(stderr, "%s\n", body.c_str()); return 1; }
      client_api_error(status, body);
      return 1;
    }
    sproutd::Json j;
    if (!parse(j)) return 1;
    const sproutd::Json* iso = field(j, "isolation");
    const std::string iso_text = iso && iso->type == sproutd::Json::Str ? iso->s : "unknown";
    if (as_json) { printf("{\"ok\":true,\"isolation\":%s}\n", Serve::jstr(iso_text).c_str()); return 0; }
    client_step_ok("isolation", client_isolation(iso_text));
    return 0;
  }
  if (command == "logs" && (rest.size() == 1 || rest.size() == 2)) {
    if (!call("GET", "/logs/" + rest[0] + (rest.size() == 2 ? "?lines=" + rest[1] : ""))) return 1;
    if (status != 200) {
      if (as_json) { fprintf(stderr, "%s\n", body.c_str()); return 1; }
      client_api_error(status, body, rest[0]);
      return 1;
    }
    if (as_json) { printf("%s\n", body.c_str()); return 0; }
    sproutd::Json j;
    if (!parse(j)) return 1;
    if (j.type == sproutd::Json::Arr) {
      for (const auto& line : j.a) if (line.type == sproutd::Json::Str) fprintf(stdout, "%s\n", line.s.c_str());
    }
    return 0;
  }
  if (command == "reload" && rest.size() <= 1) {
    // `reload` rescans every app. `reload ID` reloads that app and exits 0 for "deployed" or "unchanged", 1 for "refused" or "rolled_back" (the row is printed either way).
    if (!call("POST", rest.empty() ? "/reload" : "/reload/" + rest[0])) return 1;
    if (as_json) {
      printf("%s\n", body.c_str());
      if (status != 200 || rest.empty()) return status == 200 ? 0 : 1;
      sproutd::Json j;
      if (!parse(j)) return 1;
      const sproutd::Json* result = field(j, "result");
      return result && result->type == sproutd::Json::Str && (result->s == "deployed" || result->s == "unchanged") ? 0 : 1;
    }
    if (status != 200) {
      client_api_error(status, body, rest.empty() ? "" : rest[0]);
      return 1;
    }
    sproutd::Json j;
    if (!parse(j)) return 1;
    if (rest.empty()) {
      const sproutd::Json* results = field(j, "results");
      bool any = false;
      if (results && results->type == sproutd::Json::Arr) {
        for (const auto& row : results->a) {
          if (row.type != sproutd::Json::Obj) continue;
          client_reload_row(row);
          any = true;
        }
      }
      if (!any) client_step_ok("reloaded", "no apps");
      return 0;
    }
    return client_reload_row(j, rest[0]) ? 0 : 1;
  }
  if (command == "tail" && !rest.empty()) {
    // Follows until the serve closes or this process is stopped.
    std::string ids;
    for (const auto& r : rest) ids += (ids.empty() ? "" : ",") + r;
    if (!call("GET", "/tail/" + ids, true, !as_json)) return 1;
    if (status != 200) {
      if (as_json) { fprintf(stderr, "%s\n", body.c_str()); return 1; }
      client_api_error(status, body, rest.size() == 1 ? rest[0] : "");
      return 1;
    }
    return 0;
  }
  usage();
  return 2;
}

static int sproutd_main(int argc, char** argv) {
  signal(SIGPIPE, SIG_IGN);
  if (argc < 2) { usage(); return 2; }
  const std::string command = argv[1];
  if (command == "serve") return serve_main(argc, argv);
  if (command == "-h" || command == "--help" || command == "help") { fputs(help_text().c_str(), stdout); return 0; }
  if (command == "list" || command == "health" || command == "status" || command == "isolation" || command == "logs" || command == "tail" || command == "reload" || command == "token") return client_main(command, argc, argv);
  usage();
  return 2;
}

}  // namespace sproutd_cli
