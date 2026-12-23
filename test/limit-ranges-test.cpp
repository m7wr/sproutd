// The limit ranges `sproutd serve` and the daemon share (src/limit-ranges.h): --cpu-ms 10 to 600000, --wall-ms 100 to 600000, --memory-mb 8 to 4096. A value one below
// and one above each range is refused with a message that names the flag, the value given and the range; the two ends are accepted. Portable C++:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/limit-ranges-test test/limit-ranges-test.cpp && /tmp/limit-ranges-test
#include "../src/limit-ranges.h"
#include <cstdio>
#include <string>

static int failures=0;
static void check(bool ok,const char* what){if(!ok){failures++;printf("FAIL %s\n",what);}}

// What `sproutd serve FLAG VALUE` does with the flag: the same call serve_main makes (its `value` lambda).
static bool serve_option(const char* flag,const char* given,const LimitRange& r,long& out,std::string& error){
  return parse_option_number(flag,given,r.lo,r.hi,out,error);
}
static bool has(const std::string& text,const std::string& part){return text.find(part)!=std::string::npos;}

static void one_flag(const char* flag,const LimitRange& r,long lo,long hi){
  std::string label=std::string(flag)+" ";
  long v=-1;std::string error;
  check(r.lo==lo && r.hi==hi,(label+"has the daemon's range").c_str());
  check(serve_option(flag,std::to_string(lo).c_str(),r,v,error) && v==lo && error.empty(),(label+"takes the lower end").c_str());
  check(serve_option(flag,std::to_string(hi).c_str(),r,v,error) && v==hi && error.empty(),(label+"takes the upper end").c_str());
  check(limit_in_range(r,lo) && limit_in_range(r,hi) && !limit_in_range(r,lo-1) && !limit_in_range(r,hi+1),(label+"the daemon's check agrees at both ends").c_str());

  v=-1;
  const std::string below=std::to_string(lo-1),above=std::to_string(hi+1);
  const std::string range="from "+std::to_string(lo)+" to "+std::to_string(hi);
  error.clear();
  check(!serve_option(flag,below.c_str(),r,v,error) && v==-1,(label+"refuses one below the range and leaves the value alone").c_str());
  check(has(error,flag) && has(error,"\""+below+"\"") && has(error,range),(label+"message for a low value names the flag, the value and the range").c_str());
  error.clear();
  check(!serve_option(flag,above.c_str(),r,v,error) && v==-1,(label+"refuses one above the range").c_str());
  check(has(error,flag) && has(error,"\""+above+"\"") && has(error,range),(label+"message for a high value names the flag, the value and the range").c_str());
  error.clear();
  check(!serve_option(flag,"0",r,v,error) && !serve_option(flag,"-5",r,v,error) && !serve_option(flag,"99999999999999999999",r,v,error),(label+"refuses zero, a negative and an overflow").c_str());
  check(!serve_option(flag,"",r,v,error) && !serve_option(flag,"12abc",r,v,error) && !serve_option(flag,"abc",r,v,error) && !serve_option(flag,"1.5",r,v,error),(label+"refuses text that is not a whole number").c_str());
  error.clear();
  check(!serve_option(flag,nullptr,r,v,error) && has(error,flag) && has(error,range) && has(error,"no value"),(label+"message for a missing value names the flag and the range").c_str());
}

int main(){
  one_flag("--cpu-ms",LIMIT_CPU_MS,10,600000);
  one_flag("--wall-ms",LIMIT_WALL_MS,100,600000);
  one_flag("--memory-mb",LIMIT_MEMORY_MB,8,4096);

  // The values the old serve ranges let through (1 to 600000, 1 to 3600000, 1 to 65536) and the daemon refused at its start.
  long v=-1;std::string error;
  check(!serve_option("--cpu-ms","1",LIMIT_CPU_MS,v,error) && !serve_option("--cpu-ms","9",LIMIT_CPU_MS,v,error),"--cpu-ms 1 to 9 is refused");
  check(!serve_option("--wall-ms","3600000",LIMIT_WALL_MS,v,error) && !serve_option("--wall-ms","99",LIMIT_WALL_MS,v,error),"--wall-ms 99 and 3600000 are refused");
  check(!serve_option("--memory-mb","65536",LIMIT_MEMORY_MB,v,error) && !serve_option("--memory-mb","7",LIMIT_MEMORY_MB,v,error),"--memory-mb 7 and 65536 are refused");

  // The daemon's usage line for the limits command is built from the same ranges.
  check(limit_range_text(LIMIT_CPU_MS)=="10-600000" && limit_range_text(LIMIT_WALL_MS)=="100-600000" && limit_range_text(LIMIT_MEMORY_MB)=="8-4096","the usage text of the limits command");

  // The shared number reader is the one the other numeric options use: the flag, the value and the range in the message there too.
  error.clear();
  check(!parse_option_number("--shutdown-delay-ms","999999",0,120000,v,error) && error=="--shutdown-delay-ms needs a number from 0 to 120000, got \"999999\"","another option's message");

  if(failures){printf("%d failed\n",failures);return 1;}
  printf("ok\n");return 0;
}
