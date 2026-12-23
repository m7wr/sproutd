// What `sproutd serve` reads from wrangler.jsonc (src/sproutd-wrangler.h): JSONC, routes to the daemon's route keys, the workers_dev default, limits, service
// bindings and the notes about what is not served. Portable C++, no dependencies:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/sproutd-wrangler-test test/sproutd-wrangler-test.cpp && /tmp/sproutd-wrangler-test
#include "../src/sproutd-wrangler.h"
#include <cstdio>
#include <cstring>

static int failures = 0;
static void check(bool ok, const char* what, const std::string& detail = "") {
  if (!ok) { failures++; printf("FAIL %s %s\n", what, detail.c_str()); }
}
static std::string join(const std::vector<std::string>& v) {
  std::string out;
  for (const auto& s : v) { if (!out.empty()) out += " "; out += s; }
  return out;
}
static bool read(const std::string& text, sproutd::AppConfig& c, std::string& error, const std::string& fallback = "folder", sproutd::ReadOptions options = sproutd::ReadOptions()) {
  return sproutd::read_wrangler(text, fallback, c, error, options);
}

int main() {
  using namespace sproutd;
  // JSONC: comments, trailing commas, escapes, a byte order mark.
  {
    Json j;
    std::string e;
    check(parse_jsonc("// c\n{\"a\": [1, 2, /* x */ 3,], \"b\": \"\\u00e9\\n\", \"c\": {\"d\": true,},}\n", j, e), "comments and trailing commas parse", e);
    check(j.get("a") && j.get("a")->a.size() == 3 && j.get("a")->a[2].n == 3, "array content");
    check(j.get("b") && j.get("b")->s == "\xC3\xA9\n", "escapes and \\u", j.get("b") ? j.get("b")->s : "");
    check(parse_jsonc("\xEF\xBB\xBF{}", j, e), "a byte order mark is skipped", e);
    check(!parse_jsonc("{\"a\": }", j, e), "a missing value is refused");
    check(!parse_jsonc("{\"a\": 1} x", j, e), "trailing data is refused");
    check(!parse_jsonc("{\"a\": /* open", j, e), "an unterminated comment is refused");
    check(!parse_jsonc("{\"a\": \"\x01\"}", j, e), "a control character in a string is refused");
    check(!parse_jsonc(std::string(100, '[') + std::string(100, ']'), j, e), "nesting beyond 64 is refused");
    check(parse_jsonc("{\"url\": \"https://a.example/x\"} // not a comment inside the string", j, e) && j.get("url")->s == "https://a.example/x", "// inside a string is text", e);
  }
  // Route keys.
  {
    struct Case { const char* pattern; const char* key; bool note; };
    const Case ok[] = {
      {"example.com/*", "example.com", false},
      {"Example.COM/*", "example.com", false},
      {"example.com", "example.com", false},
      {"example.com/docs/*", "example.com/docs", false},
      {"example.com/docs*", "example.com/docs", false},
      {"example.com/docs/", "example.com/docs", true},
      {"example.com/docs", "example.com/docs", true},
      {"example.com/a/b/*", "example.com/a/b", false},
      {"api.example.com/v1/*", "api.example.com/v1", false},
      {"127.0.0.1/*", "127.0.0.1", false},
    };
    for (const Case& c : ok) {
      std::string key, error, note;
      const bool good = route_key(c.pattern, key, error, note);
      check(good && key == c.key, "route key", std::string(c.pattern) + " -> " + key + " " + error);
      check(good && (!note.empty()) == c.note, "route note", std::string(c.pattern) + " note=" + note);
    }
    const char* bad[] = {"*.example.com/*", "*example.com/*", "https://example.com/*", "example.com:8080/*", "", "/docs/*", "example.com/a*/b", "example.com/a/*/b", "exa mple.com/*", ".example.com/*", "example..com/*", "example.com/a//b/*", "example.com/a?x=1"};
    for (const char* p : bad) {
      std::string key, error, note;
      check(!route_key(p, key, error, note) && !error.empty(), "route refused", std::string("\"") + p + "\"");
    }
  }
  // An app: name, routes, workers_dev.
  {
    AppConfig c;
    std::string e;
    check(read("{\"name\": \"Blog\"}", c, e) && c.name == "blog" && join(c.routes) == "blog.localhost", "no routes: NAME.localhost", e + join(c.routes));
    check(read("{}", c, e, "from-folder") && c.name == "from-folder", "no name: the folder's name", e);
    check(read("{\"name\": \"a\", \"routes\": [\"a.test/*\", {\"pattern\": \"b.test/docs/*\", \"custom_domain\": true}]}", c, e) && join(c.routes) == "a.test b.test/docs", "routes: strings and objects, and no workers_dev name", e + join(c.routes));
    check(read("{\"name\": \"a\", \"routes\": [\"a.test/*\"], \"workers_dev\": true}", c, e) && join(c.routes) == "a.test a.localhost", "workers_dev true beside routes", e + join(c.routes));
    check(read("{\"name\": \"a\", \"workers_dev\": false}", c, e) && c.routes.empty() && !c.notes.empty(), "workers_dev false and no routes: nothing routed, said so", e);
    check(read("{\"name\": \"a\", \"route\": \"a.test/*\"}", c, e) && join(c.routes) == "a.test", "the singular `route`", e + join(c.routes));
    check(read("{\"name\": \"a\", \"routes\": [\"a.test/*\", \"A.test/*\"]}", c, e) && c.routes.size() == 1, "a repeated route is kept once", join(c.routes));
    check(!read("{\"name\": \"a\", \"routes\": \"a.test/*\"}", c, e), "`routes` must be an array");
    check(!read("{\"name\": \"a\", \"routes\": [\"*.a.test/*\"]}", c, e) && e.find("wildcard") != std::string::npos, "a wildcard hostname is refused with the reason", e);
    check(!read("{\"name\": \"has space\"}", c, e), "a name that is not an app id is refused", e);
    check(!read("{\"name\": 3}", c, e), "a name that is not a string is refused");
    check(!read("[]", c, e), "a top level that is not an object is refused");
    check(!read("{\"name\": \"a\", \"workers_dev\": \"yes\"}", c, e), "workers_dev must be a boolean");
    check(read("{\"name\": \"My_App-2\"}", c, e) && c.name == "my_app-2", "underscore and digits are kept, lowercased", c.name);
  }
  // dev.port: a listen port of the app's own. Only the port is read.
  {
    AppConfig c;
    std::string e;
    check(read("{\"name\": \"a\"}", c, e) && c.dev_port == 0, "no dev: no port", e);
    check(read("{\"name\": \"a\", \"dev\": {\"port\": 9001}}", c, e) && c.dev_port == 9001, "dev.port is read", e);
    check(read("{\"name\": \"a\", \"dev\": {\"port\": 9001}}", c, e) && join(c.routes) == "a.localhost", "dev.port leaves the routes alone", join(c.routes));
    check(read("{\"name\": \"a\", \"dev\": {\"ip\": \"0.0.0.0\", \"inspector_port\": 9229, \"local_protocol\": \"https\"}}", c, e) && c.dev_port == 0, "the rest of dev is accepted and ignored", e);
    check(read("{\"name\": \"a\", \"dev\": {\"port\": 0}}", c, e) && c.dev_port == 0, "dev.port 0 is no port", e);
    check(read("{\"name\": \"a\", \"dev\": null}", c, e) && c.dev_port == 0, "a dev that is not an object is ignored as it always was", e);
    check(read("{\"name\": \"a\", \"dev\": {\"port\": 80}}", c, e) && c.dev_port == 80, "a privileged port is read: the daemon side refuses it, with a message", e);
    check(!read("{\"name\": \"a\", \"dev\": {\"port\": \"9001\"}}", c, e) && e.find("dev.port") != std::string::npos, "dev.port must be a number", e);
    check(!read("{\"name\": \"a\", \"dev\": {\"port\": 90.5}}", c, e), "dev.port must be an integer");
    check(!read("{\"name\": \"a\", \"dev\": {\"port\": 70000}}", c, e), "dev.port above 65535 is refused");
    check(!read("{\"name\": \"a\", \"dev\": {\"port\": -1}}", c, e), "a negative dev.port is refused");
    const FieldRow* row = find_field("dev");
    check(row && row->kind == 'S', "dev is served from the file now", row ? std::string(1, row->kind) : "");
  }
  // Limits, services, notes.
  {
    AppConfig c;
    std::string e;
    check(read("{\"name\": \"a\", \"limits\": {\"cpu_ms\": 50}}", c, e) && c.cpu_ms == 50, "limits.cpu_ms", e);
    check(!read("{\"name\": \"a\", \"limits\": {\"cpu_ms\": 0}}", c, e), "cpu_ms 0 is refused");
    // The daemon's range (10 to 600000, src/limit-ranges.h): a value below it would stop the daemon at its start, so the file is refused here.
    check(!read("{\"name\": \"a\", \"limits\": {\"cpu_ms\": 9}}", c, e) && e.find("limits.cpu_ms") != std::string::npos && e.find("from 10 to 600000") != std::string::npos, "cpu_ms 9 is refused, naming the range", e);
    check(read("{\"name\": \"a\", \"limits\": {\"cpu_ms\": 10}}", c, e) && c.cpu_ms == 10, "cpu_ms 10 is taken", e);
    check(read("{\"name\": \"a\", \"limits\": {\"cpu_ms\": 600000}}", c, e) && c.cpu_ms == 600000, "cpu_ms 600000 is taken", e);
    check(!read("{\"name\": \"a\", \"limits\": {\"cpu_ms\": 600001}}", c, e), "cpu_ms 600001 is refused");
    check(!read("{\"name\": \"a\", \"limits\": {\"cpu_ms\": \"50\"}}", c, e), "cpu_ms must be a number");
    check(read("{\"name\": \"a\", \"limits\": {\"subrequests\": 5}}", c, e) && c.cpu_ms == -1, "other limits are ignored", e);
    check(read("{\"name\": \"a\", \"services\": [{\"binding\": \"AUTH\", \"service\": \"Auth-Svc\"}]}", c, e, "folder", {true}) && join(c.services) == "AUTH=auth-svc", "a service binding", e + join(c.services));
    check(read("{\"name\": \"a\", \"services\": [{\"binding\": \"X Y\", \"service\": \"s\"}]}", c, e, "folder", {true}) && c.services.empty() && !c.notes.empty(), "a service binding with a bad name is noted, not served", join(c.notes));
    check(!read("{\"name\": \"a\", \"services\": [{\"binding\": \"AUTH\", \"service\": \"auth\", \"entrypoint\": \"Admin\"}]}", c, e, "folder", {true}) && e.find("services.AUTH.entrypoint") != std::string::npos && e.find("not supported") != std::string::npos, "a service binding naming an entrypoint is refused, not sent to the default export", e);
    check(!read("{\"name\": \"a\", \"services\": [{\"binding\": \"AUTH\", \"service\": \"auth\", \"props\": {\"x\": 1}}]}", c, e, "folder", {true}) && e.find("services.AUTH.props") != std::string::npos, "a service binding with props is refused", e);
    check(read("{\"name\": \"a\", \"ai\": {\"binding\": \"AI\"}, \"vectorize\": []}", c, e) && c.notes.size() == 2, "unsupported bindings are noted", join(c.notes));
    check(read("{\"name\": \"a\", \"vpc_services\": [{\"binding\": \"VPC\", \"service_id\": \"x\"}], \"vpc_networks\": [{\"binding\": \"NET\", \"tunnel_id\": \"y\"}], \"hyperdrive\": []}", c, e) && c.alerts.size() == 2 && c.alerts[0].find("`vpc_services` is declared, and this daemon has no engine for it") != std::string::npos && c.alerts[1].find("`vpc_networks`") != std::string::npos && c.notes.size() == 1 && c.notes[0].find("hyperdrive") != std::string::npos, "vpc_services and vpc_networks are alerts (said without --verbose), the other unsupported fields stay notes", join(c.alerts) + " | " + join(c.notes));
    check(read("{\"name\": \"a\", \"kv_namespaces\": [{\"binding\": \"K\", \"id\": \"x\"}], \"vars\": {\"A\": \"b\"}, \"compatibility_date\": \"2026-01-01\", \"main\": \"src/index.ts\"}", c, e) && c.notes.empty(), "the usual keys are quiet", join(c.notes));
    check(read("{\"name\": \"a\", \"triggers\": {\"crons\": [\"* * * * *\", \"0 3 * * *\"]}}", c, e) && c.notes.empty() && join(c.crons) == "* * * * * 0 3 * * *", "cron triggers are read, and quiet", join(c.notes));
    check(read("{\"name\": \"a\", \"env\": {\"staging\": {}}}", c, e) && c.notes.size() == 1, "env sections are noted", join(c.notes));
  }
  // The field table: every field classified, unknown ones are errors, partial ones need --experimental.
  {
    AppConfig c;
    std::string e;
    size_t wrangler = 0, generated = 0;
    for (const FieldRow& r : field_table()) {
      check(strchr("SBHPU", r.kind) != nullptr, "every field has a known kind", r.name);
      check(r.kind != 'P' || r.caveat[0], "a partial field says what is missing", r.name);
      (!strcmp(r.name, "configPath") || !strcmp(r.name, "userConfigPath") || !strcmp(r.name, "topLevelName") || !strcmp(r.name, "definedEnvironments") ? generated : wrangler)++;
    }
    check(wrangler == 91 && generated == 4, "Wrangler 4.161.0's 91 fields and the 4 a Vite build adds", std::to_string(wrangler) + " " + std::to_string(generated));
    for (size_t i = 0; i < field_table().size(); i++)
      for (size_t j = i + 1; j < field_table().size(); j++) check(strcmp(field_table()[i].name, field_table()[j].name) != 0, "a field is listed once", field_table()[i].name);
    check(!read("{\"name\": \"a\", \"compatability_date\": \"2026-01-01\"}", c, e) && e.find("unknown field \"compatability_date\"") != std::string::npos && e.find("did you mean \"compatibility_date\"") != std::string::npos, "a misspelt field is an error that names it and the likely one", e);
    check(!read("{\"name\": \"a\", \"frobnicate\": 1}", c, e) && e.find("unknown field \"frobnicate\"") != std::string::npos && e.find("did you mean") == std::string::npos && e.find("sproutd serve -h") != std::string::npos, "an unknown field with no near match says where the list is", e);
    check(!read("{\"name\": \"a\", \"kv_namespace\": []}", c, e) && e.find("did you mean \"kv_namespaces\"") != std::string::npos, "kv_namespace -> kv_namespaces", e);
    check(read("{\"name\": \"a\", \"observability\": {\"enabled\": true}, \"account_id\": \"x\", \"placement\": {}, \"minify\": true, \"migrations\": [], \"configPath\": \"/x\"}", c, e) && c.notes.empty(), "build-time and harmless fields are quiet", e + join(c.notes));
    check(!read("{\"name\": \"a\", \"services\": []}", c, e) && e.find("--experimental") != std::string::npos && e.find("services") != std::string::npos, "a partly served field needs --experimental, and says what is missing", e);
    ReadOptions experimental;
    experimental.experimental = true;
    check(find_field("services")->kind == 'P' && find_field("analytics_engine_datasets")->kind == 'P' && find_field("assets")->kind == 'S', "services and analytics_engine_datasets stay behind --experimental; assets is served by default");
    check(read("{\"name\": \"a\", \"services\": [{\"binding\": \"B\", \"service\": \"b\"}], \"analytics_engine_datasets\": [{\"binding\": \"AE\"}]}", c, e, "f", experimental) && c.services.size() == 1, "--experimental takes them", e);
    check(read("{\"name\": \"a\", \"limits\": {\"cpu_ms\": 10, \"subrequests\": 5}}", c, e) && c.notes.size() == 1 && c.notes[0].find("limits.subrequests") != std::string::npos, "an unapplied limit is said", join(c.notes));
    check(read("{\"name\": \"a\", \"browser\": {\"binding\": \"B\"}, \"workflows\": []}", c, e) && c.notes.size() == 2 && c.notes[0].find("no engine") != std::string::npos, "a product with no engine is noted", join(c.notes));
    check(nearest_field("ab").empty() && nearest_field("zzzzzz").empty(), "no suggestion for a short or a far word");
    // Feed every row of field_table() to read_wrangler. Fields that validate their value shape
    // (name, routes, route, workers_dev, assets) get a minimal valid value; the rest take `{}`
    // (or `[]` for array-typed P fields).
    struct Sample { const char* name; const char* value; };
    const Sample samples[] = {
      {"name", "\"a\""},
      {"routes", "[]"},
      {"route", "\"a.test/*\""},
      {"workers_dev", "true"},
      {"assets", "{\"directory\": \"public\"}"},
      {"services", "[]"},
      {"analytics_engine_datasets", "[]"},
    };
    auto sample_value = [&](const char* name) -> const char* {
      for (const Sample& s : samples) if (strcmp(s.name, name) == 0) return s.value;
      return "{}";
    };
    for (const FieldRow& r : field_table()) {
      check(find_field(r.name) == &r, "find_field returns the row", r.name);
      const std::string doc = std::string("{\"") + r.name + "\": " + sample_value(r.name) + "}";
      e.clear();
      if (r.kind == 'B' || r.kind == 'H') {
        check(read(doc, c, e) && c.notes.empty(), "B/H field accepted quietly", std::string(r.name) + ": " + e + join(c.notes));
      } else if (r.kind == 'U' && (!strcmp(r.name, "vpc_services") || !strcmp(r.name, "vpc_networks"))) {
        check(read(doc, c, e) && c.notes.empty() && c.alerts.size() == 1 && c.alerts[0].find(r.name) != std::string::npos, "U field with no engine accepted with an alert naming it", std::string(r.name) + ": " + e + join(c.alerts) + join(c.notes));
      } else if (r.kind == 'U') {
        check(read(doc, c, e) && c.notes.size() == 1 && c.notes[0].find(r.name) != std::string::npos, "U field accepted with note naming it", std::string(r.name) + ": " + e + join(c.notes));
      } else if (r.kind == 'P') {
        check(!read(doc, c, e) && e.find(r.name) != std::string::npos, "P field refused without --experimental", std::string(r.name) + ": " + e);
        e.clear();
        check(read(doc, c, e, "folder", experimental), "P field accepted with --experimental", std::string(r.name) + ": " + e);
      } else if (r.kind == 'S') {
        check(read(doc, c, e), "S field accepted with minimal value", std::string(r.name) + ": " + e);
      }
      const std::string bad = std::string(r.name) + "x";
      e.clear();
      check(!read("{\"" + bad + "\": {}}", c, e) && e.find("unknown field") != std::string::npos && e.find(bad) != std::string::npos, "unknown suffix refused", bad + ": " + e);
    }
  }
  // assets: the block the frontend serves from. The working parts need no --experimental; the half-working subfields do.
  {
    AppConfig c;
    std::string e;
    ReadOptions ex;
    ex.experimental = true;
    check(read("{\"name\": \"a\", \"assets\": {\"directory\": \"public\"}}", c, e) && c.assets.present && c.assets.directory == "public" && c.notes.empty(), "assets work without --experimental", e + join(c.notes));
    check(read("{\"name\": \"a\", \"main\": \"src/i.ts\", \"assets\": {\"directory\": \"public\", \"binding\": \"ASSETS\"}}", c, e) && c.assets.present && c.assets.directory == "public" && c.assets.binding == "ASSETS" && c.assets.html == "auto-trailing-slash" && c.assets.not_found == "none" && c.assets.worker && !c.assets.first_all && c.assets.first.empty() && c.notes.empty(), "assets: the defaults and a worker, by default", e + join(c.notes));
    check(read("{\"name\": \"a\", \"assets\": {\"directory\": \"./dist\", \"html_handling\": \"drop-trailing-slash\", \"not_found_handling\": \"single-page-application\"}}", c, e) && !c.assets.worker && c.assets.html == "drop-trailing-slash" && c.assets.not_found == "single-page-application", "assets without main: no worker; both modes read", e);
    check(read("{\"name\": \"a\", \"main\": \"i.js\", \"assets\": {\"directory\": \"p\", \"run_worker_first\": [\"/api/*\", \"!/api/ok\"]}}", c, e) && c.assets.first.size() == 2 && !c.assets.first_all, "run_worker_first: rules", e);
    check(read("{\"name\": \"a\", \"main\": \"i.js\", \"assets\": {\"directory\": \"p\", \"run_worker_first\": true}}", c, e) && c.assets.first_all, "run_worker_first: true", e);
    check(read("{\"name\": \"a\", \"main\": \"i.js\", \"assets\": {\"directory\": \"p\", \"run_worker_first\": [\"/\"]}}", c, e) && c.assets.first.size() == 1 && c.assets.first[0] == "/", "run_worker_first: ['/'] (the root path)", e);
    check(!read("{\"name\": \"a\", \"assets\": {\"directory\": \"p\", \"run_worker_first\": true}}", c, e) && e.find("needs a Worker") != std::string::npos, "run_worker_first without main is refused", e);
    check(!read("{\"name\": \"a\", \"main\": \"i.js\", \"assets\": {\"directory\": \"p\", \"run_worker_first\": [\"api/*\"]}}", c, e) && e.find("must start with '/'") != std::string::npos, "a rule without a leading slash is refused", e);
    check(!read("{\"name\": \"a\", \"assets\": {}}", c, e) && !read("{\"name\": \"a\", \"assets\": []}", c, e) && !read("{\"name\": \"a\", \"assets\": {\"directory\": 3}}", c, e), "assets: a directory is required");
    check(!read("{\"name\": \"a\", \"assets\": {\"directory\": \"p\", \"html_handling\": \"sometimes\"}}", c, e) && !read("{\"name\": \"a\", \"assets\": {\"directory\": \"p\", \"not_found_handling\": \"redirect\"}}", c, e) && !read("{\"name\": \"a\", \"assets\": {\"directory\": \"p\", \"binding\": \"A B\"}}", c, e) && !read("{\"name\": \"a\", \"main\": \"i.js\", \"assets\": {\"directory\": \"p\", \"run_worker_first\": \"yes\"}}", c, e), "assets: bad modes and names are refused");
    check(!read("{\"name\": \"a\", \"assets\": {\"directory\": \"p\", \"base_path\": \"/x\"}}", c, e) && e.find("assets.base_path") != std::string::npos && e.find("--experimental") != std::string::npos, "assets.base_path needs --experimental and names the field", e);
    check(!read("{\"name\": \"a\", \"assets\": {\"directory\": \"p\", \"frob\": 1}}", c, e) && e.find("assets.frob") != std::string::npos && e.find("--experimental") != std::string::npos, "another assets.* field needs --experimental and names the field", e);
    check(read("{\"name\": \"a\", \"assets\": {\"directory\": \"p\", \"base_path\": \"/x\", \"frob\": 1}}", c, e, "f", ex) && c.notes.size() == 2, "assets: with --experimental, fields that are not served are said", join(c.notes));
  }
  // vars and binding names.
  {
    AppConfig c;
    std::string e;
    check(read("{\"name\": \"a\", \"vars\": {\"GREETING\": \"hi\", \"N\": 3, \"ON\": true, \"CFG\": {\"a\": [1, \"x\"], \"b\": null}, \"EMPTY\": \"\"}}", c, e) && c.vars.size() == 2 && c.vars[0].first == "GREETING" && c.vars[0].second == "hi" && c.vars[1].second.empty(), "string vars", e);
    check(c.vars_json.size() == 3 && c.vars_json[0].second == "3" && c.vars_json[1].second == "true" && c.vars_json[2].second == "{\"a\":[1,\"x\"],\"b\":null}", "other vars are compact JSON", c.vars_json.size() ? c.vars_json[2].second : "");
    check(!read("{\"name\": \"a\", \"vars\": [1]}", c, e), "`vars` must be an object");
    check(read("{\"name\": \"a\", \"vars\": {\"X\": 0.1, \"Y\": 1e3, \"Z\": -2.5}}", c, e) && c.vars_json[0].second == "0.1" && c.vars_json[1].second == "1000" && c.vars_json[2].second == "-2.5", "numbers dump as JavaScript does", c.vars_json.size() ? c.vars_json[0].second + " " + c.vars_json[1].second : "");
    check(read("{\"name\": \"a\", \"kv_namespaces\": [{\"binding\": \"K\", \"id\": \"x\"}, {\"binding\": \"A\"}], \"d1_databases\": [{\"binding\": \"DB\", \"database_name\": \"d\"}], \"r2_buckets\": [{\"binding\": \"BUCKET\"}], \"queues\": {\"producers\": [{\"binding\": \"JOBS\", \"queue\": \"jobs\"}], \"consumers\": [{\"queue\": \"jobs\"}]}, \"durable_objects\": {\"bindings\": [{\"name\": \"COUNTER\", \"class_name\": \"Counter\"}]}}", c, e) &&
          join(c.bindings.kv) == "A K" && join(c.bindings.d1) == "DB" && join(c.bindings.r2) == "BUCKET" && join(c.bindings.queues) == "JOBS" && join(c.bindings.durable_objects) == "COUNTER", "binding names by kind, sorted", e + join(c.bindings.kv) + join(c.bindings.queues));
  }
  // .dev.vars (dotenv) and secrets.env.
  {
    EnvList out;
    std::vector<std::string> notes;
    parse_dotenv("# a comment\nA=1\nexport B = two words \nC=\"line1\\nline2\"\nD='no $expand \\n'\nE=plain # trailing\nF=a#b\nG=\"multi\nline\"\nH=\n\nnot a pair\nSB_HOST=x\n1BAD=y\nI=\"unterminated\n", out, notes, ".dev.vars");
    auto val = [&](const char* n) { for (auto& p : out) if (p.first == n) return p.second; return std::string("<none>"); };
    check(val("A") == "1" && val("B") == "two words" && val("C") == "line1\nline2" && val("D") == "no $expand \\n", "dotenv: plain, export, quotes", val("A") + "|" + val("B") + "|" + val("C") + "|" + val("D"));
    check(val("E") == "plain" && val("F") == "a#b" && val("G") == "multi\nline" && val("H").empty() && val("H") != "<none>", "dotenv: comments, # inside text, multi-line, empty value", val("E") + "|" + val("F") + "|" + val("G"));
    check(val("I") == "\"unterminated" && val("SB_HOST") == "<none>" && val("1BAD") == "<none>", "dotenv: an unterminated quote is text; a host-owned or bad name is skipped", val("I"));
    check(notes.size() == 3, "dotenv: the skips are said (SB_HOST, 1BAD, one line without =)", std::to_string(notes.size()) + " " + (notes.empty() ? "" : notes[0]));
    EnvList raw;
    std::string e;
    check(parse_secrets_env("A=1\n# c\n\nB=x=y\n", raw, e) && raw.size() == 2 && raw[1].second == "x=y", "secrets.env: raw lines", e);
    EnvList v2;
    check(parse_secrets_env("#sproutd-secrets-v2\nA=a\\nb\\\\c\n", v2, e) && v2[0].second == "a\nb\\c", "secrets.env: v2 escapes", e);
    check(!parse_secrets_env("A\n", raw, e) && !parse_secrets_env("#sproutd-secrets-v2\nA=\\x\n", raw, e) && !parse_secrets_env("SB_X=1\n", raw, e), "secrets.env: malformed files are refused");
    EnvList base = {{"A", "1"}, {"B", "2"}}, over = {{"B", "new\nline"}, {"C", "3"}};
    const std::string text = env_file_text({&base, &over});
    check(text == "#sproutd-secrets-v2\nA=1\nB=new\\nline\nC=3\n", "the merged file: later wins, v2 format", text);
    EnvList round;
    check(parse_secrets_env(text, round, e) && round.size() == 3 && round[1].second == "new\nline", "the merged file reads back through the daemon's reader", e);
    EnvList none;
    check(env_file_text({&none}).empty(), "no entry: no file");
  }
  // build.json against the file.
  {
    BuildInfo b;
    std::string e;
    check(read_build_info("{\"schema\":1,\"bindings\":{\"kv\":[\"KV\"],\"d1\":[\"DB\"],\"r2\":[],\"queues\":[\"JOBS\"],\"durableObjects\":[\"COUNTER\"],\"services\":[\"AUTH\"],\"secrets\":[\"API_KEY\"],\"crons\":[\"*/5 * * * *\"]},\"vars\":{\"env\":[\"GREETING\",\"GONE\"],\"baked\":{\"N\":3,\"CFG\":{\"a\":1}}}}", b, e) && b.present && b.env_vars.size() == 2 && b.baked.size() == 2, "build.json reads", e);
    BuildInfo other;
    check(!read_build_info("{\"schema\":2}", other, e) && !read_build_info("[]", other, e), "build.json: another schema or shape is refused");
    AppConfig c;
    read("{\"name\":\"a\",\"kv_namespaces\":[{\"binding\":\"KV\"}],\"d1_databases\":[{\"binding\":\"DB\"}],\"queues\":{\"producers\":[{\"binding\":\"JOBS\"}]},\"durable_objects\":{\"bindings\":[{\"name\":\"COUNTER\"}]},\"services\":[{\"binding\":\"AUTH\",\"service\":\"auth\"}],\"triggers\":{\"crons\":[\"*/5 * * * *\"]},\"vars\":{\"GREETING\":\"hi\",\"N\":3,\"CFG\":{\"a\":1}}}", c, e, "f", {true});
    std::vector<std::string> notes;
    compare_build(c, b, {"GREETING", "GONE", "API_KEY"}, notes);
    check(notes.empty(), "a file that matches its build says nothing", join(notes));
    read("{\"name\":\"a\",\"kv_namespaces\":[{\"binding\":\"KV\"},{\"binding\":\"NEW\"}],\"d1_databases\":[],\"queues\":{\"producers\":[{\"binding\":\"JOBS\"}]},\"durable_objects\":{\"bindings\":[{\"name\":\"COUNTER\"}]},\"services\":[],\"vars\":{\"GREETING\":\"hi\",\"NEWVAR\":\"x\",\"N\":4,\"CFG\":{\"a\":1}}}", c, e, "f", {true});
    notes.clear();
    compare_build(c, b, {"GREETING"}, notes);
    std::string all = join(notes);
    check(all.find("secret API_KEY is declared by the module and has no value") != std::string::npos, "a declared secret with no value is said", all);
    check(all.find("cron triggers in the wrangler file are not the ones compiled into the module") != std::string::npos, "cron triggers that differ from the build's are said", all);
    check(all.find("KV binding NEW is in the wrangler file") != std::string::npos, "a new binding in the file asks for a rebuild", all);
    check(all.find("the module has the D1 binding DB") != std::string::npos && all.find("the module has the service binding AUTH") != std::string::npos, "a binding the file dropped is said", all);
    check(all.find("var NEWVAR is in the wrangler file but the module does not read it") != std::string::npos, "a var the build did not declare asks for a rebuild", all);
    check(all.find("var N is not a string") != std::string::npos && all.find("var CFG") == std::string::npos, "a changed non-string var asks for a rebuild, an unchanged one is quiet", all);
    check(all.find("var GONE is not in the wrangler file") != std::string::npos, "a declared var that has no value now is said", all);
  }
  if (failures) { printf("%d failed\n", failures); return 1; }
  printf("sproutd-wrangler: all passed\n");
  return 0;
}
