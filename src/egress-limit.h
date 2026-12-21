// What a worker's outbound connections may do (A3, design 039), on top of the address table in egress-policy.h (private and
// reserved ranges). Cloudflare Workers TCP parity: every destination port is allowed except 25 (SMTP); the host's own public
// addresses are refused (except 80 and 443, below); an app opens connections at a limited rate, and only a few at a time are in
// setup. Counted per app, in `stats` (docs/telemetry.md). Portable and dependency-free, so test/egress-limit-test.cpp runs it anywhere.
//
// Why the host's own addresses keep ports 80 and 443: every platform name (*.sproutboat.app, the Cloud's own sites and API) resolves to
// this host, so an app fetching its own custom domain or another app by public name reaches it. Other ports of the host (sshd on 22,
// Postgres, anything an operator runs) are not reachable from an app.
//
// Why no byte count: after the handoff the bytes flow between the worker and the peer, so the frontend never sees them (it would need
// a relay, one extra copy per connection). The host's interface byte counters are the monitor for volume; here only connections are
// counted, exactly.
#pragma once
#include <arpa/inet.h>
#include <atomic>
#include <algorithm>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

namespace egresslimit {

constexpr double RATE=50,BURST=200;  // new connections a second per app, and how many at once
constexpr int SETUP_MAX=6;           // connections of one app in setup (name lookup, connect) at once: Workers' limit of six
constexpr int PORT_SMTP=25;
// Set when any Meter counter moved; the frontend's timer reads it and clears it.
inline std::atomic<bool> dirty{false};

// Cloudflare refuses the same port; mail goes through an HTTP API.
inline bool port_refused(int port){return port==PORT_SMTP;}
inline bool own_port_open(int port){return port==80 || port==443;}

// A token bucket refilled on use. Used from the frontend's one thread (it answers every ask), so it has no lock.
struct Bucket {
  double tokens=BURST,last=-1;
  // NOW in seconds on a monotonic clock. True, and one token spent, when a connection may start.
  bool take(double now,double rate=RATE,double burst=BURST){
    if(last<0)tokens=burst;
    else tokens=std::min(burst,tokens+(now-last)*rate);
    last=now;
    if(tokens<1)return false;
    tokens-=1;return true;
  }
};

// The rule that refused a connect(), for the host's log line (refusal_log below).
enum class Rule {Private,Smtp,Own,OwnUnknown,Rate,Setup,Pool};
constexpr int RULES=7;
inline const char* rule_name(Rule rule){
  switch(rule){
    case Rule::Private:return "private-address";
    case Rule::Smtp:return "port-25";
    case Rule::Own:return "own-address";
    case Rule::OwnUnknown:return "own-address-unknown";
    case Rule::Rate:return "rate";
    case Rule::Setup:return "setup";
    case Rule::Pool:return "pool";
  }
  return "unknown";
}

// One log line per app and rule at most every LOG_EVERY seconds: an app that retries a refused connect() in a loop writes one line a minute
// for that rule, with a count of the refusals it did not write. Called from the frontend's thread and from the connect threads.
constexpr double LOG_EVERY=60;
struct RefusalLog {
  std::mutex lock;
  bool seen[RULES]={};double last[RULES]={};uint64_t held[RULES]={};
  // True when a line is due for RULE at NOW (monotonic seconds); MORE is then how many refusals of that rule went unwritten since the last line.
  bool due(Rule rule,double now,uint64_t& more){
    const int i=(int)rule;
    std::lock_guard<std::mutex> guard(lock);
    if(seen[i] && now-last[i]<LOG_EVERY){held[i]++;return false;}
    seen[i]=true;last[i]=now;more=held[i];held[i]=0;
    return true;
  }
};

// What the frontend counts for one app: cumulative since the daemon started, written by the frontend's thread and by the connect
// threads, read by `stats`.
struct Meter {
  std::atomic<uint64_t> connected{0},refused{0},rate_limited{0},busy{0},failed{0};
  std::atomic<int> setup{0};
  std::atomic<bool> changed{false};
  Bucket bucket;  // the frontend's thread only
  RefusalLog refusals;  // which refusals the host has written a line for
  // One more connection in setup unless the app has SETUP_MAX of them already.
  bool enter(){
    int now=setup.fetch_add(1)+1;
    if(now>SETUP_MAX){setup.fetch_sub(1);return false;}
    return true;
  }
  void leave(){setup.fetch_sub(1);}
  void note(std::atomic<uint64_t>& counter){counter.fetch_add(1);changed=true;dirty=true;}
  std::string json() const {
    return "{\"conn\":"+std::to_string(connected.load())+",\"refused\":"+std::to_string(refused.load())+",\"rate\":"+std::to_string(rate_limited.load())
      +",\"busy\":"+std::to_string(busy.load())+",\"failed\":"+std::to_string(failed.load())+"}";
  }
};

// The host's own addresses (IPv4 as 4 bytes, IPv6 as 16). The forms that carry an IPv4 address are that IPv4 address, the same three
// forms sb_egress_blocked() (egress-policy.h) unwraps: IPv4-mapped ::ffff:0:0/96, NAT64 64:ff9b::/96 and 6to4 2002::/16.
struct Address {unsigned char bytes[16]={};int length=0;};
inline Address normalize(const unsigned char* a,int length){
  static const unsigned char mapped[12]={0,0,0,0,0,0,0,0,0,0,0xff,0xff};
  static const unsigned char nat64[12]={0,0x64,0xff,0x9b,0,0,0,0,0,0,0,0};
  Address out;
  if(length==16 && (!memcmp(a,mapped,12) || !memcmp(a,nat64,12))){memcpy(out.bytes,a+12,4);out.length=4;}
  else if(length==16 && a[0]==0x20 && a[1]==0x02){memcpy(out.bytes,a+2,4);out.length=4;}
  else if(length==4 || length==16){memcpy(out.bytes,a,(size_t)length);out.length=length;}
  return out;
}
inline bool is_own(const std::vector<Address>& own,const unsigned char* a,int length){
  Address x=normalize(a,length);
  if(!x.length)return false;
  for(const Address& o:own)if(o.length==x.length && !memcmp(o.bytes,x.bytes,(size_t)x.length))return true;
  return false;
}

// The operator's extra list (config `egress-deny`): addresses and CIDR ranges that count as this platform's own, for what the interfaces
// cannot show: the public address a NAT or load balancer forwards to this host (hairpin), and the other hosts of a fleet. Like an own address
// they are reachable on ports 80 and 443 only. An entry is "ADDRESS" or "ADDRESS/BITS"; a v6 form of an IPv4 address is that address.
struct Net {Address base;int bits=0;};
inline bool in_net(const Net& n,const Address& x){
  if(!x.length || x.length!=n.base.length)return false;
  const int whole=n.bits>>3,rem=n.bits&7;
  if(memcmp(n.base.bytes,x.bytes,(size_t)whole))return false;
  if(rem){const unsigned char m=(unsigned char)(0xff<<(8-rem));if((n.base.bytes[whole]&m)!=(x.bytes[whole]&m))return false;}
  return true;
}
// LIST is comma separated. On a bad entry returns false and says which in `bad`.
inline bool parse_nets(const std::string& list,std::vector<Net>& out,std::string& bad){
  out.clear();
  size_t at=0;
  while(at<=list.size()){
    size_t end=list.find(',',at);if(end==std::string::npos)end=list.size();
    std::string item=list.substr(at,end-at);at=end+1;
    while(!item.empty() && item.front()==' ')item.erase(0,1);
    while(!item.empty() && item.back()==' ')item.pop_back();
    if(item.empty())continue;
    std::string text=item;int bits=-1;
    const size_t slash=item.find('/');
    if(slash!=std::string::npos){
      text=item.substr(0,slash);const std::string tail=item.substr(slash+1);
      if(tail.empty() || tail.size()>3 || tail.find_first_not_of("0123456789")!=std::string::npos){bad=item;return false;}
      bits=atoi(tail.c_str());
    }
    unsigned char raw[16]={};int length=0;
    if(inet_pton(AF_INET,text.c_str(),raw)==1)length=4;else if(inet_pton(AF_INET6,text.c_str(),raw)==1)length=16;
    if(!length || bits>length*8){bad=item;return false;}
    Net n;
    static const unsigned char mapped[12]={0,0,0,0,0,0,0,0,0,0,0xff,0xff};
    static const unsigned char nat64[12]={0,0x64,0xff,0x9b,0,0,0,0,0,0,0,0};
    if(length==16 && (!memcmp(raw,mapped,12) || !memcmp(raw,nat64,12))){  // ::ffff:a.b.c.d[/n] or 64:ff9b::a.b.c.d[/n]: the IPv4 range
      if(bits>=0 && bits<96){bad=item;return false;}
      memcpy(n.base.bytes,raw+12,4);n.base.length=4;n.bits=bits<0?32:bits-96;
    }else if(length==16 && raw[0]==0x20 && raw[1]==0x02){  // 2002:AABB:CCDD::[/n]: 6to4 carries the IPv4 in bits 16..47
      if(bits>=0 && bits<16){bad=item;return false;}
      memcpy(n.base.bytes,raw+2,4);n.base.length=4;n.bits=bits<0?32:std::min(bits-16,32);
    }else{memcpy(n.base.bytes,raw,(size_t)length);n.base.length=length;n.bits=bits<0?length*8:bits;}
    out.push_back(n);
  }
  return true;
}
inline bool in_nets(const std::vector<Net>& nets,const unsigned char* a,int length){
  const Address x=normalize(a,length);
  for(const Net& n:nets)if(in_net(n,x))return true;
  return false;
}

// The refusal texts. fetch() reports them to the app as they are, so they say what to do.
inline std::string refusal_port(int port){
  return "fetch() refused: connecting to port "+std::to_string(port)+" (SMTP) is not allowed. Send email through an HTTP email API instead";
}
inline std::string refusal_own_unknown(int port){
  return "fetch() refused: this platform cannot list its own addresses right now, so only ports 80 and 443 are reachable, not "+std::to_string(port)+". Retry shortly";
}
inline std::string refusal_own(const std::string& host,const std::string& ip,int port){
  return "fetch() refused: "+host+" resolves to "+ip+", an address of this platform; only ports 80 and 443 can be reached there, not "+std::to_string(port);
}
// The runtime's text for a private address ends with a hint to set SB_EGRESS_ALLOW=ADDRESS. A daemon takes that from its config line `egress-allow` and
// sets the variable itself (an operator's own environment changes nothing, and `sproutd serve` writes its config again at every start), so the hint names the
// config line. A text without that hint comes back as it was.
inline std::string operator_hint(const std::string& text){
  static const char marker[]=" An operator can allow it with SB_EGRESS_ALLOW=";
  const size_t at=text.find(marker);
  if(at==std::string::npos)return text;
  const std::string list=text.substr(at+sizeof(marker)-1);
  if(list.empty() || list.find_first_of(" \n")!=std::string::npos)return text;
  return text.substr(0,at)+" An operator can allow it with the config line 'egress-allow "+list+"' (under sproutd serve, in a file in STATE/serve.conf.d/, then restart)";
}
// The host's log line for a refused outbound connection (what a worker's connect() or fetch() asks for; the frontend cannot tell them apart): the app, the destination as the app gave it (the frontend has checked its characters), the rule
// that refused, the reason the app was told (TEXT, without its "fetch() refused: " start) and what an operator can change. The app's request
// log line is not touched. No request data: only the destination, which the refusal text names too. MORE: refusals of this rule not written since the last line.
inline std::string refusal_log(const std::string& app,const std::string& host,int port,Rule rule,const std::string& text,uint64_t more){
  static const char start[]="fetch() refused: ";
  const std::string why=text.compare(0,sizeof(start)-1,start)==0?text.substr(sizeof(start)-1):text;
  std::string hint;
  if(rule==Rule::Smtp)hint=". An address on the config line 'egress-allow ADDRESS' skips this rule (under sproutd serve, in a file in STATE/serve.conf.d/, then restart)";
  else if(rule==Rule::Own)hint=". An address on the config line 'egress-allow ADDRESS' skips this rule (under sproutd serve, in a file in STATE/serve.conf.d/, then restart); the addresses that count as this platform's own come from this host's interfaces and the config line 'egress-deny'";
  else if(rule==Rule::Rate || rule==Rule::Setup || rule==Rule::Pool)hint=". This is a fixed limit of the daemon: there is no config word for it";
  std::string line="egress: app "+app+": outbound connection to "+host+":"+std::to_string(port)+" refused by the "+rule_name(rule)+" rule: "+why+hint
    +(more?" ("+std::to_string(more)+" more refused since the last line)":"");
  std::replace(line.begin(),line.end(),'\n',' ');  // as egress_answer does: one refusal is one line
  return line;
}
inline std::string refusal_rate(){
  return "fetch() refused: this app is opening connections too fast (at most "+std::to_string((int)RATE)+" a second, bursts of "+std::to_string((int)BURST)+"). Retry shortly";
}
inline std::string refusal_busy(){
  return "fetch() refused: too many of this app's connections are being set up at once (at most "+std::to_string(SETUP_MAX)+"). Wait for some to finish";
}

}  // namespace egresslimit
