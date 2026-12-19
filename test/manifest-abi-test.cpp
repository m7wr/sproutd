// The generation manifest's app ABI vs build id (src/manifest-abi.h, design 069). Portable C++17:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/manifest-abi-test test/manifest-abi-test.cpp && /tmp/manifest-abi-test
#include "../src/manifest-abi.h"
#include <cstdio>
#include <string>

static int failures = 0;
static void check(bool ok, const char* what, const std::string& detail = "") {
  if (!ok) {
    failures++;
    printf("FAIL %s %s\n", what, detail.c_str());
  }
}

int main() {
  const std::string abi64 = "95408437be09598b7ccb922fb686b156374848f9668fe43b5b309179a72989e2";
  const std::string buildA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const std::string buildB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

  // An old manifest: 64-hex app ABI only, pretty and compact.
  check(manifest_abi_text("{\n  \"abi\": \"" + abi64 + "\"\n}\n") == "95408437", "old manifest pretty");
  check(manifest_abi_text("{\"abi\":\"" + abi64 + "\"}") == "95408437", "old manifest compact");

  // A design 069 manifest: buildId and layoutContract may sit before or after `abi` and never change the app ABI tag.
  const std::string newA = "{\n  \"buildId\": \"" + buildA + "\",\n  \"layoutContract\": \"sprout-app-v2\",\n  \"abi\": \"" + abi64 + "\"\n}\n";
  const std::string newB = "{\"layoutContract\":\"sprout-app-v2\",\"abi\":\"" + abi64 + "\",\"buildId\":\"" + buildB + "\"}";
  check(manifest_abi_text(newA) == "95408437", "new manifest with buildId before abi");
  check(manifest_abi_text(newB) == "95408437", "new manifest with buildId after abi");
  check(manifest_abi_text(newA) == manifest_abi_text(newB), "buildId-only change keeps the app ABI tag");

  // buildId alone is not an app ABI; a manifest without `abi` has none.
  check(manifest_abi_text("{\"buildId\":\"" + buildA + "\"}").empty(), "buildId alone is not an abi");
  check(manifest_abi_text("{}").empty(), "empty manifest");

  // An 8-hex tag is kept as is; 8 to 64 hex is accepted; uppercase is lowercased; anything else is refused.
  check(manifest_abi_text("{\"abi\":\"12EB3D78\"}") == "12eb3d78", "8-hex uppercase normalized");
  check(abi_normalize(abi64) == "95408437", "64 hex takes first 8");
  check(abi_normalize("1234567").empty(), "7 hex refused");
  check(abi_normalize(abi64 + "00").empty(), "66 hex refused");
  check(manifest_abi_text("{\"abi\":\"zzzzzzzz\"}").empty(), "non-hex refused");
  check(abi_normalize("short").empty(), "short refused");

  if (failures == 0) printf("ok manifest-abi-test\n");
  return failures == 0 ? 0 : 1;
}
