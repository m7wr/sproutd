// The state root's mode and group with per-app uids and the storage ship group (src/state-root.h, B2). Portable POSIX:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/state-root-test test/state-root-test.cpp && /tmp/state-root-test
#include "../src/state-root.h"
#include <cstdio>
#include <cstdlib>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

static int failures = 0;
static void check(bool ok, const char* what, const std::string& detail = "") {
  if (!ok) {
    failures++;
    printf("FAIL %s %s\n", what, detail.c_str());
  }
}
static mode_t mode_of(const std::string& p) {
  struct stat st;
  if (stat(p.c_str(), &st)) return (mode_t)-1;
  return st.st_mode & 07777;
}
static gid_t gid_of(const std::string& p) {
  struct stat st;
  if (stat(p.c_str(), &st)) return (gid_t)-1;
  return st.st_gid;
}
static bool in_groups(gid_t gid) {
  if (gid == getegid()) return true;
  gid_t list[256];
  const int n = getgroups(256, list);
  for (int i = 0; i < n; i++)
    if (list[i] == gid) return true;
  return false;
}

int main() {
  char templ[] = "/tmp/state-root-XXXXXX";
  if (!mkdtemp(templ)) {
    perror("mkdtemp");
    return 2;
  }
  const std::string base = templ;
  int n = 0;
  const long egid = (long)getegid();
  auto fresh = [&](mode_t mode) {
    const std::string p = base + "/d" + std::to_string(n++);
    // Some systems (macOS) give a new directory its parent's group: start each from the daemon user's own group.
    if (mkdir(p.c_str(), mode) || chown(p.c_str(), (uid_t)-1, (gid_t)egid) || chmod(p.c_str(), mode)) {
      perror("mkdir");
      exit(2);
    }
    return p;
  };
  std::string error;

  // Without per-app uids nothing is touched, even when a ship group is configured.
  {
    const std::string p = fresh(0700);
    check(stateroot::prepare(p, false, egid, error), "no uids: prepare succeeds");
    check(mode_of(p) == 0700, "no uids: the mode is left as it was", std::to_string(mode_of(p)));
    check(gid_of(p) == (gid_t)egid, "no uids: the group is left as it was");
  }

  // With per-app uids and no ship group: traverse only (0711), group unchanged, world read is cleared.
  {
    const std::string p = fresh(0755);
    check(stateroot::prepare(p, true, -1, error), "uids without ship group: prepare succeeds");
    check(mode_of(p) == 0711, "uids without ship group: 0711 traverse only", std::to_string(mode_of(p)));
    check(gid_of(p) == (gid_t)egid, "uids without ship group: the group is unchanged");
  }

  // With per-app uids and a ship group (here the daemon's own effective group): 0751, the ship group's, not world-readable.
  {
    const std::string p = fresh(0755);
    check(stateroot::prepare(p, true, egid, error), "uids with ship group: prepare succeeds", error);
    check(mode_of(p) == 0751, "uids with ship group: 0751 (owner rwx, group r-x, other --x)", std::to_string(mode_of(p)));
    check(gid_of(p) == (gid_t)egid, "uids with ship group: the group is the ship group");
    check((mode_of(p) & 0070) == 0050, "uids with ship group: group r-x (the shipper lists and enters, cannot write)");
    check((mode_of(p) & 0007) == 0001, "uids with ship group: other --x (tenants traverse, cannot list or write)");
    error.clear();
    check(stateroot::prepare(p, true, egid, error), "uids with ship group: a second call is idempotent", error);
    check(mode_of(p) == 0751 && gid_of(p) == (gid_t)egid, "uids with ship group: idempotent mode and group");
  }

  // A different supplementary group the user belongs to is accepted: the root is given to it and becomes 0751.
  gid_t other = (gid_t)-1;
  {
    gid_t list[256];
    const int count = getgroups(256, list);
    for (int i = 0; i < count; i++)
      if (list[i] != getegid()) {
        other = list[i];
        break;
      }
  }
  if (other != (gid_t)-1) {
    const std::string p = fresh(0700);
    error.clear();
    check(stateroot::prepare(p, true, (long)other, error), "uids with another ship group: prepare succeeds", error);
    check(mode_of(p) == 0751, "uids with another ship group: 0751", std::to_string(mode_of(p)));
    check(gid_of(p) == other, "uids with another ship group: the group is the ship group");
  } else {
    printf("SKIP the different supplementary group check (this user has one group)\n");
  }

  // A group the user is not a member of is refused, and the start fails loudly instead of leaving the shipper blind.
  if (geteuid() != 0 && !in_groups(0)) {
    const std::string p = fresh(0700);
    error.clear();
    const bool ok = stateroot::prepare(p, true, 0, error);
    check(!ok, "a group the daemon user is not in is refused");
    check(error.find("ship group") != std::string::npos, "the refusal names the ship group and the membership", error);
    check(mode_of(p) == 0700, "a refused group change leaves the directory as it was", std::to_string(mode_of(p)));
  } else {
    printf("SKIP the refused group check (root or member of gid 0)\n");
  }

  // A missing state root fails with the path in the error (mkdir is the caller's job).
  {
    const std::string p = base + "/missing";
    error.clear();
    check(!stateroot::prepare(p, true, egid, error), "a missing state root is an error");
    check(error.find("cannot stat") != std::string::npos && error.find(p) != std::string::npos, "the error names the path", error);
  }

  // Clean up: the subdirectories are empty and belong to us.
  for (int i = 0; i < n; i++)
    rmdir((base + "/d" + std::to_string(i)).c_str());
  rmdir(base.c_str());
  if (failures) {
    printf("%d failed\n", failures);
    return 1;
  }
  printf("ok\n");
  return 0;
}
