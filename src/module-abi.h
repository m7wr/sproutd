// Which runtime a compiled app was built for, read from the files before a worker loads it (sproutd#200).
// Header-only and free of everything else in the daemon so test/module-abi-test.cpp can compile it alone.
//
// An app module (module.so) holds the runtime ABI it was linked against as a C string of 64 lowercase hex digits
// (the hash in sprout_app_v1, build/a21/prepare-dynamic-template.ts), and the runtime (module-a.so) holds its own ABI
// the same way, for the check that refuses a module of another ABI with abort() (status 134). Modules built before this
// change (2026.12.14, 2026.12.18) carry the string too, so they are read the same way: no build.json field is needed.
// The answer is "other" only on clear evidence: exactly one such string in the runtime, at least one in the module, and
// none of the module's equal to the runtime's. Anything less is "unknown", and the app is started as before. The runtime itself
// only needs its 64 digits and a NUL after them (strcmp), so a module that holds those bytes anywhere is "same" (holds()), whatever
// byte the linker put before them.
#pragma once
#include <string>
#include <vector>

namespace moduleabi {

// Every distinct run of exactly 64 lowercase hex digits with a NUL (or the start or end of the bytes) on both sides.
inline std::vector<std::string> abi_strings(const std::string& bytes) {
  auto hex = [](unsigned char c) { return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'); };
  std::vector<std::string> out;
  size_t i = 0;
  while (i < bytes.size()) {
    if (!hex((unsigned char)bytes[i])) { i++; continue; }
    size_t j = i;
    while (j < bytes.size() && hex((unsigned char)bytes[j])) j++;
    const bool bounded = (i == 0 || bytes[i - 1] == '\0') && (j == bytes.size() || bytes[j] == '\0');
    if (j - i == 64 && bounded) {
      std::string s = bytes.substr(i, 64);
      bool seen = false;
      for (const auto& o : out) seen = seen || o == s;
      if (!seen) out.push_back(s);
    }
    i = j;
  }
  return out;
}

enum class Verdict { same, other, unknown };
struct Check {
  Verdict verdict = Verdict::unknown;
  std::string module_abi, runtime_abi;  // the first 8 hex digits, as the release notes and the Cloud write an ABI; "" when not known
};

// Whether BYTES hold ABI followed by a NUL, at any place: what the runtime's strcmp needs to admit the module.
inline bool holds(const std::string& bytes, const std::string& abi) { return !abi.empty() && bytes.find(abi + std::string(1, '\0')) != std::string::npos; }

// MODULE_HOLDS_RUNTIME: holds(the module's bytes, the runtime's string), which makes the verdict "same".
inline Check compare(const std::vector<std::string>& module, const std::vector<std::string>& runtime, bool module_holds_runtime = false) {
  Check c;
  if (runtime.size() != 1 || module.empty()) return c;
  c.runtime_abi = runtime[0].substr(0, 8);
  if (module_holds_runtime) { c.verdict = Verdict::same; return c; }
  for (const auto& m : module) if (m == runtime[0]) { c.verdict = Verdict::same; return c; }
  c.verdict = Verdict::other;
  if (module.size() == 1) c.module_abi = module[0].substr(0, 8);
  return c;
}

// The line for an app whose module is for another runtime: the app, why, and what to do. RELEASE is the release folder's
// name when the app is served from APP/current (a deploy), empty for a folder that holds the module itself.
inline std::string refusal(const std::string& id, const std::string& module_path, const Check& c, const std::string& release) {
  std::string why = c.module_abi.empty() ? "built by another sproutd version" : "built for runtime ABI " + c.module_abi;
  why += "; this sproutd runs ABI " + c.runtime_abi;
  const std::string todo = release.empty()
    ? "build it again with this sproutd (sproutd build, or sproutd serve on its project)"
    : "deploy it again (sproutboat deploy --host)";
  return "app " + id + ": " + module_path + " was " + why + ", so it cannot start here: " + todo;
}

}  // namespace moduleabi
