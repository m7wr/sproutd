// Strict base-10 unsigned 64-bit integer parsing (src/strict-number.h). Portable, no dependencies:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/strict-number-test test/strict-number-test.cpp && /tmp/strict-number-test
#include "../src/strict-number.h"
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <limits>
#include <string>
#include <string_view>

static int failures=0;
static void check(bool ok,const char* what,const std::string& detail=""){
  if(!ok){failures++;printf("FAIL %s %s\n",what,detail.c_str());}
}

int main(){
  struct Good{std::string_view text;uint64_t want;};
  const Good good[]={
    {"0",0},
    {"1",1},
    {"42",42},
    {"007",7},
    {"1234567890123456789",1234567890123456789ULL},
    {"18446744073709551615",std::numeric_limits<uint64_t>::max()},
  };
  for(const Good& c:good){
    uint64_t got=999;
    errno=ERANGE;  // pre-existing errno must not poison a valid parse
    const bool ok=parse_strict_u64(c.text,got);
    check(ok && got==c.want,"good",std::string(c.text)+" got "+std::to_string(got)+" want "+std::to_string(c.want));
  }

  struct Bad{const char* name;std::string_view text;};
  const Bad bad[]={
    {"empty",""},
    {"negative","-1"},
    {"negative zero","-0"},
    {"plus sign","+1"},
    {"leading space"," 1"},
    {"leading tab","\t1"},
    {"trailing space","1 "},
    {"trailing newline","1\n"},
    {"trailing junk","123abc"},
    {"hex prefix","0x10"},
    {"decimal","1.5"},
    {"letters","abc"},
    {"overflow max+1","18446744073709551616"},
    {"overflow huge","99999999999999999999999999999"},
    {"embedded nul middle",std::string_view("12\0" "x",4)},
    {"embedded nul digits",std::string_view("12\0" "34",5)},
    {"embedded nul trailing",std::string_view("12\0",3)},
    {"only nul",std::string_view("\0",1)},
  };
  for(const Bad& c:bad){
    uint64_t got=777;
    const bool ok=parse_strict_u64(c.text,got);
    check(!ok && got==777,"bad",std::string(c.name)+" ok="+std::to_string(ok)+" got="+std::to_string(got));
  }

  if(!failures)printf("ok\n");
  return failures?1:0;
}
