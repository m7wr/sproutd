// The outbound connection rules of src/egress-limit.h (A3, design 039): the port rule, the host's own addresses, the per-app rate and
// the cap on connections in setup. Portable, no dependencies:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/egress-limit-test test/egress-limit-test.cpp && /tmp/egress-limit-test
#include "../src/egress-limit.h"
#include <cstdio>
#include <set>

static int failures=0;
static void check(bool ok,const char* what,const std::string& detail=""){
  if(!ok){failures++;printf("FAIL %s %s\n",what,detail.c_str());}
}
using namespace egresslimit;

int main(){
  // Cloudflare's port rule: 25 only.
  for(int p:{1,22,80,443,465,587,2525,3306,5432,6379,8080,27017,65535})check(!port_refused(p),"port allowed",std::to_string(p));
  check(port_refused(25),"port 25 refused");
  check(own_port_open(80) && own_port_open(443) && !own_port_open(22) && !own_port_open(25) && !own_port_open(5432) && !own_port_open(8080),"own address: only 80 and 443");
  {
    const std::string seen="fetch() refused: 10.99.0.2 resolves to 10.99.0.2, a private or reserved address (10.0.0.0/8). An operator can allow it with SB_EGRESS_ALLOW=10.99.0.2";
    const std::string said=operator_hint(seen);
    check(said.find("SB_EGRESS_ALLOW")==std::string::npos && said.find("'egress-allow 10.99.0.2'")!=std::string::npos && said.find("serve.conf.d")!=std::string::npos && said.rfind("fetch() refused: 10.99.0.2 resolves to 10.99.0.2, a private or reserved address (10.0.0.0/8).",0)==0,"the private-address hint names the config line, not the variable",said);
    check(operator_hint(refusal_port(25))==refusal_port(25) && operator_hint("could not connect to 127.0.0.1")=="could not connect to 127.0.0.1" && operator_hint("x An operator can allow it with SB_EGRESS_ALLOW=")=="x An operator can allow it with SB_EGRESS_ALLOW=","a text without the hint (or with an odd one) is left as it is");
    check(said.size()<500,"the hint keeps the text inside the 500 bytes the answer allows",std::to_string(said.size()));
  }
  check(refusal_port(25).find("port 25")!=std::string::npos && refusal_port(25).find("HTTP email API")!=std::string::npos,"the port message says what to do");

  // The bucket: a burst of 200, then 50 a second.
  {
    Bucket b;int ok=0;
    for(int i=0;i<300;i++)if(b.take(10.0))ok++;
    check(ok==200,"burst of 200 at one instant",std::to_string(ok));
    check(!b.take(10.0),"empty bucket refuses");
    check(!b.take(10.0+0.01),"half a token is not enough");
    check(b.take(10.0+0.03),"a token back after 30 ms (0.5 kept, 1.0 earned)");
    ok=0;for(int i=0;i<100;i++)if(b.take(11.0))ok++;
    check(ok>=48 && ok<=50,"about a second later 50 more (the 0.97 s since the last take)",std::to_string(ok));
    ok=0;for(int i=0;i<500;i++)if(b.take(100.0))ok++;
    check(ok==200,"a long pause refills to the burst, not beyond",std::to_string(ok));
    // A steady 50 a second never trips it.
    Bucket steady;int refused=0;for(int i=0;i<5000;i++)if(!steady.take(i/50.0))refused++;
    check(refused==0,"a steady 50 a second passes",std::to_string(refused));
    // 100 a second drains the burst in about 4 s, then holds the rate to 50.
    Bucket fast;int passed=0;for(int i=0;i<1000;i++)if(fast.take(i/100.0))passed++;
    check(passed>=690 && passed<=710,"100 a second for 10 s: burst, then 50 a second (about 700)",std::to_string(passed));
    // A bucket of one app is not another's.
    Bucket a,c;for(int i=0;i<200;i++)a.take(1.0);
    check(!a.take(1.0) && c.take(1.0),"buckets are per app");
  }

  // Connections in setup: at most six at once, freed on leave.
  {
    Meter m;int in=0;
    for(int i=0;i<10;i++)if(m.enter())in++;
    check(in==6 && m.setup==6,"six in setup",std::to_string(in));
    m.leave();check(m.enter() && !m.enter(),"one slot back after a leave");
    Meter other;check(other.enter(),"another app's setup is its own");
  }
  {
    Meter m;m.note(m.connected);m.note(m.refused);m.note(m.refused);m.note(m.rate_limited);
    check(m.json()=="{\"conn\":1,\"refused\":2,\"rate\":1,\"busy\":0,\"failed\":0}","counters as JSON",m.json());
    check(m.changed && dirty.exchange(false),"a count marks the meter and the daemon-wide flag");
  }

  // The host's log line for a refused outbound connection: the rule, the destination, what to change; at most one a minute for each app and rule.
  {
    const std::string priv=operator_hint("fetch() refused: 10.99.0.2 resolves to 10.99.0.2, a private or reserved address (10.0.0.0/8). An operator can allow it with SB_EGRESS_ALLOW=10.99.0.2");
    const std::string line=refusal_log("shop","10.99.0.2",5432,Rule::Private,priv,0);
    check(line.rfind("egress: app shop: outbound connection to 10.99.0.2:5432 refused by the private-address rule: ",0)==0 && line.find("'egress-allow 10.99.0.2'")!=std::string::npos
      && line.find("SB_EGRESS_ALLOW")==std::string::npos && line.find("fetch() refused")==std::string::npos && line.find('\n')==std::string::npos,"the private-address line names the app, the destination, the rule and the config line",line);
    const std::string smtp=refusal_log("shop","mail.example",25,Rule::Smtp,refusal_port(25),0);
    check(smtp.find("port-25 rule")!=std::string::npos && smtp.find("HTTP email API")!=std::string::npos && smtp.find("'egress-allow ADDRESS'")!=std::string::npos,"the port 25 line says what to do",smtp);
    const std::string own=refusal_log("shop","example.com",5432,Rule::Own,refusal_own("example.com","203.0.113.7",5432),0);
    check(own.find("own-address rule")!=std::string::npos && own.find("203.0.113.7")!=std::string::npos && own.find("'egress-allow ADDRESS'")!=std::string::npos && own.find("'egress-deny'")!=std::string::npos,"the own-address line names the address and the config line",own);
    for(Rule r:{Rule::Rate,Rule::Setup,Rule::Pool}){
      const std::string fixed=refusal_log("shop","example.com",443,r,refusal_rate(),0);
      check(fixed.find(std::string(rule_name(r))+" rule")!=std::string::npos && fixed.find("no config word")!=std::string::npos && fixed.find("egress-allow")==std::string::npos,"a fixed limit says there is no config word",fixed);
    }
    check(refusal_log("a","h",1,Rule::Smtp,"fetch() refused: x\ny",0).find('\n')==std::string::npos,"a newline in the text does not make a second line");
    check(refusal_log("a","h",1,Rule::OwnUnknown,refusal_own_unknown(5432),0).find("Retry shortly")!=std::string::npos,"the unknown-own-addresses line says to retry");
    check(refusal_log("a","h",1,Rule::Rate,refusal_rate(),7).find("(7 more refused since the last line)")!=std::string::npos && refusal_log("a","h",1,Rule::Rate,refusal_rate(),0).find("more refused")==std::string::npos,"a count appears only when lines were held back");
    std::set<std::string> names;for(int r=0;r<RULES;r++)names.insert(rule_name((Rule)r));
    check((int)names.size()==RULES && !names.count("unknown"),"every rule has its own name");

    RefusalLog log;uint64_t more=99;
    check(log.due(Rule::Rate,100.0,more) && more==0,"the first refusal of a rule writes a line");
    for(int i=0;i<5;i++)check(!log.due(Rule::Rate,101.0+i,more),"a repeat inside a minute writes nothing");
    check(log.due(Rule::Smtp,102.0,more) && more==0,"another rule of the same app has its own line");
    check(!log.due(Rule::Rate,159.9,more) && log.due(Rule::Rate,160.0,more) && more==6,"a minute later one line, counting the six held back",std::to_string(more));
    check(log.due(Rule::Rate,300.0,more) && more==0 && !log.due(Rule::Rate,300.5,more),"the count starts again after a line");
    Meter a,b;uint64_t ma=0,mb=0;
    check(a.refusals.due(Rule::Rate,1.0,ma) && !a.refusals.due(Rule::Rate,2.0,ma) && b.refusals.due(Rule::Rate,2.0,mb),"the limit is per app");
  }

  // Own addresses: v4, v6, and a v4 written as IPv4-mapped IPv6.
  {
    std::vector<Address> own;
    const unsigned char v4[4]={203,0,113,7};own.push_back(normalize(v4,4));
    const unsigned char v6[16]={0x20,0x01,0x0d,0xb8,0,0,0,0,0,0,0,0,0,0,0,0x42};own.push_back(normalize(v6,16));
    const unsigned char same4[4]={203,0,113,7},other4[4]={203,0,113,8};
    const unsigned char mapped[16]={0,0,0,0,0,0,0,0,0,0,0xff,0xff,203,0,113,7},mapped_other[16]={0,0,0,0,0,0,0,0,0,0,0xff,0xff,203,0,113,9};
    const unsigned char other6[16]={0x20,0x01,0x0d,0xb8,0,0,0,0,0,0,0,0,0,0,0,0x43};
    check(is_own(own,same4,4),"own v4");
    check(!is_own(own,other4,4),"another v4 is not");
    check(is_own(own,v6,16),"own v6");
    check(!is_own(own,other6,16),"another v6 is not");
    check(is_own(own,mapped,16),"own v4 as an IPv4-mapped address");
    check(!is_own(own,mapped_other,16),"another v4, mapped, is not");
    check(!is_own({},same4,4),"no addresses known: nothing is own");
    check(!is_own(own,same4,5),"a bad length is not");
  }
  // The other forms of an IPv4 address (the ones sb_egress_blocked unwraps): NAT64 64:ff9b::/96 and 6to4 2002::/16 name the same host.
  {
    std::vector<Address> own;const unsigned char v4[4]={203,0,113,7};own.push_back(normalize(v4,4));
    const unsigned char nat64[16]={0,0x64,0xff,0x9b,0,0,0,0,0,0,0,0,203,0,113,7},nat64_other[16]={0,0x64,0xff,0x9b,0,0,0,0,0,0,0,0,203,0,113,8};
    const unsigned char sixto4[16]={0x20,0x02,203,0,113,7,0,1,0,0,0,0,0,0,0,1},sixto4_other[16]={0x20,0x02,203,0,113,8,0,1,0,0,0,0,0,0,0,1};
    check(is_own(own,nat64,16),"own v4 as NAT64");
    check(!is_own(own,nat64_other,16),"another v4 as NAT64 is not");
    check(is_own(own,sixto4,16),"own v4 as 6to4");
    check(!is_own(own,sixto4_other,16),"another v4 as 6to4 is not");
    check(normalize(nat64,16).length==4 && normalize(sixto4,16).length==4,"both normalize to 4 bytes");
  }
  // The operator's list (config egress-deny): addresses and CIDR ranges, v4 and v6, a mapped form is the v4 range.
  {
    std::vector<Net> nets;std::string bad;
    check(parse_nets("198.51.100.9,203.0.113.0/24,2001:db8:1::/48,::ffff:192.0.2.5",nets,bad) && nets.size()==4,"list parses",bad);
    auto in=[&](const char* text){unsigned char raw[16]={};int len=inet_pton(AF_INET,text,raw)==1?4:inet_pton(AF_INET6,text,raw)==1?16:0;return in_nets(nets,raw,len);};
    check(in("198.51.100.9") && !in("198.51.100.10"),"a single address");
    check(in("203.0.113.0") && in("203.0.113.255") && !in("203.0.114.0"),"a /24");
    check(in("2001:db8:1::5") && in("2001:db8:1:ffff::1") && !in("2001:db8:2::1"),"a v6 /48");
    check(in("192.0.2.5") && in("::ffff:192.0.2.5") && !in("192.0.2.6"),"a mapped entry is its v4 address, matched either way");
    check(in("64:ff9b::198.51.100.9") && in("2002:c633:6409::1"),"a NAT64 or 6to4 destination matches the v4 entry");
    check(!in("8.8.8.8") && !in("2606:4700::1"),"others are not");
    check(parse_nets("",nets,bad) && nets.empty(),"an empty list is no entries");
    for(const char* b:{"nonsense","10.0.0.0/33","10.0.0.0/","2001:db8::/129","10.0.0.0/x","::ffff:10.0.0.0/64","1.2.3"})check(!parse_nets(b,nets,bad) && !bad.empty(),"a bad entry is refused",b);
    check(parse_nets("10.0.0.0/0",nets,bad) && in("8.8.8.8"),"/0 is everything (the operator's call)");
    check(parse_nets("64:ff9b::198.51.100.9,64:ff9b::203.0.113.0/120,2002:c000:0205::,2002:cb00:7100::/40",nets,bad) && nets.size()==4,"NAT64 and 6to4 deny entries parse",bad);
    check(in("198.51.100.9") && in("64:ff9b::198.51.100.9") && !in("198.51.100.10"),"a NAT64 entry is its v4 address, matched either way");
    check(in("203.0.113.42") && in("64:ff9b::203.0.113.42") && !in("203.0.114.1"),"a NAT64 CIDR entry matches the v4 range");
    check(in("192.0.2.5") && in("2002:c000:0205::1") && !in("192.0.2.6"),"a 6to4 entry is its v4 address, matched either way");
    check(in("203.0.113.9") && in("2002:cb00:7109::1") && !in("203.0.114.9"),"a 6to4 CIDR entry matches the v4 range");
    for(const char* b:{"64:ff9b::/64","2002::/8"})check(!parse_nets(b,nets,bad) && !bad.empty(),"a prefix shorter than the embedded v4 prefix is refused",b);
  }
  if(failures){printf("%d failed\n",failures);return 1;}
  printf("ok\n");return 0;
}
