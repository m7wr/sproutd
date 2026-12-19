// The state root's mode and group when per-app uids are on (B2, storage S1).
//
// With `uids BASE`, every tenant uid must reach STATE/ID, so the state root is traversable but not listable by
// other users: 0711. A separate process (`sproutd-store`, user/group `sbship`) reads the spools `STATE/ID.ltx`
// and lists STATE to find them, so when `ship-group NAME` names its group the state root is given to that group
// and mode 0751: owner rwx, group r-x (the shipper lists and enters, never writes), other --x (tenants traverse
// to their own STATE/ID, never list; no other user may list the app ids). The daemon's user must be a member of
// the ship group to give the directory to it (`usermod -aG sbship sproutd`, docs/bindings.md).
// Without a ship group, or without `uids`, nothing about the state root changes beyond the 0711 above.
#pragma once
#include <cerrno>
#include <cstring>
#include <string>
#include <sys/stat.h>
#include <unistd.h>

namespace stateroot {

static constexpr mode_t UIDS_ONLY = 0711;      // owner rwx, group --x, other --x (tenants traverse only)
static constexpr mode_t UIDS_AND_SHIPPER = 0751; // owner rwx, group r-x (the shipper lists), other --x (tenants traverse)

// Prepare the existing state root directory `path` for `per_app_uids` / ship group `ship_gid` (-1: no ship group).
// Returns false with `error` set when the directory cannot be given to the ship group or chmodded.
inline bool prepare(const std::string& path, bool per_app_uids, long ship_gid, std::string& error) {
  if (!per_app_uids) return true;
  mode_t mode = UIDS_ONLY;
  if (ship_gid >= 0) {
    struct stat st;
    if (stat(path.c_str(), &st)) {
      error = "cannot stat " + path + ": " + std::strerror(errno);
      return false;
    }
    if (st.st_gid != (gid_t)ship_gid && chown(path.c_str(), (uid_t)-1, (gid_t)ship_gid)) {
      // Owner may give a directory to a group it is a member of; a daemon started without the group cannot make
      // the state root listable by the store, so fail the start loudly instead of leaving the store blind.
      error = "cannot give " + path + " to the ship group (is the daemon user in the configured ship-group? usermod -aG GROUP sproutd): " + std::strerror(errno);
      return false;
    }
    mode = UIDS_AND_SHIPPER;
  }
  if (chmod(path.c_str(), mode)) {
    error = "cannot chmod " + path + ": " + std::strerror(errno);
    return false;
  }
  return true;
}

}  // namespace stateroot
