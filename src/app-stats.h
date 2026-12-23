// Per-app counters (plan 019 phase 2): what the frontend counts as a request ends, a worker starts or stops, and a trigger runs.
//
// Always on: unlike tail events (built on demand, so an untailed daemon pays nothing) these are a few increments of fixed-size
// integers on the request path: no allocation, no string, no lock (the frontend is one thread). They are cumulative since the
// daemon started; `stats` reports them with an epoch that changes on every start, and the host agent turns them into deltas.
//
// The order of every array below is a contract with the agent and the Cloud (docs/telemetry.md): add at the end, never reorder.
// Aggregates only: no URL, header, address or body is counted, and an exception event carries a message cut to MESSAGE_MAX bytes.
#pragma once
#include <cstdint>
#include <cstring>
#include <deque>
#include <memory>
#include <string>

namespace appstats {

constexpr int STATUS=6;     // [no status, 1xx, 2xx, 3xx, 4xx, 5xx]; "no status" is a client that left before an answer
constexpr int OUTCOMES=9;   // [ok, exception, exceededCpu, exceededWallTime, canceled, rateLimited, suspended, unavailable, queueFull]
constexpr int BUCKETS=15;   // upper bounds 0.5, 1, 2, 5, 10, 25, 50, 100, 250, 500 ms, 1, 2.5, 5, 10 s, and everything above
constexpr int TRIG=4;       // [scheduled ok, scheduled failed, other ok, other failed] (queue deliveries, alarms, due work)
constexpr int RING=20;
constexpr size_t MESSAGE_MAX=200;

// A value at or under the bound is in that bucket.
inline int bucket(uint64_t us){
  static constexpr uint64_t bounds[BUCKETS-1]={500,1000,2000,5000,10000,25000,50000,100000,250000,500000,1000000,2500000,5000000,10000000};
  int i=0;while(i<BUCKETS-1 && us>bounds[i])i++;
  return i;
}
inline int outcome_index(const char* o){
  if(!o)return 7;
  switch(o[0]){  // the names are string literals: one switch on the first letter, then an exact compare
    case 'o':return !strcmp(o,"ok")?0:7;
    case 'e':return !strcmp(o,"exception")?1:!strcmp(o,"exceededCpu")?2:!strcmp(o,"exceededWallTime")?3:7;
    case 'c':return !strcmp(o,"canceled")?4:7;
    case 'r':return !strcmp(o,"rateLimited")?5:7;
    case 's':return !strcmp(o,"suspended")?6:7;
    case 'q':return !strcmp(o,"queueFull")?8:7;
    default:return 7;  // unavailable, and anything this version does not name
  }
}
inline int status_class(int status){return status>=100 && status<=599?status/100:0;}

struct Counters {
  uint64_t req=0,st[STATUS]={},out[OUTCOMES]={},dur[BUCKETS]={},dur_us=0,trig[TRIG]={};
  uint64_t wakes=0,sleeps=0,wake[BUCKETS]={},wake_us=0,cpu_us=0,oom=0,crashes=0;
  // The CPU time of each request the runtime stamped one on (x-sb-cpu-ms), in the same buckets as `dur` and its sum in microseconds; a request with no stamp is in neither.
  uint64_t rcpu[BUCKETS]={},rcpu_us=0;
  // One request answered (or refused, or abandoned by its client): the cost of this on the hot path is the whole cost of the feature.
  void request(int status,const char* outcome,uint64_t us,long long cpu_us=-1){
    req++;st[status_class(status)]++;out[outcome_index(outcome)]++;dur[bucket(us)]++;dur_us+=us;
    if(cpu_us>=0){rcpu[bucket((uint64_t)cpu_us)]++;rcpu_us+=(uint64_t)cpu_us;}
  }
  void trigger(bool scheduled,bool ok){trig[(scheduled?0:2)+(ok?0:1)]++;}
  void woke(uint64_t us){wakes++;wake[bucket(us)]++;wake_us+=us;}
};

struct Event {
  uint64_t seq=0;long long at_ms=0;int status=0;double ms=0;std::string outcome,message;
};
// The last RING exceptions and trigger runs of an app. Allocated on the first event, so an app that never fails costs only a null pointer.
struct Rings {
  std::deque<Event> exc,trig;uint64_t exc_seq=0,trig_seq=0;
  static void push(std::deque<Event>& ring,uint64_t& seq,Event e){
    e.seq=++seq;if(e.message.size()>MESSAGE_MAX)e.message.resize(MESSAGE_MAX);
    ring.push_back(std::move(e));if(ring.size()>(size_t)RING)ring.pop_front();
  }
};

struct AppStats {
  Counters c;
  std::unique_ptr<Rings> rings;
  Rings& ring(){if(!rings)rings=std::make_unique<Rings>();return *rings;}
  // Memory of the worker's cgroup at the last sample (a gauge): current and the worker's peak, in bytes.
  uint64_t mem_cur=0,mem_peak=0;
  // Bumped with the daemon-wide revision on every change, so `stats * SINCE` can skip what has not moved (an idle app costs nothing).
  uint64_t rev=0;
};

inline void append_numbers(std::string& out,const uint64_t* v,int n){
  out+='[';
  for(int i=0;i<n;i++){if(i)out+=',';out+=std::to_string(v[i]);}
  out+=']';
}
// {"req":N,"st":[...],...}: every counter, cumulative.
inline std::string counters_json(const Counters& c){
  std::string o="{\"req\":"+std::to_string(c.req)+",\"st\":";
  append_numbers(o,c.st,STATUS);o+=",\"out\":";append_numbers(o,c.out,OUTCOMES);o+=",\"dur\":";append_numbers(o,c.dur,BUCKETS);
  o+=",\"dur_us\":"+std::to_string(c.dur_us)+",\"trig\":";append_numbers(o,c.trig,TRIG);
  o+=",\"wakes\":"+std::to_string(c.wakes)+",\"sleeps\":"+std::to_string(c.sleeps)+",\"wake\":";append_numbers(o,c.wake,BUCKETS);
  o+=",\"wake_us\":"+std::to_string(c.wake_us)+",\"cpu_us\":"+std::to_string(c.cpu_us)+",\"oom\":"+std::to_string(c.oom)+",\"crashes\":"+std::to_string(c.crashes)+",\"rcpu\":";
  append_numbers(o,c.rcpu,BUCKETS);o+=",\"rcpu_us\":"+std::to_string(c.rcpu_us)+"}";
  return o;
}
// [{"seq":N,"at":ms,"status":S,"outcome":"...","ms":X,"msg":"..."},...]; `esc` turns text into a quoted JSON string.
template<class Esc> std::string events_json(const std::deque<Event>& ring,Esc esc){
  std::string o="[";bool first=true;
  for(const auto& e:ring){
    if(!first)o+=',';
    first=false;
    char ms[32];snprintf(ms,sizeof(ms),"%.1f",e.ms);
    o+="{\"seq\":"+std::to_string(e.seq)+",\"at\":"+std::to_string(e.at_ms)+",\"status\":"+std::to_string(e.status)+",\"outcome\":"+esc(e.outcome)+",\"ms\":"+ms+",\"msg\":"+esc(e.message)+"}";
  }
  return o+"]";
}

}  // namespace appstats
