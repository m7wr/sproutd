// The generation manifest's app ABI and the 8-hex generation tag (design 069).
// Portable C++17:  c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/manifest-abi-test test/manifest-abi-test.cpp && /tmp/manifest-abi-test
//
// `abi` is the 64-hex app ABI; `buildId` is build provenance and is never compared against modules, so it never takes part in
// the host's ABI tag, versions index, staging, pruning, rollback or split decisions. The manifest keeps the literal key
// `"abi"` so a host from before design 069 (and new hosts reading an old manifest without buildId/layoutContract) still agrees.
#pragma once

#include <cctype>
#include <string>

/** The generation tag: the first 8 lowercase hex digits of an 8 to 64 hex ABI string, or "" when it is not hex. */
static std::string abi_normalize(std::string text) {
  if (text.size() < 8 || text.size() > 64) return "";
  for (char& c : text) {
    if (!isxdigit((unsigned char)c)) return "";
    c = (char)tolower((unsigned char)c);
  }
  return text.substr(0, 8);
}

/** `abi` of a generation manifest's JSON text (the app ABI), "" when there is none. `buildId` and other keys are ignored. */
static std::string manifest_abi_text(const std::string& text) {
  size_t at = text.find("\"abi\"");
  if (at == std::string::npos) return "";
  at = text.find(':', at + 5);
  if (at == std::string::npos) return "";
  at = text.find('"', at + 1);
  if (at == std::string::npos) return "";
  const size_t end = text.find('"', at + 1);
  if (end == std::string::npos) return "";
  return abi_normalize(text.substr(at + 1, end - at - 1));
}
