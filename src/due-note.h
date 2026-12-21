// Parse the timestamp in a worker's `due T` or `next T` note (epoch ms, or -1 for nothing pending).
// Rejects empty text, trailing junk, NaN, infinity, negative values other than -1, and values past
// MAX_SAFE_INTEGER (which would also be undefined to cast to long long in the admin report).
// Header-only and free of everything else in native-host.cpp so test/due-note-test.cpp can compile it alone.
#pragma once
#include <cmath>
#include <cstdlib>

static constexpr double DUE_TIME_MAX=9007199254740991.0;  // 2^53 - 1 (JS MAX_SAFE_INTEGER; fits long long)

static inline bool parse_due_time(const char* text,double& out){
  if(!text || !*text)return false;
  char* end=nullptr;
  const double at=std::strtod(text,&end);
  if(!end || end==text || *end)return false;
  if(!std::isfinite(at))return false;
  if(at<0 && at!=-1)return false;
  if(at>DUE_TIME_MAX)return false;
  out=at==0?0.0:at;
  return true;
}
