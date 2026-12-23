// Strict base-10 unsigned 64-bit integer parsing for protocol notes and config values.
// Header-only and free of everything else in native-host.cpp so test/strict-number-test.cpp can compile it alone.
#pragma once
#include <cerrno>
#include <cstdint>
#include <cstdlib>
#include <limits>
#include <string>
#include <string_view>

// Parse the whole of `text` as a base-10 uint64_t: non-empty, starts with an ASCII digit (no sign or leading space),
// no embedded NUL or trailing characters, and in range (errno stays 0). Leaves `out` unchanged on failure.
static inline bool parse_strict_u64(std::string_view text,uint64_t& out){
  if(text.empty())return false;
  if(text[0]<'0' || text[0]>'9')return false;
  if(text.find('\0')!=std::string_view::npos)return false;
  const std::string buf(text.data(),text.size());
  errno=0;
  char* end=nullptr;
  const unsigned long long v=std::strtoull(buf.c_str(),&end,10);
  if(errno!=0 || end!=buf.c_str()+buf.size())return false;
  if constexpr(std::numeric_limits<unsigned long long>::max()>std::numeric_limits<uint64_t>::max()){
    if(v>std::numeric_limits<uint64_t>::max())return false;
  }
  out=static_cast<uint64_t>(v);
  return true;
}
