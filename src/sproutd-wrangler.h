// What `sproutd serve` reads from an app's wrangler.jsonc: its name, where it is routed (`routes`, `route`, `workers_dev`), its CPU limit and the
// bindings it names that this daemon does not run. Header-only and free of everything else in native-host.cpp so test/sproutd-wrangler-test.cpp can
// compile it alone:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/sproutd-wrangler-test test/sproutd-wrangler-test.cpp && /tmp/sproutd-wrangler-test
//
// JSONC is JSON with // and /* */ comments and trailing commas, which is what Wrangler accepts. The compiled module already carries what the build resolved from
// the file (vars, bindings): serve routes and limits, it does not rebuild. Every top-level field is classified in field_table() below: a field that is not
// one of Wrangler's is an error naming it, a partly served one needs `sproutd serve --experimental`, a product with no engine here is said at start.
#pragma once
#include "limit-ranges.h"
#include <algorithm>
#include <cctype>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <utility>
#include <vector>

namespace sproutd {

struct Json {
  enum Type { Null, Bool, Num, Str, Arr, Obj } type = Null;
  bool b = false;
  double n = 0;
  std::string s;
  std::vector<Json> a;
  std::vector<std::pair<std::string, Json>> o;
  const Json* get(const char* key) const {
    if (type != Obj) return nullptr;
    for (const auto& kv : o) if (kv.first == key) return &kv.second;
    return nullptr;
  }
};

namespace jsonc {

struct Parser {
  const std::string& t;
  size_t i = 0;
  std::string err;
  explicit Parser(const std::string& text) : t(text) {}
  bool fail(const std::string& why) { if (err.empty()) { err = why + " at byte " + std::to_string(i); } return false; }
  // Whitespace and comments.
  bool skip() {
    for (;;) {
      while (i < t.size() && (t[i] == ' ' || t[i] == '\t' || t[i] == '\n' || t[i] == '\r')) i++;
      if (i + 1 < t.size() && t[i] == '/' && t[i + 1] == '/') { while (i < t.size() && t[i] != '\n') i++; continue; }
      if (i + 1 < t.size() && t[i] == '/' && t[i + 1] == '*') {
        const size_t end = t.find("*/", i + 2);
        if (end == std::string::npos) return fail("unterminated comment");
        i = end + 2;
        continue;
      }
      return true;
    }
  }
  static void utf8(std::string& out, unsigned long c) {
    if (c < 0x80) out += (char)c;
    else if (c < 0x800) { out += (char)(0xC0 | (c >> 6)); out += (char)(0x80 | (c & 0x3F)); }
    else if (c < 0x10000) { out += (char)(0xE0 | (c >> 12)); out += (char)(0x80 | ((c >> 6) & 0x3F)); out += (char)(0x80 | (c & 0x3F)); }
    else { out += (char)(0xF0 | (c >> 18)); out += (char)(0x80 | ((c >> 12) & 0x3F)); out += (char)(0x80 | ((c >> 6) & 0x3F)); out += (char)(0x80 | (c & 0x3F)); }
  }
  bool hex4(unsigned long& v) {
    if (i + 4 > t.size()) return fail("bad \\u escape");
    v = 0;
    for (int k = 0; k < 4; k++) {
      const char c = t[i + (size_t)k];
      if (!isxdigit((unsigned char)c)) return fail("bad \\u escape");
      v = v * 16 + (unsigned long)(isdigit((unsigned char)c) ? c - '0' : (tolower((unsigned char)c) - 'a' + 10));
    }
    i += 4;
    return true;
  }
  bool string(std::string& out) {
    if (i >= t.size() || t[i] != '"') return fail("expected a string");
    i++;
    out.clear();
    while (i < t.size() && t[i] != '"') {
      const unsigned char c = (unsigned char)t[i];
      if (c < 0x20) return fail("control character in a string");
      if (c != '\\') { out += (char)c; i++; continue; }
      if (++i >= t.size()) break;
      const char e = t[i++];
      switch (e) {
        case '"': out += '"'; break;
        case '\\': out += '\\'; break;
        case '/': out += '/'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case 'u': {
          unsigned long v;
          if (!hex4(v)) return false;
          if (v >= 0xD800 && v < 0xDC00 && i + 1 < t.size() && t[i] == '\\' && t[i + 1] == 'u') {
            i += 2;
            unsigned long low;
            if (!hex4(low)) return false;
            if (low >= 0xDC00 && low < 0xE000) v = 0x10000 + ((v - 0xD800) << 10) + (low - 0xDC00);
            else return fail("bad surrogate pair");
          }
          utf8(out, v);
          break;
        }
        default: return fail("bad escape");
      }
    }
    if (i >= t.size()) return fail("unterminated string");
    i++;
    return true;
  }
  bool value(Json& out, int depth) {
    if (depth > 64) return fail("nested too deep");
    if (!skip()) return false;
    if (i >= t.size()) return fail("unexpected end");
    const char c = t[i];
    if (c == '{') {
      out.type = Json::Obj;
      i++;
      for (;;) {
        if (!skip()) return false;
        if (i < t.size() && t[i] == '}') { i++; return true; }
        std::string key;
        if (!string(key)) return false;
        if (!skip()) return false;
        if (i >= t.size() || t[i] != ':') return fail("expected ':'");
        i++;
        Json v;
        if (!value(v, depth + 1)) return false;
        out.o.emplace_back(std::move(key), std::move(v));
        if (!skip()) return false;
        if (i < t.size() && t[i] == ',') { i++; continue; }
        if (i < t.size() && t[i] == '}') { i++; return true; }
        return fail("expected ',' or '}'");
      }
    }
    if (c == '[') {
      out.type = Json::Arr;
      i++;
      for (;;) {
        if (!skip()) return false;
        if (i < t.size() && t[i] == ']') { i++; return true; }
        Json v;
        if (!value(v, depth + 1)) return false;
        out.a.push_back(std::move(v));
        if (!skip()) return false;
        if (i < t.size() && t[i] == ',') { i++; continue; }
        if (i < t.size() && t[i] == ']') { i++; return true; }
        return fail("expected ',' or ']'");
      }
    }
    if (c == '"') { out.type = Json::Str; return string(out.s); }
    if (!t.compare(i, 4, "true")) { out.type = Json::Bool; out.b = true; i += 4; return true; }
    if (!t.compare(i, 5, "false")) { out.type = Json::Bool; out.b = false; i += 5; return true; }
    if (!t.compare(i, 4, "null")) { out.type = Json::Null; i += 4; return true; }
    if (c == '-' || isdigit((unsigned char)c)) {
      char* end = nullptr;
      out.n = strtod(t.c_str() + i, &end);
      if (end == t.c_str() + i) return fail("bad number");
      out.type = Json::Num;
      i = (size_t)(end - t.c_str());
      return true;
    }
    return fail("unexpected character");
  }
};

}  // namespace jsonc

// Parse JSONC text. A 1 MiB bound: a wrangler file is never larger.
inline bool parse_jsonc(const std::string& text, Json& out, std::string& err) {
  if (text.size() > (1u << 20)) { err = "larger than 1 MiB"; return false; }
  jsonc::Parser p(text);
  size_t start = 0;
  if (text.compare(0, 3, "\xEF\xBB\xBF") == 0) { start = 3; }  // a byte order mark
  p.i = start;
  out = Json();
  if (!p.value(out, 0) || !p.skip()) { err = p.err; return false; }
  if (p.i != text.size()) { err = "trailing data at byte " + std::to_string(p.i); return false; }
  return true;
}

// One route pattern of Wrangler (`example.com/*`, `example.com/docs/*`, `example.com`) as the daemon's route key: `hostname` or `hostname/prefix`
// (src/host-routes.h). Refuses what the engine cannot route: a scheme, a port, a wildcard in the hostname or inside the path. A path with no `*` is
// served as a prefix (the engine matches by prefix); `note` says so.
inline bool route_key(const std::string& pattern, std::string& key, std::string& error, std::string& note) {
  key.clear();
  note.clear();
  if (pattern.empty()) { error = "an empty route"; return false; }
  if (pattern.find("://") != std::string::npos) { error = "route \"" + pattern + "\" has a scheme; write host/path"; return false; }
  const size_t slash = pattern.find('/');
  std::string host = pattern.substr(0, slash), path = slash == std::string::npos ? "" : pattern.substr(slash);
  if (host.empty()) { error = "route \"" + pattern + "\" has no hostname"; return false; }
  if (host.find('*') != std::string::npos) { error = "route \"" + pattern + "\": wildcard hostnames are not supported (name each hostname)"; return false; }
  for (char c : host) {
    if (!(isalnum((unsigned char)c) || c == '.' || c == '-')) { error = "route \"" + pattern + "\": a hostname has letters, digits, '.' and '-' (no port)"; return false; }
  }
  for (char& c : host) c = (char)tolower((unsigned char)c);
  if (host.front() == '.' || host.back() == '.' || host.find("..") != std::string::npos) { error = "route \"" + pattern + "\": a malformed hostname"; return false; }
  // The path: nothing, `/*`, `/a/b/*`, `/a*` or `/a/b`.
  if (!path.empty()) {
    const size_t star = path.find('*');
    if (star != std::string::npos) {
      if (star != path.size() - 1) { error = "route \"" + pattern + "\": a `*` in the middle of a path is not supported (only at its end)"; return false; }
      path.pop_back();  // "/a/*" -> "/a/", "/a*" -> "/a", "/*" -> "/"
    } else {
      note = "route \"" + pattern + "\" is served as the prefix " + path + " (every path under it)";
    }
    while (path.size() > 1 && path.back() == '/') path.pop_back();
    if (path == "/") path.clear();
    if (path.find("//") != std::string::npos || path.find('?') != std::string::npos || path.find('#') != std::string::npos || path.find(' ') != std::string::npos) {
      error = "route \"" + pattern + "\": a malformed path";
      return false;
    }
  }
  key = host + path;
  return true;
}

// Every top-level field of Wrangler's config (4.161.0: the 91 fields of its schema, the same classification as the Sproutboat CLI's FIELD_TABLE in
// sproutboat/cli src/wrangler-config.ts, plus the four a Vite build tool adds), and what `sproutd serve` does with it. `sproutd serve -h` prints this table,
// so the help cannot differ from what is checked.
//   S  served from the file: read at serve time (routes, limits, vars, binding names checked against build.json)
//   B  the build consumed it: the compiled module carries what it says, serve has nothing to do (and says nothing)
//   H  means nothing when self-hosted (an account, a placement hint, observability): accepted quietly
//   P  partly served: needs --experimental, and `caveat` says what is missing
//   U  a product this daemon has no engine for: accepted, said once at start (the binding is undefined in the app)
// Anything else is an error: a misspelt field must not be ignored.
struct FieldRow { const char* name; char kind; const char* caveat; };
inline const std::vector<FieldRow>& field_table() {
  static const std::vector<FieldRow> rows = {
    {"name", 'S', ""}, {"routes", 'S', ""}, {"route", 'S', ""}, {"workers_dev", 'S', ""}, {"dev", 'S', "only dev.port is applied: a listen port of its own for the app, beside its routes"}, {"limits", 'S', "only limits.cpu_ms is applied"}, {"vars", 'S', ""},
    {"kv_namespaces", 'S', ""}, {"d1_databases", 'S', ""}, {"r2_buckets", 'S', ""}, {"queues", 'S', ""}, {"durable_objects", 'S', ""}, {"triggers", 'S', ""},
    {"env", 'S', "named environments are not read: the top level is what is served"},
    {"services", 'P', "between apps of one serve only, default export only (no named entrypoints); RPC arguments cannot be functions or stubs"},
    {"assets", 'S', "served by sproutd from assets.directory (directory, binding, html_handling, not_found_handling, run_worker_first); _headers, _redirects, .assetsignore, base_path and other assets.* fields need --experimental and are not applied"},
    {"analytics_engine_datasets", 'P', "writeDataPoint() is stored in the app's own state; there is no SQL API to query it"},
    {"$schema", 'B', ""}, {"compatibility_date", 'B', ""}, {"compatibility_flags", 'B', ""}, {"main", 'B', ""}, {"migrations", 'B', ""}, {"exports", 'B', ""},
    {"no_bundle", 'B', ""}, {"find_additional_modules", 'B', ""}, {"preserve_file_names", 'B', ""}, {"base_dir", 'B', ""}, {"tsconfig", 'B', ""},
    {"jsx_factory", 'B', ""}, {"jsx_fragment", 'B', ""}, {"rules", 'B', ""}, {"build", 'B', ""}, {"minify", 'B', ""}, {"keep_names", 'B', ""},
    {"upload_source_maps", 'B', ""}, {"define", 'B', ""}, {"alias", 'B', ""}, {"secrets", 'B', ""}, {"ratelimits", 'B', ""}, {"version_metadata", 'B', ""},
    {"account_id", 'H', ""}, {"preview_urls", 'H', ""}, {"first_party_worker", 'H', ""}, {"logfwdr", 'H', ""}, {"logpush", 'H', ""}, {"placement", 'H', ""},
    {"observability", 'H', ""}, {"access", 'H', ""}, {"cache", 'H', ""}, {"compliance_region", 'H', ""}, {"previews", 'H', ""}, {"send_metrics", 'H', ""},
    {"dependencies_instrumentation", 'H', ""}, {"keep_vars", 'H', ""}, {"addresses", 'H', ""},
    {"configPath", 'H', ""}, {"userConfigPath", 'H', ""}, {"topLevelName", 'H', ""}, {"definedEnvironments", 'H', ""},
    {"workflows", 'U', ""}, {"cloudchamber", 'U', ""}, {"containers", 'U', ""}, {"send_email", 'U', ""}, {"connect", 'U', ""}, {"vectorize", 'U', ""},
    {"ai_search_namespaces", 'U', ""}, {"ai_search", 'U', ""}, {"agent_memory", 'U', ""}, {"hyperdrive", 'U', ""}, {"browser", 'U', ""}, {"analytics", 'U', ""},
    {"ai", 'U', ""}, {"images", 'U', ""}, {"media", 'U', ""}, {"stream", 'U', ""}, {"unsafe", 'U', ""}, {"mtls_certificates", 'U', ""}, {"tail_consumers", 'U', ""},
    {"streaming_tail_consumers", 'U', ""}, {"dispatch_namespaces", 'U', ""}, {"pipelines", 'U', ""}, {"k2", 'U', ""}, {"secrets_store_secrets", 'U', ""},
    {"artifacts", 'U', ""}, {"unsafe_hello_world", 'U', ""}, {"flagship", 'U', ""}, {"worker_loaders", 'U', ""}, {"vpc_services", 'U', ""}, {"vpc_networks", 'U', ""},
    {"pages_build_output_dir", 'U', ""}, {"site", 'U', ""}, {"wasm_modules", 'U', ""}, {"text_blobs", 'U', ""}, {"data_blobs", 'U', ""}, {"python_modules", 'U', ""},
  };
  return rows;
}
inline const FieldRow* find_field(const std::string& name) {
  for (const FieldRow& r : field_table()) if (name == r.name) return &r;
  return nullptr;
}

// Edit distance, for "did you mean".
inline size_t edit_distance(const std::string& a, const std::string& b) {
  std::vector<size_t> row(b.size() + 1);
  for (size_t j = 0; j <= b.size(); j++) row[j] = j;
  for (size_t i = 1; i <= a.size(); i++) {
    size_t diag = row[0];
    row[0] = i;
    for (size_t j = 1; j <= b.size(); j++) {
      const size_t up = row[j];
      row[j] = std::min({row[j] + 1, row[j - 1] + 1, diag + (a[i - 1] == b[j - 1] ? 0 : 1)});
      diag = up;
    }
  }
  return row[b.size()];
}
// The supported field that NAME is most likely a misspelling of, or "".
inline std::string nearest_field(const std::string& name) {
  std::string best;
  size_t best_d = 3;  // at most two edits
  for (const FieldRow& r : field_table()) {
    const size_t d = edit_distance(name, r.name);
    if (d < best_d) { best_d = d; best = r.name; }
  }
  return best_d <= 2 && name.size() > 3 ? best : "";
}

// What read_wrangler may be told.
struct ReadOptions {
  bool experimental = false;  // `sproutd serve --experimental`: accept the partly served fields (kind P) and the experimental assets forms
};

// The names of the bindings a file declares, by kind. The module has them compiled in (the prelude builds `env` from a list the build baked into it), so
// serve cannot add or drop one: it checks the file against what the build says the module has (BuildInfo) and tells the operator to rebuild.
struct BindingNames {
  std::vector<std::string> kv, d1, r2, queues, durable_objects;
};

inline std::string json_dump(const Json& j);

// The wrangler `assets` block, as far as the daemon serves it (src/assets-serve.h).
struct AssetsConfig {
  bool present = false;
  std::string directory;                // as written: relative to the wrangler file
  std::string binding;                  // env.NAME.fetch: the build compiled it in
  std::string html = "auto-trailing-slash", not_found = "none";
  bool first_all = false;               // run_worker_first: true
  std::vector<std::string> first;       // run_worker_first: patterns
  bool worker = true;                   // the file has `main`: a worker of its own
};

struct AppConfig {
  std::string name;
  AssetsConfig assets;
  std::vector<std::string> routes;  // route keys: `host` or `host/prefix`
  long dev_port = 0;                // dev.port: a listen port of the app's own (src/app-ports.h), 0 when unset
  long cpu_ms = -1;                 // limits.cpu_ms, -1 when unset
  std::vector<std::string> services;  // BINDING=APP for each service binding
  std::vector<std::string> notes;     // what the file says that serve does not do (one line each)
  std::vector<std::string> alerts;    // the same kind of line, said at every start, not only with --verbose (vpc_services, vpc_networks)
  std::vector<std::pair<std::string, std::string>> vars;       // `vars` whose value is a string: NAME, value (file order). Reach the app as its environment.
  std::vector<std::pair<std::string, std::string>> vars_json;  // the other `vars` (numbers, booleans, objects): NAME, compact JSON. Only a build can carry them.
  BindingNames bindings;
  std::vector<std::string> crons;  // triggers.crons, in file order
};

inline std::string json_dump(const Json& j) {
  switch (j.type) {
    case Json::Null: return "null";
    case Json::Bool: return j.b ? "true" : "false";
    case Json::Num: {
      char buf[40];
      if (j.n == (double)(long long)j.n && j.n > -1e15 && j.n < 1e15) { snprintf(buf, sizeof(buf), "%lld", (long long)j.n); return buf; }
      for (int digits = 15; digits <= 17; digits++) { snprintf(buf, sizeof(buf), "%.*g", digits, j.n); if (strtod(buf, nullptr) == j.n) break; }
      return buf;
    }
    case Json::Str: {
      std::string out = "\"";
      for (unsigned char c : j.s) {
        if (c == '"') out += "\\\"";
        else if (c == '\\') out += "\\\\";
        else if (c == '\n') out += "\\n";
        else if (c == '\r') out += "\\r";
        else if (c == '\t') out += "\\t";
        else if (c < 0x20) { char buf[8]; snprintf(buf, sizeof(buf), "\\u%04x", c); out += buf; }
        else out += (char)c;
      }
      return out + "\"";
    }
    case Json::Arr: {
      std::string out = "[";
      for (size_t i = 0; i < j.a.size(); i++) out += (i ? "," : "") + json_dump(j.a[i]);
      return out + "]";
    }
    case Json::Obj: {
      std::string out = "{";
      for (size_t i = 0; i < j.o.size(); i++) out += (i ? "," : "") + json_dump(Json{Json::Str, false, 0, j.o[i].first, {}, {}}) + ":" + json_dump(j.o[i].second);
      return out + "}";
    }
  }
  return "null";
}

// The app's name as the daemon's app id: letters, digits, '-' and '_' (src/fork-guard.h), lowercase, 64 at most.
inline bool app_id_from_name(const std::string& name, std::string& id) {
  id.clear();
  for (char c : name) id += (char)tolower((unsigned char)c);
  if (id.empty() || id.size() > 64) return false;
  for (char c : id) if (!(isalnum((unsigned char)c) || c == '-' || c == '_')) return false;
  return true;
}

// Read an app's wrangler text. `fallback_name` is used when the file has no `name` (the folder's name). Returns false with `error` for a file that cannot
// be served as written (bad JSONC, an unroutable pattern, a name that is not an app id); what is merely not done goes to `notes`.
inline bool read_wrangler(const std::string& text, const std::string& fallback_name, AppConfig& out, std::string& error, const ReadOptions& options = ReadOptions()) {
  Json root;
  std::string why;
  if (!parse_jsonc(text, root, why)) { error = "not valid JSONC: " + why; return false; }
  if (root.type != Json::Obj) { error = "the top level is not an object"; return false; }
  out = AppConfig();
  // Every top-level field is one of Wrangler's, or an error that names it.
  for (const auto& kv : root.o) {
    const FieldRow* row = find_field(kv.first);
    if (!row) {
      const std::string near = nearest_field(kv.first);
      error = "unknown field \"" + kv.first + "\"" + (near.empty() ? "" : " (did you mean \"" + near + "\"?)") + ": `sproutd serve -h` lists the fields it supports";
      return false;
    }
    if (row->kind == 'P' && !options.experimental) {
      error = "`" + kv.first + "` is only partly served (" + row->caveat + "): start `sproutd serve --experimental` to use it";
      return false;
    }
  }
  std::string name = fallback_name;
  if (const Json* n = root.get("name")) {
    if (n->type != Json::Str) { error = "`name` is not a string"; return false; }
    name = n->s;
  }
  std::string id;
  if (!app_id_from_name(name, id)) { error = "the name \"" + name + "\" is not an app id (letters, digits, '-' and '_', at most 64)"; return false; }
  out.name = id;
  // routes: [ "pattern" | { "pattern": "...", "custom_domain": true, ... } ], and the singular `route`.
  auto add_route = [&](const Json& r) {
    std::string pattern;
    if (r.type == Json::Str) pattern = r.s;
    else if (r.type == Json::Obj && r.get("pattern") && r.get("pattern")->type == Json::Str) pattern = r.get("pattern")->s;
    else { error = "a route is a string or an object with a `pattern`"; return false; }
    std::string key, note;
    if (!route_key(pattern, key, error, note)) return false;
    for (const auto& existing : out.routes) if (existing == key) return true;
    out.routes.push_back(key);
    if (!note.empty()) out.notes.push_back(note);
    return true;
  };
  size_t declared = 0;
  if (const Json* rs = root.get("routes")) {
    if (rs->type != Json::Arr) { error = "`routes` is not an array"; return false; }
    for (const Json& r : rs->a) { declared++; if (!add_route(r)) return false; }
  }
  if (const Json* r = root.get("route")) { declared++; if (!add_route(*r)) return false; }
  // workers_dev: as Wrangler, on unless the file says otherwise and has no routes; here the workers.dev name is NAME.localhost.
  bool dev = declared == 0;
  if (const Json* w = root.get("workers_dev")) {
    if (w->type != Json::Bool) { error = "`workers_dev` is not a boolean"; return false; }
    dev = w->b;
  }
  if (dev) {
    const std::string host = id + ".localhost";
    bool have = false;
    for (const auto& existing : out.routes) if (existing == host) have = true;
    if (!have) out.routes.push_back(host);
  }
  if (out.routes.empty()) out.notes.push_back("no route: `workers_dev` is false and the file has no routes, so nothing reaches this app");
  // dev.port: Wrangler's own field for the local port. Only the port is read (not dev.ip or the rest of `dev`), and only a `dev` object that has one: anything else
  // is as it always was, accepted and ignored. A port that is not an integer from 0 to 65535 is a bad file, because a wrong port must not be ignored; whether the
  // port may be had (below 1024, the main listener's, another app's) is decided where the daemon is known (src/app-ports.h).
  if (const Json* d = root.get("dev")) {
    if (d->type == Json::Obj) {
      if (const Json* p = d->get("port")) {
        if (p->type != Json::Num || p->n != (double)(long)p->n || p->n < 0 || p->n > 65535) { error = "`dev.port` is not an integer from 0 to 65535"; return false; }
        out.dev_port = (long)p->n;
      }
    }
  }
  if (const Json* l = root.get("limits")) {
    if (l->type == Json::Obj) {
      if (const Json* c = l->get("cpu_ms")) {
        if (c->type != Json::Num || c->n < LIMIT_CPU_MS.lo || c->n > LIMIT_CPU_MS.hi) { error = "`limits.cpu_ms` is not a number from " + std::to_string(LIMIT_CPU_MS.lo) + " to " + std::to_string(LIMIT_CPU_MS.hi); return false; }  // the daemon's range (src/limit-ranges.h)
        out.cpu_ms = (long)c->n;
      }
    }
  }
  if (const Json* s = root.get("services")) {
    if (s->type == Json::Arr) {
      for (const Json& item : s->a) {
        const Json* binding = item.get("binding");
        const Json* service = item.get("service");
        // A named entrypoint (or per-binding props) used to be dropped here, so the binding reached the default export with
        // no error. Refuse it: named entrypoints are not supported yet (PARITY.md).
        const std::string bname = binding && binding->type == Json::Str ? binding->s : std::string("?");
        if (item.get("entrypoint")) { error = "services." + bname + ".entrypoint: named entrypoints are not supported yet; only the default export is reachable"; return false; }
        if (item.get("props")) { error = "services." + bname + ".props: per-binding props are not supported yet"; return false; }
        std::string target;
        if (binding && service && binding->type == Json::Str && service->type == Json::Str && app_id_from_name(service->s, target) && !binding->s.empty() && binding->s.find_first_of(" ,=") == std::string::npos)
          out.services.push_back(binding->s + "=" + target);
        else out.notes.push_back("a service binding that is not {binding, service} with a plain name is not served");
      }
    }
  }
  // assets: the files the frontend serves before the worker, from a directory beside the file.
  if (const Json* a = root.get("assets")) {
    if (a->type != Json::Obj) { error = "`assets` is not an object"; return false; }
    AssetsConfig& as = out.assets;
    as.present = true;
    // The working parts are on by default. A subfield this daemon does not apply yet (`base_path`, anything unknown) is an error without
    // --experimental that names it, and with the flag a note (as before). `_headers`, `_redirects` and `.assetsignore` files are read_app's.
    for (const auto& kv : a->o) {
      if (kv.first == "directory" || kv.first == "binding" || kv.first == "html_handling" || kv.first == "not_found_handling" || kv.first == "run_worker_first") continue;
      if (!options.experimental) {
        error = "`assets." + kv.first + "` is not applied yet: remove it, or start `sproutd serve --experimental` to serve the assets without it";
        return false;
      }
      out.notes.push_back("`assets." + kv.first + "` is not served" + (kv.first == "base_path" ? " (the files are served at the root of the app's routes)" : ""));
    }
    const Json* main_field = root.get("main");
    as.worker = main_field && main_field->type == Json::Str && !main_field->s.empty();
    const Json* dir = a->get("directory");
    if (!dir || dir->type != Json::Str || dir->s.empty()) { error = "`assets.directory` is required: a folder of files, relative to the wrangler file"; return false; }
    if (dir->s.find('\0') != std::string::npos) { error = "`assets.directory` holds a NUL byte"; return false; }
    as.directory = dir->s;
    if (const Json* b = a->get("binding")) {
      if (b->type != Json::Str || b->s.empty() || b->s.find_first_of(" ,=") != std::string::npos) { error = "`assets.binding` is a plain name"; return false; }
      as.binding = b->s;
    }
    if (const Json* h = a->get("html_handling")) {
      if (h->type != Json::Str || (h->s != "auto-trailing-slash" && h->s != "force-trailing-slash" && h->s != "drop-trailing-slash" && h->s != "none")) { error = "`assets.html_handling` is \"auto-trailing-slash\", \"force-trailing-slash\", \"drop-trailing-slash\" or \"none\""; return false; }
      as.html = h->s;
    }
    if (const Json* n = a->get("not_found_handling")) {
      if (n->type != Json::Str || (n->s != "none" && n->s != "404-page" && n->s != "single-page-application")) { error = "`assets.not_found_handling` is \"none\", \"404-page\" or \"single-page-application\""; return false; }
      as.not_found = n->s;
    }
    if (const Json* r = a->get("run_worker_first")) {
      if (r->type == Json::Bool) as.first_all = r->b;
      else if (r->type == Json::Arr) {
        for (const Json& rule : r->a) {
          if (rule.type != Json::Str || !(rule.s.compare(0, 1, "/") == 0 || rule.s.compare(0, 2, "!/") == 0)) { error = "`assets.run_worker_first` rules must start with '/' (or '!/' to exclude a path)"; return false; }
          for (unsigned char ch : rule.s) if (ch < 0x20 || ch == 0x7f) { error = "`assets.run_worker_first` rule with a control character"; return false; }
          as.first.push_back(rule.s);
        }
        if (as.first.size() > 100) { error = "`assets.run_worker_first` has more than 100 rules"; return false; }
      } else { error = "`assets.run_worker_first` is a boolean or an array of path rules"; return false; }
      if ((as.first_all || !as.first.empty()) && !as.worker) { error = "`assets.run_worker_first` needs a Worker (`main`): there is none to run first"; return false; }
    }
  }
  // vars: a string is the app's environment (it reaches `env.NAME` when the build declared the name; BuildInfo says which); anything else is JSON a build compiles in.
  if (const Json* v = root.get("vars")) {
    if (v->type != Json::Obj) { error = "`vars` is not an object"; return false; }
    for (const auto& [k, value] : v->o) {
      if (value.type == Json::Str) out.vars.emplace_back(k, value.s);
      else out.vars_json.emplace_back(k, json_dump(value));
    }
  }
  // Binding names, by kind: the arrays of Wrangler's own file.
  auto names_of = [&](const char* key, const char* field, std::vector<std::string>& into) {
    const Json* list = root.get(key);
    if (!list || list->type != Json::Arr) return;
    for (const Json& item : list->a) if (const Json* b = item.get(field)) if (b->type == Json::Str && !b->s.empty()) into.push_back(b->s);
  };
  names_of("kv_namespaces", "binding", out.bindings.kv);
  names_of("d1_databases", "binding", out.bindings.d1);
  names_of("r2_buckets", "binding", out.bindings.r2);
  if (const Json* q = root.get("queues")) {
    if (q->type == Json::Obj) if (const Json* producers = q->get("producers")) if (producers->type == Json::Arr)
      for (const Json& item : producers->a) if (const Json* b = item.get("binding")) if (b->type == Json::Str && !b->s.empty()) out.bindings.queues.push_back(b->s);
  }
  if (const Json* d = root.get("durable_objects")) {
    if (d->type == Json::Obj) if (const Json* list = d->get("bindings")) if (list->type == Json::Arr)
      for (const Json& item : list->a) if (const Json* b = item.get("name")) if (b->type == Json::Str && !b->s.empty()) out.bindings.durable_objects.push_back(b->s);
  }
  for (auto* kind : {&out.bindings.kv, &out.bindings.d1, &out.bindings.r2, &out.bindings.queues, &out.bindings.durable_objects}) {
    std::sort(kind->begin(), kind->end());
    kind->erase(std::unique(kind->begin(), kind->end()), kind->end());
  }
  for (const FieldRow& row : field_table()) {
    if (row.kind != 'U' || !root.get(row.name)) continue;
    const std::string said = std::string("`") + row.name + "` is declared, and this daemon has no engine for it";
    // An app that reads one of these bindings fails with `Cannot get property of null` and no field name, so the start says it without --verbose.
    if (!strcmp(row.name, "vpc_services") || !strcmp(row.name, "vpc_networks")) out.alerts.push_back(said + ": the binding is undefined in the app");
    else out.notes.push_back(said + (row.caveat[0] ? std::string(": ") + row.caveat : ""));
  }
  if (const Json* t = root.get("triggers")) {
    if (const Json* crons = t->get("crons")) if (crons->type == Json::Arr) for (const Json& c : crons->a) if (c.type == Json::Str) out.crons.push_back(c.s);
  }
  if (root.get("env")) out.notes.push_back("`env` sections are ignored: the file's top level is what is served");
  if (root.get("limits")) if (const Json* l = root.get("limits")) if (l->type == Json::Obj) for (const auto& kv : l->o) if (kv.first != "cpu_ms") { out.notes.push_back("`limits." + kv.first + "` is not applied (only limits.cpu_ms is)"); break; }
  return true;
}

// ---- the app's environment: vars, .dev.vars, secrets.env ----
//
// A secret or a var reaches the app as an environment variable of its worker (`secret.get` reads it, and the build declared the name). The daemon
// reads one file per app (config `secrets ID FILE`, deploy ID MODULE SECRETS): NAME=VALUE lines, in the v2 format when a value needs an escape.
// serve builds that file from three sources, later ones winning: the wrangler file's string `vars`, `.dev.vars` (Wrangler's own local secrets file, dotenv
// syntax) and `secrets.env` (the daemon's own format). The file is written mode 0600 into serve's private state directory.

using EnvList = std::vector<std::pair<std::string, std::string>>;

// A name the daemon's secrets reader accepts and that is not host-owned (SB_ and SPROUTBOAT_). `why` says what is wrong.
inline bool env_name_ok(const std::string& n, std::string& why) {
  if (n.empty() || n.size() > 127) { why = "a name of 1 to 127 characters"; return false; }
  if (!(isalpha((unsigned char)n[0]) || n[0] == '_')) { why = "a name that starts with a letter or '_'"; return false; }
  for (char c : n) if (!(isalnum((unsigned char)c) || c == '_')) { why = "a name of letters, digits and '_'"; return false; }
  if (!n.compare(0, 3, "SB_") || !n.compare(0, 11, "SPROUTBOAT_")) { why = "a name that is not host-owned (SB_ and SPROUTBOAT_ belong to the host)"; return false; }
  return true;
}

// dotenv syntax, as Wrangler reads `.dev.vars`: `KEY=value`, an optional `export `, `#` comments (a whole line, or after unquoted text and a blank), double
// quotes (a value over several lines, \n and \r expanded), single quotes and backticks (literal). An empty value is a value. What cannot be an
// environment variable is skipped and said in `notes`.
inline void parse_dotenv(const std::string& text, EnvList& out, std::vector<std::string>& notes, const std::string& file) {
  size_t i = 0, ignored = 0;
  const size_t n = text.size();
  auto add = [&](const std::string& name, const std::string& value) {
    std::string why;
    if (!env_name_ok(name, why)) { notes.push_back(file + ": \"" + name.substr(0, 40) + "\" is skipped: it is not " + why); return; }
    if (value.find('\0') != std::string::npos) { notes.push_back(file + ": " + name + " is skipped: its value holds a NUL byte"); return; }
    out.emplace_back(name, value);
  };
  while (i < n) {
    while (i < n && (text[i] == ' ' || text[i] == '\t' || text[i] == '\r')) i++;
    if (i >= n) break;
    if (text[i] == '\n') { i++; continue; }
    if (text[i] == '#') { while (i < n && text[i] != '\n') i++; continue; }
    if (text.compare(i, 7, "export ") == 0 || text.compare(i, 7, "export\t") == 0) i += 7;
    size_t eq = i;
    while (eq < n && text[eq] != '=' && text[eq] != '\n') eq++;
    if (eq >= n || text[eq] != '=') { ignored++; while (i < n && text[i] != '\n') i++; continue; }
    std::string key = text.substr(i, eq - i);
    while (!key.empty() && (key.back() == ' ' || key.back() == '\t')) key.pop_back();
    i = eq + 1;
    while (i < n && (text[i] == ' ' || text[i] == '\t')) i++;
    std::string value;
    if (i < n && (text[i] == '"' || text[i] == '\'' || text[i] == '`')) {
      const char q = text[i];
      size_t close = i + 1;
      while (close < n && text[close] != q) { if (q == '"' && text[close] == '\\' && close + 1 < n && text[close + 1] == '"') close++; close++; }
      if (close < n) {
        value = text.substr(i + 1, close - i - 1);
        if (q == '"') {
          std::string expanded;
          for (size_t k = 0; k < value.size(); k++) {
            if (value[k] == '\\' && k + 1 < value.size() && value[k + 1] == 'n') { expanded += '\n'; k++; }
            else if (value[k] == '\\' && k + 1 < value.size() && value[k + 1] == 'r') { expanded += '\r'; k++; }
            else expanded += value[k];
          }
          value = expanded;
        }
        i = close + 1;
        while (i < n && text[i] != '\n') i++;
        add(key, value);
        continue;
      }
      // An unterminated quote: the rest of the line, as text.
    }
    size_t end = i;
    while (end < n && text[end] != '\n') end++;
    value = text.substr(i, end - i);
    for (size_t k = 0; k < value.size(); k++) if (value[k] == '#' && k > 0 && (value[k - 1] == ' ' || value[k - 1] == '\t')) { value.resize(k); break; }
    while (!value.empty() && (value.back() == ' ' || value.back() == '\t' || value.back() == '\r')) value.pop_back();
    i = end;
    add(key, value);
  }
  if (ignored) notes.push_back(file + ": " + std::to_string(ignored) + " line(s) are not NAME=VALUE and were ignored");
}

// The daemon's own secrets format (native-host.cpp load_secrets): raw `NAME=VALUE` lines, or after the header `#sproutd-secrets-v2` the same with \\, \n and \r
// escaped in the value. A malformed file is an error (the daemon would refuse to start the app), so serve says so first.
inline bool parse_secrets_env(const std::string& text, EnvList& out, std::string& error) {
  static const char header[] = "#sproutd-secrets-v2\n";
  const bool v2 = !text.compare(0, sizeof(header) - 1, header);
  size_t at = 0;
  while (at < text.size()) {
    size_t end = text.find('\n', at);
    if (end == std::string::npos) end = text.size();
    const std::string line = text.substr(at, end - at);
    at = end + 1;
    if (line.empty() || line[0] == '#') continue;
    const size_t eq = line.find('=');
    if (eq == std::string::npos || !eq) { error = "a line that is not NAME=VALUE"; return false; }
    std::string name = line.substr(0, eq), why;
    if (!env_name_ok(name, why)) { error = "\"" + name.substr(0, 40) + "\" is not " + why; return false; }
    std::string value;
    if (v2) {
      for (size_t k = eq + 1; k < line.size(); k++) {
        if (line[k] != '\\') { value += line[k]; continue; }
        k++;
        if (k < line.size() && line[k] == '\\') value += '\\';
        else if (k < line.size() && line[k] == 'n') value += '\n';
        else if (k < line.size() && line[k] == 'r') value += '\r';
        else { error = "a bad escape in the value of " + name; return false; }
      }
    } else value = line.substr(eq + 1);
    out.emplace_back(name, value);
  }
  return true;
}

// Later entries win over earlier ones of the same name; the first position is kept. The result in the v2 format, or "" for no entry.
inline std::string env_file_text(const std::vector<const EnvList*>& sources) {
  EnvList merged;
  for (const EnvList* list : sources)
    for (const auto& [name, value] : *list) {
      bool found = false;
      for (auto& m : merged) if (m.first == name) { m.second = value; found = true; break; }
      if (!found) merged.emplace_back(name, value);
    }
  if (merged.empty()) return "";
  std::string text = "#sproutd-secrets-v2\n";
  for (const auto& [name, value] : merged) {
    text += name + "=";
    for (char c : value) { if (c == '\\') text += "\\\\"; else if (c == '\n') text += "\\n"; else if (c == '\r') text += "\\r"; else text += c; }
    text += "\n";
  }
  return text;
}
constexpr size_t kEnvFileMax = 65536;  // the daemon's reader refuses a larger file

// ---- what the build says the module has (build.json, written by `sproutboat build`) ----

struct BuildInfo {
  bool present = false;
  BindingNames bindings;
  std::vector<std::string> services;                     // binding names
  std::vector<std::string> env_vars;                     // vars the module reads from its environment
  std::vector<std::string> secrets;                      // secrets the module declares (their values are the operator's)
  std::vector<std::string> crons;                        // the cron expressions compiled into the module
  std::vector<std::pair<std::string, std::string>> baked;  // vars compiled in: NAME, compact JSON
};

inline bool read_build_info(const std::string& text, BuildInfo& out, std::string& error) {
  Json root;
  std::string why;
  if (!parse_jsonc(text, root, why)) { error = "not valid JSON: " + why; return false; }
  out = BuildInfo();
  if (root.type != Json::Obj) { error = "the top level is not an object"; return false; }
  const Json* schema = root.get("schema");
  if (!schema || schema->type != Json::Num || schema->n != 1) { error = "schema is not 1"; return false; }
  out.present = true;
  auto names = [&](const Json* list, std::vector<std::string>& into) {
    if (!list || list->type != Json::Arr) return;
    for (const Json& item : list->a) if (item.type == Json::Str) into.push_back(item.s);
    std::sort(into.begin(), into.end());
  };
  if (const Json* b = root.get("bindings")) {
    names(b->get("kv"), out.bindings.kv);
    names(b->get("d1"), out.bindings.d1);
    names(b->get("r2"), out.bindings.r2);
    names(b->get("queues"), out.bindings.queues);
    names(b->get("durableObjects"), out.bindings.durable_objects);
    names(b->get("services"), out.services);
    names(b->get("secrets"), out.secrets);
    if (const Json* c = b->get("crons")) if (c->type == Json::Arr) for (const Json& item : c->a) if (item.type == Json::Str) out.crons.push_back(item.s);
  }
  if (const Json* v = root.get("vars")) {
    names(v->get("env"), out.env_vars);
    if (const Json* baked = v->get("baked")) if (baked->type == Json::Obj) for (const auto& [k, value] : baked->o) out.baked.emplace_back(k, json_dump(value));
  }
  return true;
}

// What differs between the file as it is now and the module as it was built, one line each.
inline void compare_build(const AppConfig& file, const BuildInfo& built, const std::vector<std::string>& env_names, std::vector<std::string>& notes) {
  auto kind = [&](const char* label, const std::vector<std::string>& want, const std::vector<std::string>& have) {
    for (const auto& n : want) if (!std::binary_search(have.begin(), have.end(), n))
      notes.push_back(std::string(label) + " binding " + n + " is in the wrangler file but the module was built without it: run `sproutboat build` again (bindings are compiled into the module)");
    for (const auto& n : have) if (!std::binary_search(want.begin(), want.end(), n))
      notes.push_back(std::string("the module has the ") + label + " binding " + n + " that the wrangler file no longer names: it stays until the next `sproutboat build`");
  };
  kind("KV", file.bindings.kv, built.bindings.kv);
  kind("D1", file.bindings.d1, built.bindings.d1);
  kind("R2", file.bindings.r2, built.bindings.r2);
  kind("queue", file.bindings.queues, built.bindings.queues);
  kind("Durable Object", file.bindings.durable_objects, built.bindings.durable_objects);
  std::vector<std::string> service_names;
  for (const auto& s : file.services) service_names.push_back(s.substr(0, s.find('=')));
  std::sort(service_names.begin(), service_names.end());
  kind("service", service_names, built.services);
  auto baked_json = [&](const std::string& name, std::string& value) { for (const auto& b : built.baked) if (b.first == name) { value = b.second; return true; } return false; };
  for (const auto& [name, value] : file.vars) {
    if (std::binary_search(built.env_vars.begin(), built.env_vars.end(), name)) continue;
    std::string baked;
    if (baked_json(name, baked) && baked == json_dump(Json{Json::Str, false, 0, value, {}, {}})) continue;
    notes.push_back("var " + name + " is in the wrangler file but the module does not read it from there (" + (baked_json(name, baked) ? "it was compiled in with another value" : "it was not in the build") + "): run `sproutboat build` again");
  }
  for (const auto& [name, json] : file.vars_json) {
    std::string baked;
    if (!baked_json(name, baked) || baked != json) notes.push_back("var " + name + " is not a string: it is compiled into the module, and the file's value is not the build's: run `sproutboat build` again");
  }
  for (const auto& name : built.secrets)
    if (std::find(env_names.begin(), env_names.end(), name) == env_names.end()) notes.push_back("secret " + name + " is declared by the module and has no value: set it in .dev.vars or secrets.env beside the module");
  // Crons run as the build compiled them in (the worker reports them to the daemon): the file's list is compared, not applied.
  if (file.crons != built.crons) notes.push_back("the cron triggers in the wrangler file are not the ones compiled into the module (they run as built): run `sproutboat build` again");
  for (const auto& name : built.env_vars) {
    if (std::find(env_names.begin(), env_names.end(), name) == env_names.end())
      notes.push_back("var " + name + " is not in the wrangler file, .dev.vars or secrets.env now: env." + name + " is undefined");
  }
}

}  // namespace sproutd
