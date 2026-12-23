// Parsing of worker `due T` and `next T` notes (src/due-note.h). Portable, no dependencies:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/due-note-test test/due-note-test.cpp && /tmp/due-note-test
#include "../src/due-note.h"
#include <cstdio>
#include <string>

static int failures=0;
static void check(bool ok,const char* what,const std::string& detail=""){
  if(!ok){failures++;printf("FAIL %s %s\n",what,detail.c_str());}
}

int main(){
  const char* bad[]={
    nullptr,
    "",
    "   ",
    "nan",
    "NaN",
    "-nan",
    "nan(1)",
    "inf",
    "+inf",
    "-inf",
    "infinity",
    "-INFINITY",
    "1e999",
    "-1e999",
    "1e20",
    "1e300",
    "9007199254740992",
    "9223372036854775808",
    "-2",
    "-0.5",
    "-1000",
    "-1e20",
    "abc",
    "1000ms",
    "1000 ",
    "1000\n",
  };
  for(const char* s:bad){
    double got=42.0;
    const bool ok=parse_due_time(s,got);
    check(!ok,"reject",s?s:"<null>");
    check(got==42.0,"unchanged on reject",s?s:"<null>");
  }

  struct Good{const char* text;double want;};
  const Good good[]={
    {"-1",-1.0},
    {"0",0.0},
    {"-0",0.0},
    {"1700000000000",1700000000000.0},
    {"1700000000000.5",1700000000000.5},
    {"9007199254740991",DUE_TIME_MAX},
  };
  for(const Good& c:good){
    double got=-99.0;
    const bool ok=parse_due_time(c.text,got);
    check(ok,"accept",c.text);
    check(got==c.want,"value",std::string(c.text)+" got "+std::to_string(got)+" want "+std::to_string(c.want));
    check(std::isfinite(got),"finite",c.text);
    if(got>=0){
      const long long as_ll=(long long)got;
      check(as_ll>=0,"long long cast",c.text);
    }
  }

  if(!failures)printf("ok\n");
  return failures?1:0;
}
