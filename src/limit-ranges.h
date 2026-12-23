// The per-app limit ranges the daemon accepts (`limits ID cpu-ms N wall-ms N memory-mb N` on the admin socket and in the config file), in one place.
// The daemon's limits parser (parse_limits in src/native-host.cpp) and the options of `sproutd serve` (--cpu-ms, --wall-ms, --memory-mb, src/sproutd-serve.h)
// both read these, so a value serve takes at the command line is a value the daemon takes, and one it refuses is refused there with the range in the message
// instead of stopping the daemon at its start.
// Header-only and free of everything else, so test/limit-ranges-test.cpp can compile it alone:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/limit-ranges-test test/limit-ranges-test.cpp && /tmp/limit-ranges-test
#pragma once
#include <cstdlib>
#include <string>

struct LimitRange { long lo, hi; };  // both ends are accepted

inline constexpr LimitRange LIMIT_CPU_MS{10, 600000};
inline constexpr LimitRange LIMIT_WALL_MS{100, 600000};
inline constexpr LimitRange LIMIT_MEMORY_MB{8, 4096};

inline constexpr bool limit_in_range(const LimitRange& r, long v) { return v >= r.lo && v <= r.hi; }

// "10-600000", the shape of the daemon's usage line for the limits command.
inline std::string limit_range_text(const LimitRange& r) { return std::to_string(r.lo) + "-" + std::to_string(r.hi); }

// A whole number in lo..hi: the whole text, no trailing characters.
inline bool parse_number(const char* text, long lo, long hi, long& out) {
  char* end = nullptr;
  const long v = strtol(text, &end, 10);
  if (!text[0] || *end || v < lo || v > hi) return false;
  out = v;
  return true;
}

// One numeric option of `sproutd serve`: `given` is the text after the flag, or null when the flag was last. False with the message in `error`, which names
// the flag, the value given and the accepted range.
inline bool parse_option_number(const std::string& flag, const char* given, long lo, long hi, long& out, std::string& error) {
  if (given && parse_number(given, lo, hi, out)) return true;
  error = flag + " needs a number from " + std::to_string(lo) + " to " + std::to_string(hi) + ", got " + (given ? "\"" + std::string(given) + "\"" : std::string("no value"));
  return false;
}
