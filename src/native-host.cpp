#define _GNU_SOURCE
#include "App.h"
#include "internal/internal.h"
#include "native-host-abi.h"
#include "host-routes.h"
#include "app-stats.h"
#include "fork-guard.h"
#include "config-dropin.h"
#include "log-stamp.h"
#include "reply-rules.h"
#include "body-hold.h"
#include "parent-guard.h"
#include "isolation.h"
#include "gate-client.h"
#include "shard.h"
#include "app-copies.h"
#include "listen-probe.h"
#include "limit-ranges.h"
#include "app-ports.h"
#include "state-root.h"
// The quotas' shared maths is not in the open tree (it leaves with the quota helper); only the slot count is used here.
#if __has_include("quota-common.h")
#include "quota-common.h"
#endif
#include "sandbox-provider.h"
// The closed provider (the hardened isolation a Cloud host runs) is not in the open tree: a build that has it names its header with
// -DSPROUTD_PROVIDER_HEADER=<header> (build/a21/build-native-host.ts adds it when src/sandbox-hardened.h is present), and only then is it
// compiled in. Without it the daemon has the open provider alone (src/sandbox-open.h) and refuses `sandbox hardened`.
#ifdef SPROUTD_PROVIDER_HEADER
#include SPROUTD_PROVIDER_HEADER
#define SPROUTD_CLOSED_PROVIDER 1
#endif
// `quiet` in the config (`sproutd serve` writes it unless it was run with --verbose): the start notices that are not errors are not printed. Declared here
// because src/sandbox-open.h reads it too.
static bool startup_quiet=false;
#include "sandbox-open.h"
#include "sha256.h"
#include "sproutd-serve.h"
#include "assets-serve.h"
#include <dlfcn.h>
#include <dirent.h>
#include <linux/capability.h>
#include <linux/landlock.h>
#include <linux/sched.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <cstddef>
#include <fcntl.h>
#include <ftw.h>
#include <grp.h>
#include <poll.h>
#include <set>
#include <sched.h>
#include <signal.h>
#include <sys/fsuid.h>
#include <sys/prctl.h>
#include <sys/random.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <netdb.h>
#include <ifaddrs.h>
#include <netinet/in.h>
#include <algorithm>
#include <atomic>
#include <cctype>
#include <cerrno>
#include <cmath>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <condition_variable>
#include <chrono>
#include <unordered_map>
#include <vector>
#ifndef SYS_pidfd_open
#define SYS_pidfd_open 434
#endif

// Dynamic workers get a Landlock domain, a seccomp filter, egress only through the
// frontend, a per-request CPU/wall budget and, with --cgroup, a per-worker
// memory/pids cgroup; no automatic restart.
// ponytail: up to 8 calls in flight per app, a queue of at most MAX_QUEUED requests and 8 MiB. Process
// workers preserve independent compiler globals.
static constexpr size_t MAX_FRAME=2*1024*1024, MAX_QUEUE=8*1024*1024;
// Admission: an app holds at most MAX_QUEUED requests, queued and in flight
// together. 32 refused 1 to 13% of a 512-connection open-loop client's requests at rates its worker could serve,
// because a stall of 50 to 100 ms (a checkpoint, a collection) is 100 or more arrivals; each queued request costs
// about 1 KiB. A request that waited longer than MAX_QUEUE_WAIT seconds for the worker is refused too, instead of
// being served to a client that has given up (it would only add to the backlog behind it).
static constexpr size_t MAX_QUEUED=1024;
static constexpr double MAX_QUEUE_WAIT=0.5;
// Design 023, a redeploy: the loaded replacement waits for the old worker's work at most DEPLOY_DRAIN seconds (a request, a cron or
// queue delivery, an alarm; open streams had that grace before), and takes over early once DRAIN_QUEUE requests wait for it. At the
// swap what the old worker still has in flight is cut with a 503 (a trigger's schedule is its retry) and a line in the app's log;
// what waits in the queue goes to the new worker. 30 s is the request wall's default, so an ordinary request never meets the cap;
// 512 is half of MAX_QUEUED: at 100 requests a second a hold of more than 10 s used to fill the queue and refuse the rest.
static constexpr double DEPLOY_DRAIN=30;
static constexpr size_t DRAIN_QUEUE=MAX_QUEUED/2;
// B19: a worker frame with this id carries a streamed body's chunk, not a reply.
static constexpr uint32_t STREAM_FRAME=0xFFFFFFFFu;
// B19: a request body's bytes (frontend to worker), and a WebSocket message or close (both
// ways). Request ids stay below BODY_FRAME.
static constexpr uint32_t WS_FRAME=0xFFFFFFFEu, BODY_FRAME=0xFFFFFFFDu;
// Streamed request bodies (from compatibility date 2026-10-27, apps whose runtime turns them
// on): Cloudflare's 100 MB (100 MiB, as standalone sprouts), at most BODY_WINDOW unread in the
// worker before the client socket is paused, and BODY_HARD if the client keeps sending anyway.
// WebSockets: 32 MiB per received message (Cloudflare's limit; 1009 above it), WS_WINDOW
// unacknowledged before the client is paused, and a client already MAX_QUEUE behind is cut off.
// uSockets keeps reading a paused socket while each read fills its 512 KiB buffer, so a fast
// client overshoots the pause by up to the kernel's receive buffer: what is over the window
// waits in the frontend (BODY_HARD bounds it), never in the worker.
static constexpr size_t BODY_STREAM_MAX=100u<<20, BODY_WINDOW=1u<<20, BODY_HARD=16u<<20;
static constexpr size_t WS_MAX_MESSAGE=32u<<20, WS_WINDOW=1u<<20, MORE=0x10;
// S2: what the frontend holds for one worker's half-received WebSocket messages: that many sockets at once, and that many bytes in all.
static constexpr size_t WS_PARTIAL_MAX=256, WS_PARTIAL_BYTES=2*WS_MAX_MESSAGE;
// S2: the bytes a peer's socket gives the loop in one wake. The poll is level-triggered, so what is left is read on the next turn, after the other apps, the admin socket and the timer have had theirs.
static constexpr size_t READ_BUDGET=256*1024;
// Storage S3 (design 029), the acknowledgement gate. A worker whose runtime counts commits (the global `sb_commit_seq`) stamps every
// frame that leaves it with that counter (two numbers, low then high, at the end of a reply, a stream chunk and a WebSocket frame).
// The frontend holds such a frame until the store has confirmed the commits up to it are durable on two replicas (or in R2), then
// handles it as it always did. CONFIRM_MARK: a frame from the frontend with id 0 and this as its first number tells the worker the
// confirmed position (two numbers), which the runtime reads before an outgoing call and in storage.sync().
static constexpr uint32_t CONFIRM_MARK=0xFFFFFFFFu;
// Config `store-gate PATH`: the store process's gate socket. An app whose capture scope has the flag `gate` is held; without the line
// such a scope is refused at load (a gate that cannot be asked would hold nothing).
static std::string store_gate_path;
static double store_gate_fail=30;  // seconds a reply waits for the store; then it is answered 503 (design 029: the write fails after 30 s)
// Storage S4 (design 029 3.3), the read lease. Config `store-shards N`: the store replicates N shards (an app belongs to shard fnv1a(account)>>16 % N,
// the account being the 12-digit owner tag of its id, or the whole id without one: src/shard.h, the same function as the store's) and says per shard whether this host may serve storage calls now (`S shard 1|0`: it leads the shard, its claim is covered and
// its lease is valid). A request for an app with the gate flag whose shard is not served here is answered 503: a replaced leader serves nothing
// once its lease ran out, whatever its own clock says. Without the line, or while the store has not spoken (or is not there), nothing changes
// for N = 0 and gated apps wait (fail closed) for N > 0.
static long store_shards=0;
static unsigned long store_shard_of(const std::string& id){return shard::of(id,store_shards);}
// The fork server tells the frontend what a new worker's runtime does (SPROUT_FEATURE_*).
static uint32_t spawn_features=0;
static constexpr long MAX_APPS=4096;
#if __has_include("quota-common.h")
static_assert(MAX_APPS==quota::MAX_SLOTS,"sproutd-quota sets limits for every slot: keep quota::MAX_SLOTS in step with MAX_APPS");
#endif
static constexpr long PURGE_REQUEST=-(1l<<62);  // control value for admin purge (not a pid)
static constexpr long DATA_REQUEST=-(1l<<61);   // control value for admin data-exec (not a pid)
static constexpr pid_t DATA_BUSY=-2;            // the fork server's answer to data-exec at its cap (a pid is positive, -1 is failure)
// ponytail: fixed per-request budgets polled every 100 ms; per-tenant limits
// belong in deploy metadata once there is a control plane.
static constexpr double REQUEST_CPU=2, REQUEST_WALL=30;
static constexpr double ROLLING_CPU_FLOOR=1.0;  // seconds: the least the rolling CPU bucket holds
static constexpr long DEFAULT_APP_CPU_PERCENT=50;  // B7: with `cgroup on` and no `app-cpu-max`, half a core per app
static double now(clockid_t clock){timespec t{};clock_gettime(clock,&t);return t.tv_sec+t.tv_nsec/1e9;}
// The pid's CPU clock (what clock_getcpuclockid builds, minus its clock_getres validation syscall: clock_gettime fails by itself
// for a pid that is gone, and that reads as 0 as before).
static double cpu_of(pid_t pid){
  if(pid<=0)return 0;
  timespec t{};if(clock_gettime((clockid_t)(((~(unsigned)pid)<<3)|2),&t))return 0;
  return t.tv_sec+t.tv_nsec/1e9;
}
static double epoch_ms(){return std::floor(now(CLOCK_REALTIME)*1000);}
// Design 048, stage 1b: process copies of a busy app. One heap object made before main() (as OwnState below: a bare handful of statics moves the host's
// .bss and every worker then dirties one more page of it). Config `app-copies-max` 1 is off, and then nothing below is reached.
struct CopiesState{
  appcopies::Tuning tune;          // app_max 1: off
  long host_live=0;                // extra copies running or starting on this host
  appcopies::Rate rate;            // the host's spawn rate
  double memory=0,memory_at=0;     // the host's memory use (0..1), read at most every 250 ms
  int clock_mode=1;                // how the JS thread's CPU is read: 1 its per-thread clock, 2 /proc/PID/task/PID/schedstat, 0 the process's clock
  std::string root;                // the delegated cgroup, for the memory reading
  uint64_t refused[3]={0,0,0};     // host totals: spawns refused at the cap of the app, of the host, for memory
};
static CopiesState* copies_state=new CopiesState;
// The JS thread's own CPU: the worker's main thread is the process's first, whose tid is its pid. Its per-thread clock is readable only inside one
// process (EPERM across uids, measured 2026-11-29), so then, and for good, the run time /proc/PID/task/PID/schedstat keeps for that thread (world
// readable, nanoseconds); if that is not readable either, the process's clock, which also holds the fetch() pool's threads (the trigger then
// over-counts a worker whose TLS handshakes are busy, and a copy is spent that a lone JS thread did not need).
static double thread_cpu(pid_t pid){
  if(pid<=0)return 0;
  auto& mode=copies_state->clock_mode;
  if(mode==1){
    timespec t{};if(!clock_gettime((clockid_t)(((~(unsigned)pid)<<3)|6),&t))return t.tv_sec+t.tv_nsec/1e9;
    if(cpu_of(pid)<=0)return 0;  // the process is gone: no verdict on the clock
    mode=2;
  }
  if(mode==2){
    char buf[128];int fd=open(("/proc/"+std::to_string(pid)+"/task/"+std::to_string(pid)+"/schedstat").c_str(),O_RDONLY|O_CLOEXEC);
    if(fd>=0){const ssize_t n=read(fd,buf,sizeof(buf)-1);close(fd);if(n>0){buf[n]=0;return strtod(buf,nullptr)/1e9;}}
    if(cpu_of(pid)<=0)return 0;
    mode=0;
  }
  return cpu_of(pid);
}
// B22: a 5-field cron (minute hour day-of-month month day-of-week, UTC) by the rules the
// platform's broker and standalone executables apply (cronMatches in @sproutboat/wire):
// each field is a comma list of `*`, `*/N`, `A-B` or `N`, and every field must match.
// 1 matches, 0 does not, -1 is not an expression those rules accept (it never runs there).
static std::vector<std::string> split_on(const std::string& s,const char* separators){
  std::vector<std::string> out;size_t at=0;
  while((at=s.find_first_not_of(separators,at))!=std::string::npos){size_t end=s.find_first_of(separators,at);out.push_back(s.substr(at,end-at));at=end;}
  return out;
}
static bool cron_number(const std::string& s,long& v){
  if(s.empty() || s.size()>4)return false;for(char c:s)if(!isdigit((unsigned char)c))return false;
  v=strtol(s.c_str(),nullptr,10);return true;
}
static int cron_field(const std::string& spec,long value){
  if(spec.empty() || spec.front()==',' || spec.back()==',' || spec.find(",,")!=std::string::npos)return -1;
  bool hit=false;
  for(const auto& token:split_on(spec,",")){
    long a,b;size_t dash=token.find('-');
    if(token=="*")hit=true;
    else if(!token.compare(0,2,"*/")){if(!cron_number(token.substr(2),a) || !a)return -1;hit=hit || value%a==0;}
    else if(dash!=std::string::npos){if(!cron_number(token.substr(0,dash),a) || !cron_number(token.substr(dash+1),b))return -1;hit=hit || (value>=a && value<=b);}
    else{if(!cron_number(token,a))return -1;hit=hit || a==value;}
  }
  return hit?1:0;
}
static int cron_matches(const std::string& expr,const tm& t){
  auto fields=split_on(expr," \t");if(fields.size()!=5)return -1;
  const long values[5]={t.tm_min,t.tm_hour,t.tm_mday,t.tm_mon+1,t.tm_wday};int all=1;
  for(int i=0;i<5;i++){int m=cron_field(fields[i],values[i]);if(m<0)return -1;if(!m)all=0;}
  return all;
}
// B22: the token the frontend's trigger requests carry (SB_BROKER_TOKEN in each worker, which
// the runtime checks on x-sb-trigger). Clients never send either header, the frontend strips both.
// A12: one pair per app slot (below), never one per daemon: a worker holds only its own app's pair,
// so tenant A cannot forge a trigger or a vouched service call to tenant B.
// Service bindings between apps on this host (docs/bindings.md, "Service bindings"). A worker asks
// the frontend, on its egress socket, for the pseudo-host "sbsvc.<binding name in hex>". The
// frontend looks the binding up in the services map it holds for that app (the socket says who
// asks), mints a ticket bound to that caller and callee, and answers "ok TICKET" with one end of a
// socket pair whose other end the frontend serves in a second HTTP context that has no listener (S3:
// a worker is never given a connection to the public one, where a request is routed by its Host as
// the edge's is). That context takes a request only with a valid ticket, as x-sb-svc-ticket, delivers
// it to the callee (never to the host the request names) with x-sb-binding-call and x-sb-edge-token
// (SB_EDGE_TOKEN in each worker), and refuses and closes the connection for any other request. The
// public listener never honours a ticket (it answers 403 to a request that carries one) and removes every such header from every request.
// Tickets are 128 random bits, good for one request within SERVICE_TICKET_TTL.
struct SlotTokens{std::string trigger,edge;};
static bool slot_tokens_on=false;  // dynamic-template daemons only (the fork server sets the workers' environment)
static std::vector<SlotTokens> slot_token_table;
// The pair of SLOT: 128 random bits each, made when the slot is first used. Slots are never reused for
// another app (reserve_app only appends), so a pair belongs to one app for the daemon's life, and a
// canary (its tenant is its app's slot) shares its app's pair. Empty when tokens are off or no
// randomness: the runtime then accepts no trigger and vouches for no call (it compares with its env).
static const SlotTokens& slot_tokens(long slot);
struct ServiceCall{std::string caller,callee;double expires=0;};
static std::unordered_map<std::string,ServiceCall> service_tickets;
static std::string listen_address;  // the config's `listen`, "" for the default (127.0.0.1 and ::1)
static constexpr double SERVICE_TICKET_TTL=10;
static constexpr size_t MAX_SERVICE_TICKETS=4096,MAX_SERVICE_TICKETS_PER_APP=128,MAX_SERVICES=64;
// The callee app id of CALLER's binding, or an error text (defined with the apps).
static std::string service_callee(const std::string& caller,const std::string& binding,std::string& callee);
static bool valid_binding_name(const std::string& n);
// The stack buffers are wiped before returning: a token must not outlive its use in a dead frame (the fork server's stack is main()'s, copied).
static std::string random_hex(size_t bytes){
  std::string out;unsigned char random[32];char hex[3]={};
  if(bytes>sizeof(random) || getrandom(random,bytes,0)!=(ssize_t)bytes){explicit_bzero(random,sizeof(random));return out;}
  for(size_t i=0;i<bytes;i++){snprintf(hex,sizeof(hex),"%02x",random[i]);out+=hex;}
  explicit_bzero(random,sizeof(random));explicit_bzero(hex,sizeof(hex));
  return out;
}
// main()'s check, before the fork server exists, that randomness works. It never touches slot_token_table and leaves nothing behind: the
// fork server is a fork of this process, and every worker a fork of that, so a token made here would be in every app's worker (A12).
static bool randomness_works(){unsigned char probe[16];const bool ok=getrandom(probe,sizeof(probe),0)==(ssize_t)sizeof(probe);explicit_bzero(probe,sizeof(probe));return ok;}
static const SlotTokens& slot_tokens(long slot){
  static const SlotTokens none;
  if(!slot_tokens_on || slot<0 || slot>=MAX_APPS)return none;
  if(slot_token_table.size()<=(size_t)slot)slot_token_table.resize((size_t)slot+1);
  SlotTokens& t=slot_token_table[(size_t)slot];
  if(t.trigger.empty() || t.edge.empty()){t.trigger=random_hex(16);t.edge=random_hex(16);if(t.trigger.empty() || t.edge.empty()){t.trigger.clear();t.edge.clear();return none;}}
  return t;
}
static std::vector<pid_t> children;
static void clear_worker_environment() {
  // clearenv alone leaves inherited bytes visible through /proc/self/environ.
  if(environ)for(char** p=environ;*p;p++)memset(*p,0,strlen(*p));
  clearenv();
}
// The per-tenant OS boundary (Landlock, no_new_privs, seccomp) is installed by the sandbox provider's child_restrict hook (src/sandbox-provider.h;
// the closed provider a Cloud host compiles in is src/sandbox-hardened.h, the open one src/sandbox-open.h): after the fork and before any tenant
// dlopen or constructor, failing closed.
// B11: DIRECTORY/secrets-N.env (NAME=VALUE lines) becomes app N's environment, where
// secret.get reads it. Only the forked child reads the file, before the provider's child_restrict:
// the fork server never holds a tenant secret, and afterwards Landlock denies the
// worker every other app's file and /proc. Malformed fails that app closed.
// ponytail: plaintext file from the operator; delivery over the IPC socket with B3.
// Format v2 (a file whose first line is exactly "#sproutd-secrets-v2"): the same NAME=VALUE lines, but a value
// escapes backslash, newline and carriage return as \\, \n and \r, so any value except one holding a NUL byte
// (setenv would cut it) can be carried. Any other escape, or a trailing lone backslash, is a bad file. A file
// without the header is read exactly as before (raw bytes up to the newline), so existing files keep working; an
// older host reads a v2 file as comment plus raw lines, which is only wrong for values that needed an escape.
static const char SECRETS_V2[]="#sproutd-secrets-v2\n";
static bool unescape_secret(const char* in,std::string& out){
  out.clear();
  for(;*in;in++){
    if(*in!='\\'){out+=*in;continue;}
    in++;
    if(*in=='\\')out+='\\';else if(*in=='n')out+='\n';else if(*in=='r')out+='\r';else return false;
  }
  return true;
}
static bool load_secrets(const std::string& path){
  int fd=open(path.c_str(),O_RDONLY|O_CLOEXEC|O_NOFOLLOW);
  if(fd<0)return errno==ENOENT;
  std::string text;char buffer[4096];ssize_t n;
  while((n=read(fd,buffer,sizeof(buffer)))>0 && text.size()<=65536)text.append(buffer,(size_t)n);
  close(fd);if(n<0 || text.size()>65536)return false;
  size_t at=0;
  const bool v2=!text.compare(0,sizeof(SECRETS_V2)-1,SECRETS_V2);
  while(at<text.size()){
    size_t end=text.find('\n',at);if(end==std::string::npos)end=text.size();
    std::string line=text.substr(at,end-at);at=end+1;
    if(line.empty() || line[0]=='#')continue;
    size_t eq=line.find('=');if(eq==std::string::npos || !eq)return false;
    std::string name=line.substr(0,eq);
    if(!(isalpha((unsigned char)name[0]) || name[0]=='_'))return false;
    for(char c:name)if(!(isalnum((unsigned char)c) || c=='_'))return false;
    if(!name.compare(0,3,"SB_") || !name.compare(0,11,"SPROUTBOAT_"))return false;  // host-owned
    std::string value;
    if(v2){if(!unescape_secret(line.c_str()+eq+1,value))return false;}else value=line.substr(eq+1);
    if(setenv(name.c_str(),value.c_str(),1))return false;
  }
  return true;
}
// D2: with `uids BASE` (or --uid-base=BASE) app N runs as uid and gid BASE+N, so a
// neighbour is out of reach by uid as well as by Landlock (signals, /proc, files).
// The daemon stays unprivileged apart from CAP_SETUID, CAP_SETGID and CAP_CHOWN
// (systemd AmbientCapabilities=); only the fork server keeps them, and each worker
// drops every capability once it has switched. BASE should be the daemon user's
// /etc/subuid range.
static long uid_base=-1;
static long ship_gid=-1;  // storage S1: the ship group's gid (config ship-group), -1 for none
// Cloud assets: config `assets-views DIR`, empty for off (then nothing below runs and a worker is exactly what it was). A worker of app ID is
// given DIR/ID, a directory of hardlinks to its own asset files that the Cloud's host agent keeps, as the one new place it may read
// (SB_ASSETS_DIR). Like uid_base it is read when the host starts, which is when the fork server inherits it: a SIGHUP does not move it.
static std::string assets_views;
static std::string state_root;
// Design 041: the isolation this host gives its workers (src/isolation.h), probed when the daemon starts and kept for the start line and the
// admin verb `isolation`. Empty for a mode that starts no per-app workers.
static std::string isolation_report,isolation_level;
static bool drop_capabilities(){
  if(prctl(PR_CAP_AMBIENT,PR_CAP_AMBIENT_CLEAR_ALL,0,0,0) && errno!=EINVAL)return false;
  __user_cap_header_struct header{_LINUX_CAPABILITY_VERSION_3,0};__user_cap_data_struct data[2]{};
  return !syscall(SYS_capset,&header,data);
}
// The fork server trusts no path the frontend sends: a state directory is acted on (chown, delete) only if it is exactly STATE/ID for a
// valid app id and a real directory (src/fork-guard.h). Set when the fork server starts; empty until then, which refuses everything.
static fork_guard::Root fork_root;
static bool state_ok(const std::string& path,const char* what,bool resolve=true){
  if(resolve?fork_root.state(path):fork_root.text(path))return true;
  std::string shown;for(char c:path.substr(0,120))shown+=(c>=32 && c<127)?c:'?';
  fprintf(stderr,"fork server: refused %s of \"%s\"%s (%zu bytes): not a directory STATE/ID of a valid app id under %s\n",what,shown.c_str(),path.size()>120?"...":"",path.size(),fork_root.path.c_str());
  return false;
}
// B7: CPU. With `cgroup on` each app's worker cgroup gets cpu.max = app_cpu_percent of one core (the provider sets it; the throttle that stops a busy loop
// from taking cores). app_cpu_percent is set once at boot (config `app-cpu-max`; 0 off) and is read by the frontend's rolling budget (App::charge_cpu) and the copies
// layout. cgroup_on is the provider's `cgroup` fact: workers are born into a cgroup each.
static long app_cpu_percent=0;
static bool cgroup_on=false;
// The sandbox provider (src/sandbox-provider.h): everything that confines a worker goes through this table. The tables are constants, so they add
// nothing to the host's .bss. A build without the closed provider (the default) has the open one alone: rlimits only.
static int sandbox_state_ok(const char* path,const char* what,int resolve){return state_ok(path,what,resolve!=0)?1:0;}
static int sandbox_state_id(const char* state,char* id,size_t cap){
  std::string name;if(!fork_root.text(state,&name) || name.size()>=cap)return 0;
  memcpy(id,name.c_str(),name.size()+1);return 1;
}
static int sandbox_drop_capabilities(){return drop_capabilities()?0:-1;}
static const SproutSandboxHostV1* sandbox_host(){
  static const SproutSandboxHostV1 table={SPROUT_SANDBOX_VERSION,sizeof(SproutSandboxHostV1),sandbox_state_ok,sandbox_state_id,sandbox_drop_capabilities};
  return &table;
}
// The provider is chosen once, from the config's `sandbox` word (read before any hook runs). With the closed provider compiled in (the private build,
// SPROUTD_PROVIDER_HEADER) the default is the hardened one, so a config that does not say is exactly what it was; the open build has only
// `sandbox open` (src/sandbox-open.h: rlimits) and refuses `sandbox hardened`.
#ifdef SPROUTD_CLOSED_PROVIDER
static int sandbox_open_selected=0;
static const SproutSandboxV1* sandbox(){return sandbox_open_selected?sandbox_open_v1():sandbox_hardened_v1();}
#else
static int sandbox_open_selected=1;
static const SproutSandboxV1* sandbox(){return sandbox_open_v1();}
#endif
// S1: end a worker. The fork server holds CAP_SETUID, CAP_SETGID and CAP_CHOWN and no CAP_KILL, so with per-app uids kill() on a worker
// of another uid fails with EPERM, and a worker that never returns to its event loop (a handler that loops, a runtime that hangs in init)
// never sees the end-of-file the frontend gives it. The provider's own way in goes first (the hardened one: cgroup.kill on the worker's cgroup,
// which the daemon made, needs no capability); kill() stays as the fallback for a host without one.
static bool kill_worker(pid_t pid){
  bool sent=sandbox()->worker_kill(pid)==1;
  if(kill(pid,SIGKILL)==0)sent=true;
  return sent;
}
static void reaped(pid_t pid){sandbox()->worker_reaped(SPROUT_SANDBOX_WORKER,pid);}
// Reap PID if it exits within MS milliseconds; never wait longer (waitpid without WNOHANG on a worker that cannot be killed blocks the fork server,
// and with it every spawn, retire and purge on the host, for good). True once PID is reaped, or is not our child.
static constexpr int WORKER_EXIT_WAIT_MS=250;
static bool reap_within(pid_t pid,int ms,int* status){
  int ignored;if(!status)status=&ignored;
  for(long waited=0,step=100;;){
    pid_t r=waitpid(pid,status,WNOHANG);
    if(r==pid || (r<0 && errno!=EINTR))return true;
    if(waited>=ms*1000L)return false;
    usleep((useconds_t)step);waited+=step;if(step<5000)step*=2;
  }
}
// Workers asked to die that had not exited when the wait ended: the loop below signals them again and reaps them as they go.
static std::vector<pid_t> dying;
static bool end_worker(pid_t pid,int* status=nullptr){
  const bool sent=kill_worker(pid);
  if(reap_within(pid,WORKER_EXIT_WAIT_MS,status)){reaped(pid);return true;}
  fprintf(stderr,"fork server: worker %d is still running %d ms after SIGKILL%s; it is reaped when it exits\n",(int)pid,WORKER_EXIT_WAIT_MS,sent?"":" (it could not be signalled: no cgroup to kill it through, and no CAP_KILL for its uid)");
  dying.push_back(pid);return false;
}
// The ready wait of a spawn. A worker is given up on when it has used INIT_CPU_S of CPU (an init that spins) or INIT_WALL_S of wall clock (an init
// that hangs), not after a fixed 5 s of wall clock: while the Cloud slice is over its memory.high (a build in the same slice) a healthy init, a few
// hundred ms of CPU, takes tens of seconds, and killing it at 5 s to start over lets none of them finish (the 2026-11-16 incident: 52 s of 503s on
// kitchen-sink). Returns what poll returned: > 0 once the worker wrote or closed the ready pipe, 0 when it is given up on.
static constexpr double INIT_CPU_S=5,INIT_WALL_S=30;
static int wait_ready(pollfd& event,pid_t pid){
  const double began=now(CLOCK_MONOTONIC);
  for(;;){
    int r=::poll(&event,1,100);
    if(r<0 && errno==EINTR)continue;
    if(r!=0)return r;
    if(now(CLOCK_MONOTONIC)-began>=INIT_WALL_S || cpu_of(pid)>=INIT_CPU_S)return 0;
  }
}
static bool close_worker_fds(unsigned first){
  if(syscall(SYS_close_range,first,~0U,0)==0)return true;
  DIR* fds=opendir("/proc/self/fd");if(!fds)return false;
  while(auto* entry=readdir(fds)){char* tail;long fd=strtol(entry->d_name,&tail,10);if(!*tail && fd>=(long)first && fd!=dirfd(fds))close((int)fd);}closedir(fds);return true;
}
static void shutdown_host(int) { for(pid_t pid:children)kill(pid,SIGTERM);_exit(0); }
// Plan 002b: sd_notify, only when the config says `notify`. One datagram per message, best effort: a daemon that cannot reach systemd serves anyway.
// $NOTIFY_SOCKET (systemd sets it for a unit with NotifyAccess other than none) is read before `serve` re-execs itself with an empty environment, and
// travels through the re-exec as --notify=PATH.
static std::string notify_path;
static void sd_notify(const std::string& text){
  if(notify_path.empty() || notify_path.size()>=sizeof(sockaddr_un::sun_path))return;
  sockaddr_un address{};address.sun_family=AF_UNIX;memcpy(address.sun_path,notify_path.data(),notify_path.size());
  if(address.sun_path[0]=='@')address.sun_path[0]=0;  // an abstract socket
  int fd=socket(AF_UNIX,SOCK_DGRAM|SOCK_CLOEXEC,0);if(fd<0)return;
  sendto(fd,text.data(),text.size(),MSG_NOSIGNAL,(sockaddr*)&address,(socklen_t)(offsetof(sockaddr_un,sun_path)+notify_path.size()));
  close(fd);
}
static SproutBytes view(const std::string& s){return {s.data(),s.size()};}
static bool view_is(SproutBytes b,const char* s){return b.length==strlen(s) && !memcmp(b.data,s,b.length);}
static bool view_is_nocase(SproutBytes b,const char* s){return reply_rules::is(std::string_view(b.data?b.data:"",b.length),s);}
static void number(std::string& s,uint32_t n){s.append((const char*)&n,4);}
static void field(std::string& s,SproutBytes b){if(b.length>MAX_FRAME)throw std::runtime_error("field too large");number(s,(uint32_t)b.length);s.append(b.data?b.data:"",b.length);}
struct Reader {
  std::string_view data;size_t at=0;
  uint32_t number(){if(at+4>data.size())throw std::runtime_error("short frame");uint32_t n;memcpy(&n,data.data()+at,4);at+=4;return n;}
  SproutBytes field(){uint32_t n=number();if(n>data.size()-at)throw std::runtime_error("short field");auto b=SproutBytes{data.data()+at,n};at+=n;return b;}
  void end(){if(at!=data.size())throw std::runtime_error("trailing bytes");}
};
struct Peer {
  us_poll_t* poll=nullptr;int fd=-1;std::string input,output;size_t written=0;
  virtual ~Peer(){if(flush_queued){auto& d=deferred();d.erase(std::remove(d.begin(),d.end(),this),d.end());}}
  // Stop watching the socket and hand it over, open, with whatever was read of it (B22).
  int release(){if(poll){auto* loop=(us_loop_t*)uWS::Loop::get();us_poll_stop(poll,loop);us_poll_free(poll,loop);poll=nullptr;}int f=fd;fd=-1;return f;}
  void detach(){if(poll){auto* loop=(us_loop_t*)uWS::Loop::get();us_poll_stop(poll,loop);us_poll_free(poll,loop);poll=nullptr;}if(fd>=0){close(fd);fd=-1;}}
  virtual void failure(const char* error){fprintf(stderr,"native worker: %s\n",error);_exit(1);}
  virtual void receive(std::string_view)=0;
  void interest(){if(poll)us_poll_change(poll,(us_loop_t*)uWS::Loop::get(),LIBUS_SOCKET_READABLE|(written<output.size() || !held.empty()?LIBUS_SOCKET_WRITABLE:0));}
  void flush(){
    for(bool blocked=false;!blocked;){
      release_held();
      while(written<output.size()){
        ssize_t n=send(fd,output.data()+written,output.size()-written,MSG_NOSIGNAL);
        if(n<0 && errno==EINTR)continue;
        if(n<0 && (errno==EAGAIN || errno==EWOULDBLOCK)){blocked=true;break;}
        if(n<=0)throw std::runtime_error("IPC write failed");written+=(size_t)n;
      }
      if(written==output.size()){output.clear();written=0;}
      if(held.empty())break;
    }
    interest();drained();
  }
  // After each flush: room may have opened for what waits on this peer.
  virtual void drained(){}
  void send_frame(const std::string& payload){if(payload.size()>MAX_FRAME || output.size()-written+payload.size()>2*MAX_QUEUE)throw std::runtime_error("IPC output limit");number(output,(uint32_t)payload.size());output+=payload;flush();}
  // Plan 022 (the hop): a request frame (frontend) and a reply frame (worker) are written to `output` and sent together with the others of the same
  // turn of the loop: when the poll callback returns (ready() ends with flush()), or at the end of the loop iteration (the post handler), or at once
  // when 64 KiB are waiting, or when the first deferred frame has waited 300 us and more frames are still to be handled (a slow handler must not hold
  // the replies already finished). One send and one wake-up of the other process for a batch instead of one each. Order is kept: every other
  // frame goes through `output` too. A write error surfaces in flush(), as it did in send_frame.
  static constexpr size_t CORK_LIMIT=64*1024;
  bool flush_queued=false;double cork_since=0;
  static std::vector<Peer*>& deferred(){static std::vector<Peer*> d;return d;}  // a vector: a worker pays for one pointer, not a deque block
  static void flush_deferred(){
    auto& d=deferred();
    while(!d.empty()){Peer* p=d.back();d.pop_back();p->flush_queued=false;if(p->fd<0 || p->output.size()==p->written)continue;try{p->flush();}catch(const std::exception& e){p->failure(e.what());}}
  }
  void send_frame_deferred(const std::string& payload){
    if(payload.size()>MAX_FRAME || output.size()-written+payload.size()>2*MAX_QUEUE)throw std::runtime_error("IPC output limit");
    number(output,(uint32_t)payload.size());output+=payload;
    if(output.size()-written>=CORK_LIMIT){flush();return;}
    if(flush_queued)return;
    static bool registered=false;
    if(!registered){registered=true;uWS::Loop::get()->addPostHandler(&registered,[](uWS::Loop*){Peer::flush_deferred();});}
    flush_queued=true;cork_since=now(CLOCK_MONOTONIC);deferred().push_back(this);
  }
  void cork_check(){if(flush_queued && output.size()>written && now(CLOCK_MONOTONIC)-cork_since>0.0003)flush();}
  // B19: body and WebSocket frames wait here instead of failing when the socket is behind;
  // at most MAX_QUEUE/2 of them is in `output` at once, which leaves room for requests and
  // replies (their own limits keep those under MAX_QUEUE).
  std::deque<std::string> held;size_t held_bytes=0;
  void send_held(std::string payload){
    if(payload.size()>MAX_FRAME)throw std::runtime_error("IPC frame limit");
    held_bytes+=payload.size();held.push_back(std::move(payload));flush();
  }
  void release_held(){
    // Drop what is already sent before appending: a peer that never drains `output` completely
    // (a send loop that refills it while the socket is full) would otherwise grow it without end.
    if(written && written>=output.size()/2){output.erase(0,written);written=0;}
    while(!held.empty() && output.size()-written+held.front().size()+4<=MAX_QUEUE/2){
      number(output,(uint32_t)held.front().size());output+=held.front();held_bytes-=held.front().size();held.pop_front();
    }
  }
  virtual void ready(){
    char buffer[65536];
    size_t taken=0;
    while(true){
      ssize_t n=recv(fd,buffer,sizeof(buffer),0);
      if(n<0 && errno==EINTR)continue;
      if(n<0 && (errno==EAGAIN || errno==EWOULDBLOCK))break;
      if(n<=0)throw std::runtime_error("IPC peer exited");
      taken+=(size_t)n;
      // Plan 022 (frontend/worker hop): a read that did not fill the buffer emptied the socket, and the poll is level-triggered, so
      // data that arrives after it wakes the loop again: no second recv just to be told EAGAIN (one syscall a request in each process).
      const bool drained_socket=(size_t)n<sizeof(buffer);
      if(input.empty()){
        // Whole frames are handed to receive() straight from the receive buffer (no copy into `input` and back out); only a partial
        // frame at the end is kept. `rest` is what is not yet handed over: take_input() gives it to a Retiring peer.
        std::string_view chunk(buffer,(size_t)n);
        while(chunk.size()>=4){
          uint32_t length;memcpy(&length,chunk.data(),4);if(length>MAX_FRAME)throw std::runtime_error("IPC frame limit");
          if(chunk.size()<4+(size_t)length)break;
          std::string_view packet=chunk.substr(4,length);chunk.remove_prefix(4+(size_t)length);
          cork_check();rest=chunk;int current=fd;receive(packet);
          if(fd!=current){rest={};return;}
          chunk=rest;  // take_input() may have handed the remainder over
        }
        rest={};
        input.assign(chunk.data(),chunk.size());
      }else{
        input.append(buffer,(size_t)n);
        while(input.size()>=4){uint32_t length;memcpy(&length,input.data(),4);if(length>MAX_FRAME)throw std::runtime_error("IPC frame limit");if(input.size()<4+length)break;std::string packet=input.substr(4,length);input.erase(0,4+length);int current=fd;receive(packet);if(fd!=current)return;}
      }
      if(input.size()>MAX_FRAME+4)throw std::runtime_error("IPC input limit");
      if(drained_socket || taken>=READ_BUDGET)break;
    }
    flush();
  }
  // The bytes read and not yet parsed, for a peer that takes this socket over (hand_off): the buffered tail and, while frames are
  // being handed over straight from the receive buffer, the rest of that buffer.
  std::string_view rest;
  std::string take_input(){std::string s=std::move(input);input.clear();s.append(rest.data(),rest.size());rest={};return s;}
  void attach(int socket){
    fd=socket;fcntl(fd,F_SETFL,fcntl(fd,F_GETFL)|O_NONBLOCK);
    auto* loop=(us_loop_t*)uWS::Loop::get();
    poll=us_create_poll(loop,0,(unsigned int)(sizeof(us_internal_callback_t)-sizeof(us_poll_t)+sizeof(Peer*)));
    if(!poll)throw std::runtime_error("poll allocation failed");
    us_poll_init(poll,fd,POLL_TYPE_CALLBACK);
    auto* cb=(us_internal_callback_t*)poll;cb->loop=loop;cb->cb_expects_the_loop=0;cb->leave_poll_ready=1;
    Peer* self=this;memcpy((char*)cb+sizeof(*cb),&self,sizeof(self));
    cb->cb=[](us_internal_callback_t* callback){
      Peer* peer;memcpy(&peer,(char*)callback+sizeof(*callback),sizeof(peer));
      try{peer->ready();}catch(const std::exception& e){peer->failure(e.what());}
    };
    us_poll_start(poll,loop,LIBUS_SOCKET_READABLE);
  }
};
struct Worker:Peer {
  const SproutModuleV1* api=nullptr;
  // Storage S3: the runtime's commit counter (read) and confirmed position (written here); null when the runtime has none.
  volatile uint64_t* commit_seq=nullptr;volatile uint64_t* commit_confirmed=nullptr;
  // Storage S12: what a frame waits for is sb_commit_hold (the last client commit), not sb_commit_seq: the baseline pass counts a position for its marker that no reply waits for (a runtime without the word: sb_commit_seq).
  volatile uint64_t* commit_hold=nullptr;
  void stamp(std::string& frame){const uint64_t p=commit_hold?*commit_hold:commit_seq?*commit_seq:0;number(frame,(uint32_t)p);number(frame,(uint32_t)(p>>32));}
  struct Timer {Worker* worker;uint32_t id;us_timer_t* timer;bool repeat,firing=false,cleared=false;};
  std::unordered_map<uint32_t,Timer*> timers;
  // B22: pending timers include every outbound fetch (it holds a placeholder timer), so
  // "no timers" means no background work can still progress. Tell the frontend when that
  // changes (a frame with id 0), so it does not reap a worker in the middle of waitUntil
  // work. Busy is reported at once; idle on the next quiet tick.
  // Module init runs top-level code before the socket is attached (fd -1): a timer it
  // starts (the cron, queue and alarm triggers do) is reported once attached, not sent
  // on fd -1, which threw "IPC write failed" through the C bridge and aborted the worker.
  bool reported_busy=false;
  void report(){
    if(fd<0)return;
    const bool busy=!timers.empty() || !streams.empty();if(busy==reported_busy)return;reported_busy=busy;
    std::string frame;number(frame,0);number(frame,busy?1:0);send_frame(frame);
  }
  // Study 113 (idle CPU): the quiet tick (the runtime's quiet collection, then report()) runs every QUIET_FAST_MS while the worker has
  // worked in the last QUIET_FAST_S (the runtime's small and full collections are due 50 ms and 2 s after work), then every QUIET_SLOW_MS,
  // so an idle worker wakes once per QUIET_SLOW_MS instead of twice a second. Work (a frame from the frontend, a timer that fires, finished
  // outbound I/O) puts it back to QUIET_FAST_MS before the runtime runs. It slows only with no timers and no streams, after report() has
  // told the frontend so: everything that makes either goes through one of those three paths first, so an idle report is never late.
  // The prelude's Durable Object eviction sweep (plan 018) is parked in the bridge and fired by collect_quiet once its deadline has passed.
  // A runtime that exports that deadline (sb_do_sweep_due_ns) gets an alarm of its own for it (sweep_sync), so its quiet tick slows like any
  // other; a worker that hosts objects (it sent a "do " note) on a runtime without the export keeps the fast tick.
  static constexpr int QUIET_FAST_MS=500,QUIET_SLOW_MS=5000;static constexpr double QUIET_FAST_S=3;
  us_timer_t* quiet=nullptr;double active_at=0;bool quiet_slow=false,hosts_objects=false;
  // The sweep alarm: one one-shot timer, armed for the parked sweep's deadline and disarmed when none is parked. The bridge calls timer_clear
  // (clear, below) right after every change to the deadline, so that is where it is read. Not in `timers`: like the parked sweep it is not
  // work, so report() still says idle and an app whose objects are all evicted is still reaped. It calls collect_quiet, as the tick does: the
  // sweep and the collection of what it freed run in one call, and nothing counts as activity. The deadline is rounded up to the next ms
  // plus one. A sweep re-parks for its stalest object's deadline, and for 50 ms when that object cannot be evicted (pinned or busy, its
  // deadline passed). A short re-park (under SWEEP_SHORT_S after the sweep) is kept exact once: an object's first sweep is parked when it
  // is built and fires that long before its real deadline (its event ended later), then re-parks for the rest. A second short re-park in a
  // row is the stuck case: while the tick is fast it fires it (the alarm is disarmed, the worker wakes as on the tick alone), and while it
  // is slow the alarm waits until QUIET_FAST_MS after the last sweep, so such a worker sweeps at most as often as the 500 ms tick used to
  // (the tick arms it again when it slows). The fast tick fired a due sweep at the first tick on or after its deadline, and never sooner
  // than 500 ms after the previous one: this alarm is never later than that.
  static constexpr double SWEEP_SHORT_S=0.1;const volatile long long* sweep_due=nullptr;us_timer_t* sweep_alarm=nullptr;long long sweep_armed=0;double sweep_last=-1e9;bool sweep_short=false,sweep_fired_short=false;
  bool sweep_due_now() const {
    if(!sweep_due || !*sweep_due)return false;
    timespec t{};clock_gettime(CLOCK_MONOTONIC,&t);return t.tv_sec*1000000000LL+t.tv_nsec>=*sweep_due;
  }
  // Before a collect_quiet call: when it is due, the parked sweep runs in it (the alarm's floor counts from here).
  void sweep_fires(){if(sweep_due_now()){sweep_last=now(CLOCK_MONOTONIC);sweep_fired_short=sweep_short;}}
  void sweep_sync(bool force=false){
    if(!sweep_due)return;
    const long long due=*sweep_due;if(due==sweep_armed && !force)return;
    sweep_armed=due;
    if(!sweep_alarm){
      if(!due)return;
      if(!(sweep_alarm=us_create_timer((us_loop_t*)uWS::Loop::get(),0,sizeof(Worker*))))abort();
      Worker* self=this;memcpy(us_timer_ext(sweep_alarm),&self,sizeof(self));
    }
    if(!due){us_timer_set(sweep_alarm,sweep_fire,0,0);return;}
    double at=(double)due/1e9;const bool short_park=at-sweep_last<SWEEP_SHORT_S;
    sweep_short=short_park;
    if(short_park && sweep_fired_short){
      if(!quiet_slow){us_timer_set(sweep_alarm,sweep_fire,0,0);return;}
      at=std::max(at,sweep_last+QUIET_FAST_MS/1000.0);
    }
    const double wait=std::ceil((at-now(CLOCK_MONOTONIC))*1000)+1;
    us_timer_set(sweep_alarm,sweep_fire,(int)std::clamp(wait,1.0,86400000.0),0);
  }
  static void sweep_fire(us_timer_t* timer){
    Worker* w;memcpy(&w,us_timer_ext(timer),sizeof(w));
    w->sweep_fires();w->api->collect_quiet();w->report();w->sweep_sync(true);  // forced: a sweep still parked (not yet due, or not fired) is armed again
  }
  // The fast window counts from the end of the runtime call too (ran(), after it returns): the runtime's own collections are
  // due 50 ms and 2 s after the work ends, so a call longer than about a second would otherwise let the tick slow first and return the
  // pages up to QUIET_SLOW_MS late.
  void ran(){active_at=now(CLOCK_MONOTONIC);}
  void active(){
    active_at=now(CLOCK_MONOTONIC);
    if(quiet_slow){quiet_slow=false;us_timer_set(quiet,quiet_tick,QUIET_FAST_MS,QUIET_FAST_MS);}
  }
  // uSockets' socket-timeout sweep: a repeating 4 s timer that us_loop_run arms on entry (us_loop_integrate) and that only walks the loop's socket
  // contexts for sockets whose timeout is due. A worker has no uWS socket and no context: its frontend link, its runtime I/O and its files are plain
  // fds on us_poll, and its outbound connections are made on threads. So the sweep only woke an idle worker every 4 s to walk nothing. It is disarmed
  // from the first quiet tick (which fires 500 ms after the loop starts, well before the first sweep), not before Loop::run, which would arm it again.
  bool sweep_off=false;
  static void disarm_socket_sweep(){
    auto* loop=(us_loop_t*)uWS::Loop::get();
    if(loop->data.sweep_timer)us_timer_set(loop->data.sweep_timer,[](us_timer_t*){},0,0);  // a zero expiry disarms the timerfd
  }
  static void quiet_tick(us_timer_t* timer){
    Worker* w;memcpy(&w,us_timer_ext(timer),sizeof(w));
    if(!w->sweep_off){w->sweep_off=true;disarm_socket_sweep();}
    w->sweep_fires();
    w->api->collect_quiet();w->report();
    if(!w->quiet_slow && (!w->hosts_objects || w->sweep_due) && w->timers.empty() && w->streams.empty() && now(CLOCK_MONOTONIC)-w->active_at>=QUIET_FAST_S){
      w->quiet_slow=true;us_timer_set(timer,quiet_tick,QUIET_SLOW_MS,QUIET_SLOW_MS);w->sweep_sync(true);  // a stuck sweep the tick fired needs the alarm now
    }
  }
  // B22: the runtime's notes (what to wake the app for) go to the frontend as a frame with
  // id 0 and kind 2. Notes made during module init wait here until the socket is attached.
  std::vector<std::string> early;
  // Storage S12 (design 059): the runtime's baseline pass has snapshotted every database that existed
  // (packages transport-embedded.js, sb_baseline_run) and says so with the note "baseline POSITION". POSITION is the commit it counted for them (0: none, the
  // marker may be written now). The marker DATA/.capture-baseline is what cloud's reseed waits for before it removes a live file, so it must not outrun
  // the log: for a position above 0 it waits here, in the worker (the one process that may write the app's directory), until the store's confirmation
  // reaches it (CONFIRM_MARK) and only then writes it. The frontend is asked for that confirmation as for any other ("gate POSITION"). A worker that dies
  // first leaves no marker; the next one runs the pass again (it is idempotent) and tries again.
  uint64_t baseline_pos=0;bool baseline_wait=false;
  static bool write_baseline_marker(){
    const char* data=getenv("SB_DATA_DIR");if(!data || !*data)return false;
    const std::string dir=data,tmp=dir+"/.capture-baseline.tmp",fin=dir+"/.capture-baseline";
    unlink(tmp.c_str());
    const int fd=open(tmp.c_str(),O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0644);if(fd<0)return false;
    // The same text the runtime writes (sb_baseline_marker in transport-embedded.js): version 2, the scope and the capture epoch, so a later pass can tell a marker of an older scope or epoch from its own.
    const char* scope=getenv("SB_LTX_SCOPE");const char* epoch=getenv("SB_LTX_EPOCH");
    const std::string text=std::string("capture-baseline 2\nscope ")+(scope?scope:"")+"\nepoch "+(epoch && *epoch?epoch:"0")+"\n";
    const bool ok=write(fd,text.data(),text.size())==(ssize_t)text.size() && fsync(fd)==0;close(fd);
    if(!ok || rename(tmp.c_str(),fin.c_str())){unlink(tmp.c_str());return false;}
    const int d=open(dir.c_str(),O_RDONLY|O_DIRECTORY|O_CLOEXEC);if(d>=0){fsync(d);close(d);}
    return true;
  }
  static void baseline_note(Worker* w,const char* arg,size_t length){
    char* end=nullptr;const std::string n(arg,length);const unsigned long long pos=strtoull(n.c_str(),&end,10);
    if(!end || *end){fprintf(stderr,"baseline: unreadable position\n");return;}
    // Only the store's confirmation proves the baselines are in the log, and only an app with the gate (SB_LTX_GATE) has it. Position 0 means "nothing to confirm", not "nothing is
    // confirmed here": for an app without the gate no marker is written whatever the runtime says (a runtime from before the fix wrote one at once for a gate-less app and a reseed then removed files).
    {const char* g=getenv("SB_LTX_GATE");if(!g || strcmp(g,"1")){fprintf(stderr,"baseline: the acknowledgement gate is off for this app: no marker\n");return;}}
    if(pos==0){if(!write_baseline_marker())fprintf(stderr,"baseline: the marker could not be written\n");return;}
    w->baseline_pos=pos;w->baseline_wait=true;
    const std::string ask="gate "+n;note(w,SproutBytes{ask.data(),ask.size()});
  }
  static void note(void* context,SproutBytes text){
    auto* w=(Worker*)context;if(!text.length || text.length>8192)return;
    if(text.length>9 && !memcmp(text.data,"baseline ",9)){baseline_note(w,text.data+9,text.length-9);return;}
    if(text.length>3 && !memcmp(text.data,"do ",3))w->hosts_objects=true;  // without the sweep export the quiet tick stays fast (see quiet_tick)
    try{
      std::string frame;number(frame,0);number(frame,2);field(frame,text);
      if(w->fd<0){if(w->early.size()<64)w->early.push_back(std::move(frame));return;}
      w->send_frame(frame);
    }catch(const std::exception&){}  // never through the C bridge; a dead socket fails the next read
  }
  // B18: several requests at once; each reply carries the id its request came with.
  struct Call {Worker* worker;uint32_t id;};
  static void clear(void* context,uint32_t id){
    auto* w=(Worker*)context;w->sweep_sync();
    auto it=w->timers.find(id);if(it==w->timers.end())return;
    Timer* t=it->second;w->timers.erase(it);t->cleared=true;
    if(!t->firing){us_timer_close(t->timer);delete t;}
  }
  static void start(void* context,uint32_t id,int delay,int repeat){
    auto* w=(Worker*)context;clear(w,id);
    auto* timer=us_create_timer((us_loop_t*)uWS::Loop::get(),0,sizeof(Timer*));
    if(!timer)abort();auto* t=new Timer{w,id,timer,repeat!=0};w->timers[id]=t;
    memcpy(us_timer_ext(timer),&t,sizeof(t));
    us_timer_set(timer,[](us_timer_t* timer){
      Timer* t;memcpy(&t,us_timer_ext(timer),sizeof(t));t->worker->active();t->firing=true;t->worker->api->fire_timer(t->id);t->firing=false;t->worker->ran();
      if(!t->repeat || t->cleared){if(!t->cleared)t->worker->timers.erase(t->id);us_timer_close(timer);delete t;}
    },std::max(delay,1),repeat>0?std::max(repeat,1):0);  // a zero timerfd expiry disarms the timer
    w->report();
  }
  // B19: a streamed body. The prelude opens a stream, marks its Response x-sb-stream: ID
  // and keeps writing after the reply; each chunk goes out as a STREAM_FRAME (0 data,
  // 1 end, 2 cut off). Chunks written before the reply is sent wait in `pending`. A
  // stream the frontend gave up on (client gone, or more than MAX_QUEUE unsent) fails
  // its next write, which cancels the source.
  struct Stream {std::string pending;bool attached=false,ended=false,aborted=false;};
  std::unordered_map<uint32_t,Stream> streams;
  void stream_frame(uint32_t id,uint32_t kind,SproutBytes data){
    std::string frame;number(frame,STREAM_FRAME);number(frame,id);number(frame,kind);field(frame,data);stamp(frame);send_frame(frame);
  }
  void stream_send(uint32_t id,SproutBytes data){
    for(size_t at=0;at<data.length;){size_t n=std::min(data.length-at,MAX_FRAME-64);stream_frame(id,0,{data.data+at,n});at+=n;}
  }
  static int stream_write(void* context,uint32_t id,SproutBytes data){
    auto* w=(Worker*)context;auto& s=w->streams[id];w->report();
    if(s.aborted)return -1;
    if(!s.attached){
      if(s.pending.size()+data.length>MAX_QUEUE){s.aborted=true;return -1;}
      s.pending.append(data.data?data.data:"",data.length);return 0;
    }
    if(w->output.size()+data.length+64*(data.length/(MAX_FRAME-64)+2)>MAX_QUEUE){s.aborted=true;w->stream_frame(id,2,{});return -1;}
    w->stream_send(id,data);return 0;
  }
  static void stream_end(void* context,uint32_t id){
    auto* w=(Worker*)context;auto& s=w->streams[id];
    if(!s.attached){s.ended=true;return;}
    if(!s.aborted)w->stream_frame(id,1,{});
    w->streams.erase(id);w->report();
  }
  // B19: request bodies. The app took CONSUMED bytes of request ID's body, or is done with it.
  static void body_credit(void* context,uint32_t id,size_t consumed,int closed){
    auto* w=(Worker*)context;
    try{std::string frame;number(frame,0);number(frame,3);number(frame,id);number(frame,(uint32_t)std::min<size_t>(consumed,UINT32_MAX));number(frame,closed?1:0);w->send_frame(frame);}
    catch(const std::exception&){}  // never through the C bridge; a dead socket fails the next read
  }
  // B19: WebSockets. Messages the app sends before the 101 that carries the socket is sent
  // wait in `pending`; then each goes out in WS_FRAMEs of at most one IPC frame (MORE set on
  // all but the last). A socket is forgotten once both sides have closed.
  struct WsOut {std::vector<std::string> pending;bool attached=false,local_closed=false,remote_closed=false;};
  std::unordered_map<uint32_t,WsOut> sockets;
  std::unordered_map<uint32_t,std::string> partial;  // received messages still arriving
  void ws_frame(WsOut& s,std::string frame){if(s.attached)send_held(std::move(frame));else s.pending.push_back(std::move(frame));}
  static int ws_send(void* context,uint32_t id,int kind,uint32_t code,SproutBytes data){
    auto* w=(Worker*)context;
    try{
      // Hibernation notes (2026-11-01): 4 the socket is hibernatable, 6 its auto-response.
      if(kind>=4){
        std::string frame;number(frame,WS_FRAME);number(frame,id);number(frame,(uint32_t)kind);number(frame,0);field(frame,{data.data?data.data:"",data.length});w->stamp(frame);
        w->ws_frame(w->sockets[id],std::move(frame));return 0;
      }
      auto& s=w->sockets[id];
      if(s.local_closed)return -1;
      if(s.remote_closed && kind<2)return -1;
      size_t at=0;
      do{
        size_t n=std::min(data.length-at,MAX_FRAME-64);const bool last=at+n==data.length;
        std::string frame;number(frame,WS_FRAME);number(frame,id);number(frame,(uint32_t)kind|(last?0:MORE));number(frame,code);field(frame,{data.data?data.data+at:"",n});w->stamp(frame);
        w->ws_frame(s,std::move(frame));at+=n;
      }while(at<data.length);
      if(kind==2){s.local_closed=true;if(s.remote_closed)w->sockets.erase(id);}
      // Backpressure: an app that sends faster than the frontend takes (a send loop) waits
      // here while more than 2 MiB is queued, instead of buffering in its own memory (32 MiB
      // by default, most of it the app's). The frontend always reads its workers; it drops a
      // client that falls behind.
      for(int waited=0;w->held_bytes+w->output.size()-w->written>(2u<<20) && waited<300;waited++){
        pollfd out{w->fd,POLLOUT,0};if(::poll(&out,1,100)<0 && errno!=EINTR)break;
        w->flush();
      }
      return 0;
    }catch(const std::exception&){return -1;}
  }
  static void ws_ack(void* context,uint32_t id,size_t bytes){
    auto* w=(Worker*)context;
    try{std::string frame;number(frame,0);number(frame,4);number(frame,id);number(frame,(uint32_t)std::min<size_t>(bytes,UINT32_MAX));w->send_frame(frame);}
    catch(const std::exception&){}
  }
  static void reply(void* context,int status,const SproutHeader* headers,size_t count,SproutBytes body){
    auto* call=(Call*)context;Worker* w=call->worker;std::string output;number(output,call->id);delete call;
    uint32_t stream=0,socket=0;size_t kept=0;
    auto id_of=[](SproutBytes v){return (uint32_t)strtoul(std::string(v.data,v.length).c_str(),nullptr,10);};
    auto internal=[](SproutBytes name){return view_is(name,"x-sb-stream") || view_is(name,"x-sb-websocket");};
    for(size_t i=0;i<count;i++)if(view_is(headers[i].name,"x-sb-stream"))stream=id_of(headers[i].value);else if(view_is(headers[i].name,"x-sb-websocket"))socket=id_of(headers[i].value);else kept++;
    number(output,(uint32_t)status);number(output,(uint32_t)kept);
    for(size_t i=0;i<count;i++)if(!internal(headers[i].name)){field(output,headers[i].name);field(output,headers[i].value);}
    field(output,body);number(output,stream);number(output,socket);w->stamp(output);
    w->send_frame_deferred(output);
    if(socket){
      auto& s=w->sockets[socket];s.attached=true;auto held=std::move(s.pending);s.pending.clear();
      for(auto& frame:held)w->send_held(std::move(frame));
      if(s.local_closed && s.remote_closed)w->sockets.erase(socket);
    }
    if(!stream)return;
    auto& s=w->streams[stream];s.attached=true;
    if(s.aborted){w->stream_frame(stream,2,{});}
    else if(!s.pending.empty()){std::string held=std::move(s.pending);s.pending.clear();w->stream_send(stream,view(held));}
    if(s.ended){if(!s.aborted)w->stream_frame(stream,1,{});w->streams.erase(stream);}
    w->report();
  }
  void receive(std::string_view packet)override{
    active();struct Ran{Worker* w;~Ran(){w->ran();}} ran_after{this};  // on every return below
    Reader r{packet};uint32_t id=r.number();
    // B19: id 0 from the frontend: the client of a streamed reply went away.
    // Storage S3: the confirmed commit position (the store has the commits up to it durable on two replicas, or in R2).
    if(id==0){uint32_t stream=r.number();if(stream==CONFIRM_MARK){uint32_t lo=r.number(),hi=r.number();r.end();if(commit_confirmed)*commit_confirmed=(uint64_t)lo|(uint64_t)hi<<32;
      if(baseline_wait && commit_confirmed && *commit_confirmed>=baseline_pos){baseline_wait=false;if(!write_baseline_marker())fprintf(stderr,"baseline: the marker could not be written\n");}
      return;}r.end();auto it=streams.find(stream);if(it!=streams.end())it->second.aborted=true;if(api->body_event)api->body_event(stream,5,{nullptr,0});return;}
    if(id==BODY_FRAME){
      uint32_t request=r.number(),kind=r.number();auto data=r.field();r.end();
      if(kind>2 && kind!=4)throw std::runtime_error("invalid body frame");  // 4: bytes of stream REQUEST the client's connection took
      if(api->body_event)api->body_event(request,(int)kind,data);
      return;
    }
    if(id==WS_FRAME){
      uint32_t socket=r.number(),kind=r.number(),code=r.number();auto data=r.field();r.end();
      if((kind&~MORE)>3 && kind!=7)throw std::runtime_error("invalid WebSocket frame");
      auto& part=partial[socket];
      if(part.size()+data.length>WS_MAX_MESSAGE)throw std::runtime_error("WebSocket message limit");
      if(kind&MORE){part.append(data.data?data.data:"",data.length);return;}
      std::string whole=std::move(part);partial.erase(socket);
      if(!whole.empty()){whole.append(data.data?data.data:"",data.length);data=view(whole);}
      if(kind==7){
        // The hibernated sockets still open: their frames may go out at once.
        std::string_view ids(data.data?data.data:"",data.length);size_t at=0;
        while(at<ids.size()){while(at<ids.size() && ids[at]==' ')at++;uint32_t v=0;bool got=false;while(at<ids.size() && ids[at]>='0' && ids[at]<='9'){v=v*10+(uint32_t)(ids[at]-'0');at++;got=true;}if(got)sockets[v].attached=true;}
      }
      else if(kind>=2){auto it=sockets.find(socket);if(it!=sockets.end()){it->second.remote_closed=true;if(it->second.local_closed)sockets.erase(it);}}
      if(api->ws_event)api->ws_event(socket,(int)kind,code,data);
      return;
    }
    SproutRequest req{};req.method=r.field();req.url=r.field();req.body=r.field();uint32_t n=r.number();
    if(n>128)throw std::runtime_error("header limit");std::vector<SproutHeader> headers;
    for(uint32_t i=0;i<n;i++){auto name=r.field();auto value=r.field();headers.push_back({name,value});}
    const bool streamed=r.number()!=0;r.end();
    req.headers=headers.data();req.header_count=n;
    // B19: its body follows in BODY_FRAMEs; the runtime takes it as this request's.
    if(streamed && api->body_event)api->body_event(id,3,{nullptr,0});
    auto* call=new Call{this,id};
    if(api->dispatch(&req,reply,call)){delete call;throw std::runtime_error("module dispatch rejected");}
  }
};
// Finished outbound requests (B18) signal on the runtime's fd.
struct IoWatch:Peer {
  Worker* worker=nullptr;
  void ready()override{worker->active();worker->api->io_ready();worker->ran();}
  void receive(std::string_view)override{}
};
struct App;
static std::vector<std::unique_ptr<App>> apps;
// Workers come from the fork server (dynamic template), so a failed one can be replaced.
static bool restartable=false;
// D-4: STATE/.sproutd/apps is rewritten on the next tick after anything it records changes.
// While draining (SIGTERM) no new work starts and the file is left to the next daemon.
static bool state_dirty=false,draining=false;
// B22: a trigger (cron, due queue messages and alarms) is a Request from the frontend itself:
// no client, `internal` gets the reply's status instead, and its wall limit is `limit`.
// B21: `app` >= 0 when someone tails the app (or request-log is on) as the request arrives;
// request_done() then reports its outcome once and resets it. `outcome` is set by a worker
// failure for the requests it takes down.
struct Request {uWS::HttpResponse<false>* response;bool aborted=false,body_done=false;std::string packet;double queued_at=0;uint32_t stream=0;size_t backlog=0;
  // A streamed response: bytes written to the client's connection that the worker has not been credited for yet, the
  // length the app declared (-1: none) and what is left of it.
  size_t owed=0;long long declared=-1,remaining=0;bool head=false;
  // A streamed response of a declared length is written with tryEnd (Content-Length, not chunked): what the connection
  // did not take waits here until it drains.
  std::string unsent;bool finished=false,writable_set=false;std::function<void(int)> internal;double limit=0;
  long app=-1;double started=0;std::string method,url;const char* event="fetch";const char* outcome=nullptr;
  // Plan 019: `app` and `started` are set for every request (the counters); `traced` says method and url were kept too, because a tail or request-log
  // wanted them when the request arrived. `trigger` is a cron, queue delivery or alarm (counted apart); `detail` is its cron expression.
  bool traced=false,trigger=false;std::string detail;
  // The CPU time the runtime measured for this request (its `x-sb-cpu-ms` reply header, which the host removes before the client sees the reply); -1: none was stamped.
  double cpu=-1;
  // B19: a streamed body. It follows the request in BODY_FRAMEs once the request is sent
  // (sent_id); until then it waits in `waiting`. `unacked` is what the worker holds unread.
  // `discard`: nothing reads the rest (refused, answered, failed or closed by the app).
  bool streamed=false,queued=false,body_end=false,discard=false,paused=false,responded=false;
  uint32_t sent_id=0;size_t body_total=0,unacked=0;std::string waiting;
  // The end-of-body frame went to the worker. A chunked upload ends with a zero-length chunk that can arrive
  // while the window is full and nothing waits, so the end must not depend on there being bytes to send.
  bool end_sent=false;
  // B19: a WebSocket upgrade, answered by the app with a 101 and a socket.
  bool upgrade=false;std::string ws_key,ws_protocol;us_socket_context_t* ws_context=nullptr;
  // Design 048: the copy (worker process) that has the request in flight, null while it waits in the app's queue. A streamed body, the end of a stream and a
  // client that went away must reach that one worker. `retriable`: run again, once, if the copy it was on crashed (a GET or HEAD with no body).
  struct App* holder=nullptr;bool retriable=false,retried=false;
  // The body's place in its app's `incoming` count (src/body-hold.h): released once, by release_body().
  bodyhold::Hold body_hold;};
// The request's body no longer keeps its app awake: it ended, the client left, or the response is complete
// (uWS no longer calls onAborted then). Safe to call any number of times, from any of those places.
static void release_body(Request& req){req.body_done=true;req.body_hold.release();}
static void request_done(Request& req,int status,const char* outcome);
// wrangler tail's outcome names where they mean the same; sproutd's own refusals otherwise.
static const char* refusal_outcome(const Request& req,const char* text){
  if(!strcmp(text,"app suspended"))return "suspended";
  if(!strcmp(text,"app queue full"))return "queueFull";
  if(!strcmp(text,"rate limited"))return "rateLimited";
  return req.outcome?req.outcome:"unavailable";
}
// B19: per WebSocket (uWS user data). `app` is cleared once the worker side is gone.
struct App;
struct WsData {App* app=nullptr;uint32_t id=0;size_t unacked=0;bool paused=false;int events=0;
  // Hibernation (2026-11-01): the app marked the socket hibernatable, so it does not keep the
  // worker resident; its auto-response is answered here without waking it.
  bool hib=false;std::string auto_req,auto_res;
  // Messages over the window (read while paused, see BODY_HARD) wait here: text flag, bytes.
  std::deque<std::pair<bool,std::string>> held;size_t held_bytes=0;};
using WebSocket=uWS::WebSocket<false,true,WsData>;
// Stops (and restarts) reading a client socket, as uWS's own protected pause() does.
static void ws_pause(WebSocket* ws,bool pause){
  auto* p=(us_poll_t*)ws;auto* loop=us_socket_context_loop(0,us_socket_context(0,(us_socket_t*)ws));auto* d=ws->getUserData();
  if(pause){d->events=us_poll_events(p);us_poll_change(p,loop,0);}
  else us_poll_change(p,loop,LIBUS_SOCKET_READABLE|(ws->getBufferedAmount()?LIBUS_SOCKET_WRITABLE:0)|d->events);
}
// Answer a request that never reached the worker or lost it: the client's response, or a
// trigger's callback.
static void answer(const std::shared_ptr<Request>& req,const char* status,const char* text){
  if(req->app>=0)request_done(*req,atoi(status),refusal_outcome(*req,text));
  req->discard=true;req->waiting.clear();release_body(*req);
  // A paused client (its body over the window) must flow again for the answer to go out.
  if(req->paused && !req->aborted && req->response){req->paused=false;req->response->resume();}
  if(req->internal){auto done=std::move(req->internal);req->internal=nullptr;done(atoi(status));return;}
  req->response->writeStatus(status)->end(text);
}
static bool send_control(int control,long value,int socket,int egress,const std::string& spec,int log=-1);
// After boot every fork-server request (spawn or retire) goes through this queue, so
// the frontend loop never waits on a fork. The fork server answers in order, one at a
// time, so one request is in flight and the rest wait here. A spawn carries the app's
// module, state and secrets paths, so the fork server keeps no app table, and the
// worker's two sockets: requests, and egress.
struct Control:Peer {
  struct Fds {int egress=-1,log=-1;Fds(int e=-1,int l=-1):egress(e),log(l){}};
  // `low`: an extra copy of a busy app (design 048). It waits behind every wake, deploy and retire that is queued, so a copy storm delays a
  // sleeping app's first request by at most the one spawn being served (the fork server answers a spawn once the child is ready: a copy's init, 4 to 13 ms measured);
  // the request that is being served (the front, once sent) is never passed.
  struct Op {long value;int socket;Fds fds;std::string spec;std::function<void(pid_t)> done;bool low=false;};
  std::deque<Op> ops;bool waiting=false;
  void push(Op op){
    if(op.low)ops.push_back(std::move(op));
    else{
      auto at=ops.begin();if(waiting && at!=ops.end())++at;
      while(at!=ops.end() && !at->low)++at;
      ops.insert(at,std::move(op));
    }
    pump();
  }
  void pump(){
    if(waiting || ops.empty())return;
    auto& op=ops.front();if(!send_control(fd,op.value,op.socket,op.fds.egress,op.spec,op.fds.log))failure("fork server unreachable");
    for(int* f:{&op.socket,&op.fds.egress,&op.fds.log})if(*f>=0){close(*f);*f=-1;}
    waiting=true;
  }
  void ready()override{
    for(;;){
      // A pid, and for a spawn the worker's features (B19).
      uint32_t message[2]={0,0};ssize_t n=recv(fd,message,sizeof(message),MSG_DONTWAIT);
      if(n<0 && errno==EINTR)continue;
      if(n<0 && (errno==EAGAIN || errno==EWOULDBLOCK))return;
      if((n!=4 && n!=8) || !waiting)failure("fork server reply");
      pid_t pid;memcpy(&pid,message,sizeof(pid));spawn_features=message[1];
      Op op=std::move(ops.front());ops.pop_front();waiting=false;
      if(op.done)op.done(pid);
      pump();
    }
  }
  void receive(std::string_view)override{}
  void failure(const char* error)override{fprintf(stderr,"native host: %s\n",error);shutdown_host(SIGTERM);}
};
static Control control_channel;
static void retire_async(pid_t pid){control_channel.push({-(long)pid-1,-1,-1,"",nullptr});}
// B10: workers open no sockets (seccomp denies socket(), Landlock every TCP connect).
// Each worker gets its own unix socket to the frontend instead (fd 5, SB_EGRESS_FD).
// fetch() writes "HOST PORT\n"; a frontend thread resolves the name, refuses private
// and reserved addresses with the runtime's own table and message (egress-policy.h,
// generated from the transport), connects and passes the connected socket back. The
// socket a question arrives on says which app asks; nothing the app sends can claim
// another identity. A worker asks one question at a time and waits for the answer.
// ponytail: one policy for every app (`egress-allow`, as SB_EGRESS_ALLOW); per-tenant
// rules (C2), connection limits and byte metering need a control plane.
#include "egress-policy.h"
#include "egress-limit.h"
static std::string egress_allow;
// A3 (design 039, Cloudflare Workers TCP parity): every port but 25, never this host's own addresses (except ports 80 and 443), at most
// 50 new connections a second per app (bursts of 200) and 6 in setup at once, counted per app (`stats`). An address on `egress-allow`
// bypasses the port and own-address rules, as it does the private ranges. Compiled values, no config line: an older sproutd refuses an unknown one.
static std::unordered_map<std::string,std::shared_ptr<egresslimit::Meter>> egress_meters;  // by app id; the frontend's thread only (connect threads hold a copy)
static std::shared_ptr<egresslimit::Meter> egress_meter(const std::string& app){
  auto& m=egress_meters[app];if(!m)m=std::make_shared<egresslimit::Meter>();return m;
}
// One heap object, made before main() and so before the fork server (a bare handful of statics here moved the host's .bss so that every worker dirtied one
// more page of it: +4 KiB a worker, 4 MiB at 1,000 apps, measured 2026-11-25). Never freed.
struct OwnState{
  std::vector<egresslimit::Address> cache;double cache_at=-1e9;std::mutex lock;bool known=false;double failed_logged=-1e9;
  std::vector<egresslimit::Net> deny;  // config egress-deny: more addresses that count as this platform's own (NAT, fleet); read at start
  std::atomic<double> v6_bad_until{0};  // an IPv6 connect failed or timed out: IPv4 first until then
  std::vector<egresslimit::Net> trusted;std::string trusted_text;  // config trusted-proxies: peers whose request headers about the connection (TLS) are believed; read at start
  // S3: takes one end of a service call's socket pair into the frontend's second HTTP context, the one that has no listener (set in main, called on the loop thread).
  std::function<bool(int)> adopt_service;
  bool final_pass_seen=false;  // main: this is the second pass (see final_pass)
};
static OwnState* own_state=new OwnState;  // before main, so before any thread or fork
// Whether a destination on a port other than 80 and 443 is, or may be, this platform's: 0 no, 1 it is, 2 the host's own list is not known.
// The interface list is read again at most every 30 s (a failed read every 2 s). Unknown fails closed: until a read works, no public
// destination is reachable on a port other than 80 and 443, with a line in the log (once a minute).
static int own_address(const unsigned char* bytes,int length){
  OwnState& o=*own_state;
  std::lock_guard<std::mutex> guard(o.lock);
  const double t=now(CLOCK_MONOTONIC);
  if(t-o.cache_at>(o.known?30:2)){
    ifaddrs* list=nullptr;
    if(!getifaddrs(&list)){
      std::vector<egresslimit::Address> found;
      for(auto* it=list;it;it=it->ifa_next){
        if(!it->ifa_addr)continue;
        if(it->ifa_addr->sa_family==AF_INET)found.push_back(egresslimit::normalize((const unsigned char*)&((const sockaddr_in*)it->ifa_addr)->sin_addr,4));
        else if(it->ifa_addr->sa_family==AF_INET6)found.push_back(egresslimit::normalize(((const sockaddr_in6*)it->ifa_addr)->sin6_addr.s6_addr,16));
      }
      freeifaddrs(list);
      if(!found.empty()){o.cache=std::move(found);o.known=true;}  // an empty list is as good as none: lo always has an address
      else o.known=false;
    }else o.known=false;
    o.cache_at=t;
    if(!o.known && t-o.failed_logged>60){o.failed_logged=t;fprintf(stderr,"egress: cannot read this host's interface addresses (getifaddrs); refusing every port but 80 and 443 until it works\n");}
  }
  if(!o.known)return 2;
  return egresslimit::is_own(o.cache,bytes,length) || egresslimit::in_nets(o.deny,bytes,length)?1:0;
}
// The host's one log line for an outbound connection (connect() or fetch()) the frontend refuses (egresslimit::refusal_log): at most one a minute for each app and rule, written to the host's stderr
// from the frontend's thread or a connect thread. Not in the app's log and not in a request line.
static void egress_refusal_log(const std::string& app,egresslimit::Meter& meter,egresslimit::Rule rule,const std::string& host,int port,const std::string& text){
  uint64_t more=0;
  if(meter.refusals.due(rule,now(CLOCK_MONOTONIC),more))fprintf(stderr,"%s\n",egresslimit::refusal_log(app,host,port,rule,text,more).c_str());
}
static std::atomic<int> egress_threads{0};
// Threads: a question holds two (the lookup, which cannot be cancelled, and the one that connects). Past SOFT only an app with at most
// EGRESS_SETUP_UNDER_PRESSURE questions in setup gets more, so a few apps at their cap of 6 cannot take the whole pool; one app alone is capped at 6.
static constexpr int MAX_EGRESS_THREADS=512,EGRESS_SOFT_THREADS=384,EGRESS_SETUP_UNDER_PRESSURE=2;
// One deadline for the whole question (lookup and every connect), at most 4 addresses tried: a name with a hundred blackholed A records
// holds a thread for 10 s, not 100 x 10 s.
static constexpr int EGRESS_TOTAL_MS=10000,EGRESS_CONNECT_MS=10000,EGRESS_FALLBACK_MS=3000,EGRESS_MAX_TRIES=4;
// The app's place in setup, freed when the last thread of the question ends (a lookup that outlives the answer still counts against the app).
struct EgressSlot{std::shared_ptr<egresslimit::Meter> meter;~EgressSlot(){meter->leave();}};
// getaddrinfo has no timeout: it runs on its own thread and the question waits for it only until the deadline. The thread frees its result.
struct Lookup{std::mutex lock;std::condition_variable done_cv;bool done=false;int rc=-1;addrinfo* res=nullptr;bool abandoned=false;};
static std::string egress_connect(const std::string& app,const std::string& host,int port,int& out,int& kind,const std::shared_ptr<EgressSlot>& slot){
  out=-1;kind=2;
  const double deadline=now(CLOCK_MONOTONIC)+EGRESS_TOTAL_MS/1000.0;
  std::string bare=host.size()>2 && host.front()=='[' && host.back()==']'?host.substr(1,host.size()-2):host;
  addrinfo hints{};hints.ai_family=AF_UNSPEC;hints.ai_socktype=SOCK_STREAM;
  auto lookup=std::make_shared<Lookup>();
  egress_threads++;
  try{
    std::thread([lookup,bare,port,hints,slot](){
      addrinfo* res=nullptr;int rc=getaddrinfo(bare.c_str(),std::to_string(port).c_str(),&hints,&res);
      {std::lock_guard<std::mutex> g(lookup->lock);
        if(lookup->abandoned){if(!rc)freeaddrinfo(res);}
        else{lookup->rc=rc;lookup->res=res;lookup->done=true;lookup->done_cv.notify_all();}}
      egress_threads--;
    }).detach();
  }catch(...){egress_threads--;return "no could not resolve "+host;}
  addrinfo* res=nullptr;
  {
    std::unique_lock<std::mutex> g(lookup->lock);
    const auto wait=std::chrono::milliseconds((long)std::max(0.0,(deadline-now(CLOCK_MONOTONIC))*1000));
    if(!lookup->done_cv.wait_for(g,wait,[&]{return lookup->done;})){lookup->abandoned=true;return "no could not resolve "+host+" in time";}
    if(lookup->rc || !lookup->res)return "no could not resolve "+host;
    res=lookup->res;
  }
  std::string refused;int tries=0;egresslimit::Rule rule=egresslimit::Rule::Private;  // the first refusal's reason and rule
  // An address family that does not route (a host with an IPv6 address and no IPv6 path) must not eat the deadline: a family that failed is tried last for a
  // minute, and while an address of another family is left an attempt waits EGRESS_FALLBACK_MS, not the whole deadline.
  std::vector<addrinfo*> order;for(auto* it=res;it;it=it->ai_next)order.push_back(it);
  if(now(CLOCK_MONOTONIC)<own_state->v6_bad_until.load())std::stable_partition(order.begin(),order.end(),[](addrinfo* a){return a->ai_family!=AF_INET6;});
  for(size_t at=0;at<order.size() && out<0 && tries<EGRESS_MAX_TRIES;at++){
    addrinfo* it=order[at];
    char why[512];
    if(sb_egress_refused(host.c_str(),it->ai_addr,why,sizeof(why))){if(refused.empty()){refused=egresslimit::operator_hint(why);rule=egresslimit::Rule::Private;}continue;}
    {
      const bool v4=it->ai_family==AF_INET;
      const unsigned char* bytes=v4?(const unsigned char*)&((const sockaddr_in*)it->ai_addr)->sin_addr:((const sockaddr_in6*)it->ai_addr)->sin6_addr.s6_addr;
      char ip[INET6_ADDRSTRLEN];
      if(inet_ntop(it->ai_family,bytes,ip,sizeof(ip)) && !sb_egress_allowed(ip)){
        if(egresslimit::port_refused(port)){if(refused.empty()){refused=egresslimit::refusal_port(port);rule=egresslimit::Rule::Smtp;}continue;}
        if(!egresslimit::own_port_open(port)){
          const int own=own_address(bytes,v4?4:16);
          if(own==1){if(refused.empty()){refused=egresslimit::refusal_own(host,ip,port);rule=egresslimit::Rule::Own;}continue;}
          if(own==2){if(refused.empty()){refused=egresslimit::refusal_own_unknown(port);rule=egresslimit::Rule::OwnUnknown;}continue;}
        }
      }
    }
    const double left=deadline-now(CLOCK_MONOTONIC);
    if(left<=0)break;
    tries++;
    int fd=socket(it->ai_family,SOCK_STREAM|SOCK_NONBLOCK|SOCK_CLOEXEC,0);if(fd<0)continue;
    int rc=connect(fd,it->ai_addr,it->ai_addrlen);
    if(rc && errno==EINPROGRESS){
      pollfd wait{fd,POLLOUT,0};int error=0;socklen_t length=sizeof(error);
      const double budget=at+1<order.size()?std::min<double>(EGRESS_FALLBACK_MS,left*1000):std::min<double>(EGRESS_CONNECT_MS,left*1000);
      rc=::poll(&wait,1,(int)budget+1)==1 && !getsockopt(fd,SOL_SOCKET,SO_ERROR,&error,&length) && !error?0:-1;
    }
    // The runtime reads and writes blocking, with its own timeouts.
    if(!rc && !fcntl(fd,F_SETFL,fcntl(fd,F_GETFL)&~O_NONBLOCK))out=fd;
    else{if(it->ai_family==AF_INET6)own_state->v6_bad_until.store(now(CLOCK_MONOTONIC)+60);close(fd);}
  }
  freeaddrinfo(res);
  // A connect that was tried and failed is a failure, even when other addresses of the name were refused: refused only when nothing was tried.
  kind=out>=0?0:tries?2:!refused.empty()?1:2;
  if(kind==1)egress_refusal_log(app,*slot->meter,rule,host,port,refused);
  return out>=0?"ok":tries?"no could not connect to "+host:!refused.empty()?"no "+refused:"no could not connect to "+host;
}
static void egress_answer(int socket,std::string text,int fd){
  if(text.size()>500)text.resize(500);
  std::replace(text.begin(),text.end(),'\n',' ');text+='\n';
  char ancillary[CMSG_SPACE(sizeof(int))]={};iovec io{text.data(),text.size()};
  msghdr message{};message.msg_iov=&io;message.msg_iovlen=1;
  if(fd>=0){
    message.msg_control=ancillary;message.msg_controllen=sizeof(ancillary);
    auto* c=CMSG_FIRSTHDR(&message);c->cmsg_level=SOL_SOCKET;c->cmsg_type=SCM_RIGHTS;c->cmsg_len=CMSG_LEN(sizeof(int));memcpy(CMSG_DATA(c),&fd,sizeof(fd));
  }
  // A worker that stopped waiting gets nothing; its runtime then stops asking.
  while(sendmsg(socket,&message,MSG_NOSIGNAL|MSG_DONTWAIT)<0 && errno==EINTR){}
}
struct Egress:Peer {
  std::string app;bool closed=false;
  std::shared_ptr<std::atomic<bool>> asking=std::make_shared<std::atomic<bool>>(false);
  static std::vector<std::unique_ptr<Egress>>& all(){static std::vector<std::unique_ptr<Egress>> v;return v;}
  // A worker's exit closes its end; the entry goes at the next collect, never inside its callback.
  static void collect(){auto& v=all();v.erase(std::remove_if(v.begin(),v.end(),[](auto& e){return e->closed;}),v.end());}
  void receive(std::string_view)override{}
  void failure(const char*)override{if(!closed){closed=true;detach();}}
  void ready()override{
    char buffer[512];
    for(;;){
      ssize_t n=recv(fd,buffer,sizeof(buffer),0);
      if(n<0 && errno==EINTR)continue;
      if(n<0 && (errno==EAGAIN || errno==EWOULDBLOCK))return;
      if(n<=0)return failure("closed");
      input.append(buffer,(size_t)n);
      size_t end=input.find('\n');
      if(end==std::string::npos){if(input.size()>300)return failure("line too long");continue;}
      // A second question before the answer breaks the protocol: the worker loses egress.
      if(*asking || end+1!=input.size())return failure("protocol");
      std::string line=input.substr(0,end);input.clear();ask(line);
    }
  }
  // A service-binding call (see service_tickets). The answer is "ok TICKET" with one end of a socket pair (S3: the other end is the service context's, never the
  // listener's), or "no REASON", which the worker's fetch reports.
  void service_ask(const std::string& hex,int reply){
    auto refuse=[&](const std::string& why){egress_answer(reply,"no "+why,-1);close(reply);};
    std::string binding;
    for(size_t i=0;i+1<hex.size();i+=2){
      auto digit=[](char c)->int{return c>='0' && c<='9'?c-'0':c>='a' && c<='f'?c-'a'+10:-1;};
      int hi=digit(hex[i]),lo=digit(hex[i+1]);if(hi<0 || lo<0){binding.clear();break;}
      binding+=(char)(hi*16+lo);
    }
    if(hex.size()%2 || !valid_binding_name(binding))return refuse("service call refused: bad binding name");
    std::string callee;const std::string why=service_callee(app,binding,callee);
    if(!why.empty())return refuse(why);
    if(service_tickets.size()>=MAX_SERVICE_TICKETS || !own_state->adopt_service)return refuse("service call refused: the host is busy starting calls");
    // One app cannot use every ticket: calls it has started and not yet delivered are capped.
    size_t mine=0;for(auto& [ticket,call]:service_tickets)if(call.caller==app)mine++;
    if(mine>=MAX_SERVICE_TICKETS_PER_APP)return refuse("service call refused: too many calls from this app are starting at once");
    const std::string ticket=random_hex(16);
    if(ticket.empty())return refuse("service call refused: no randomness");
    int pair[2];
    if(socketpair(AF_UNIX,SOCK_STREAM|SOCK_CLOEXEC,0,pair))return refuse("service call failed: no connection");
    fcntl(pair[0],F_SETFL,fcntl(pair[0],F_GETFL)|O_NONBLOCK);  // the frontend's end; the worker's stays blocking, as its connect()ed socket was
    service_tickets[ticket]={app,callee,now(CLOCK_MONOTONIC)+SERVICE_TICKET_TTL};
    if(!own_state->adopt_service(pair[0])){service_tickets.erase(ticket);close(pair[0]);close(pair[1]);return refuse("service call failed: the host cannot take the connection");}
    egress_answer(reply,"ok "+ticket,pair[1]);close(pair[1]);close(reply);
  }
  void ask(const std::string& line){
    size_t space=line.rfind(' ');char* tail=nullptr;
    long port=space==std::string::npos?0:strtol(line.c_str()+space+1,&tail,10);
    std::string host=space==std::string::npos?"":line.substr(0,space);
    bool valid=port>0 && port<65536 && tail && !*tail && !host.empty() && host.size()<=255;
    for(char c:host)valid=valid && (isalnum((unsigned char)c) || (c && strchr(".-_:[]",c)));
    int reply=fcntl(fd,F_DUPFD_CLOEXEC,0);if(reply<0)return failure("dup");
    if(!valid){egress_answer(reply,"no fetch() refused: invalid host or port",-1);close(reply);return;}
    if(!host.compare(0,6,"sbsvc."))return service_ask(host.substr(6),reply);
    // A3: the app's rate first (every question costs a token, a refused one too), then port 25 without a lookup, then the setup cap.
    auto meter=egress_meter(app);
    if(!meter->bucket.take(now(CLOCK_MONOTONIC))){meter->note(meter->rate_limited);egress_refusal_log(app,*meter,egresslimit::Rule::Rate,host,(int)port,egresslimit::refusal_rate());egress_answer(reply,"no "+egresslimit::refusal_rate(),-1);close(reply);return;}
    if(egresslimit::port_refused((int)port) && egress_allow.empty()){meter->note(meter->refused);egress_refusal_log(app,*meter,egresslimit::Rule::Smtp,host,(int)port,egresslimit::refusal_port((int)port));egress_answer(reply,"no "+egresslimit::refusal_port((int)port),-1);close(reply);return;}
    if(!meter->enter()){meter->note(meter->busy);egress_refusal_log(app,*meter,egresslimit::Rule::Setup,host,(int)port,egresslimit::refusal_busy());egress_answer(reply,"no "+egresslimit::refusal_busy(),-1);close(reply);return;}
    auto slot=std::make_shared<EgressSlot>();slot->meter=meter;  // leaves the app's setup when the last thread of this question is done
    // This thread, and the lookup it starts (egress_connect counts that one): past the soft limit an app already holding more than 2 waits.
    const int pool=egress_threads.fetch_add(1);
    if(pool>=MAX_EGRESS_THREADS-1 || (pool>=EGRESS_SOFT_THREADS && meter->setup.load()>EGRESS_SETUP_UNDER_PRESSURE)){egress_threads--;meter->note(meter->busy);egress_refusal_log(app,*meter,egresslimit::Rule::Pool,host,(int)port,"fetch() refused: egress busy");egress_answer(reply,"no fetch() refused: egress busy",-1);close(reply);return;}
    *asking=true;
    std::thread([reply,app=app,host,port,asking=asking,meter,slot](){
      int fd,kind;std::string text=egress_connect(app,host,(int)port,fd,kind,slot);
      meter->note(kind==0?meter->connected:kind==1?meter->refused:meter->failed);
      *asking=false;egress_answer(reply,text,fd);
      if(fd>=0)close(fd);
      close(reply);egress_threads--;
    }).detach();
  }
};
// Returns the worker's end of a new egress socket for app ID (-1 on failure). At boot
// the frontend's end waits in boot_egress until the event loop exists.
static bool egress_loop=false;
static std::vector<std::pair<int,std::string>> boot_egress;
static void attach_egress(int fd,const std::string& id){auto e=std::make_unique<Egress>();e->app=id;e->attach(fd);Egress::all().push_back(std::move(e));}
static int open_log(const std::string& id);
static int open_egress(const std::string& id,int* log=nullptr){
  // S7: with `log`, the worker's log pipe too (-1 when this layout has none); a worker either has both or fails to start.
  int pipe_end=-1;if(log){*log=-1;pipe_end=open_log(id);if(pipe_end==-2)return -1;}
  int pair[2];if(socketpair(AF_UNIX,SOCK_STREAM|SOCK_CLOEXEC,0,pair)){if(pipe_end>=0)close(pipe_end);return -1;}
  if(egress_loop)attach_egress(pair[0],id);else boot_egress.emplace_back(pair[0],id);
  if(log)*log=pipe_end;
  return pair[1];
}
// --reap-ms=N (dynamic template only): a worker with nothing queued or arriving for
// N ms is killed and its cgroup removed; the app's next request forks a fresh one
// from the template while its requests wait in the app queue. Its state directory
// survives; timers and in-memory globals do not.
static double reap_after=0;
static std::unordered_map<std::string,long> host_routes;
// One row per app, from `serve CONFIG` or from the positional benchmark form.
// C5: per-app limits, from the config's `limits` lines or the admin socket; the defaults are
// the fixed budgets every app had before. CPU and wall time are per request; memory is the
// worker cgroup's memory.max, so it applies from the app's next worker.
// storage: the app's data directory quota in bytes (SB_STORAGE_MAX_BYTES; 0 leaves the
// runtime's default, 10 GiB). The runtime refuses writes past it (docs/bindings.md).
// capture: the D1 database (binding name) whose writes the runtime captures as LTX files
// (SB_LTX_ENABLE/SB_LTX_DATABASE, sproutboat-packages #141); empty for none. See
// docs/bindings.md: optional and lazy, and not for blue/green redeploys.
static bool valid_app_id(const std::string& id);
// Storage S1 (design 029, plan 013 phase A and B2), dark: nothing below changes a worker until the config says so.
//   owner-lock on        every worker takes the app-wide storage owner lock (SB_OWNER_LOCK=1; a canary gets deny, SB_OWNER_WAIT_MS 25000)
//   capture-scope ID L   capture every file of kinds L (d1, store, do-sql; a comma list) of app ID as LTX, into a spool beside its state
//   capture-default L    the same for every app without a line of its own
//   ship-group NAME      the spool of each app belongs to this group (mode 2770), so an unprivileged shipper can read and trim it; with `uids`
//                        the state root is given to this group too, mode 0751, so the shipper can list STATE to find the spools (other users only traverse)
//   assets-views DIR     a worker may read DIR/ID (ID = its app id; made 0755 if absent), SB_ASSETS_DIR; off unless written, read at start (not by SIGHUP).
//                        May be written in a drop-in, CONFIG.d/*.conf (src/config-dropin.h), which an older generation never reads
// A scope is carried in AppSpec::capture as "scope:LIST": no binding name contains a colon, so it never collides with the
// older "capture ID DB" form, and every place that copies, compares, saves or hands on the capture text carries it for free.
static bool owner_lock_on=false;
static std::string capture_default;
// Storage S12: `capture-baseline required [epoch N] [since T] [spread S]` in the config (the installer's capture.conf). The word is unknown to a host from before S12,
// which refuses the whole config at its start or reload: that is the generation floor, held on every path (a hand `ln -sfn`, an older installer, the generation-replacement switch). EPOCH is a
// counter the installer raises when capture goes off and on or the scope widens (the marker names it, so an older marker is stale); SINCE (unix seconds) and SPREAD (seconds) pace the
// first pass of every app (an app waits for its own offset in the spread). Carried to the workers as "EPOCH,SINCE,SPREAD" in the spawn spec ("" when the line is absent).
static std::string capture_baseline_text;
// A scope list is kinds (d1, store, do-sql) and, from storage stage S1b, the flag `group`: group commit for that app (the worker gets
// SB_LTX_GROUP=1; the list the runtime and the data helper see names the kinds only). At least one kind is needed.
static bool scope_ok(const std::string& list){
  if(list.empty())return false;
  bool kind=false,group=false,gate=false;
  size_t at=0;while(at<=list.size()){size_t end=list.find(',',at);if(end==std::string::npos)end=list.size();std::string k=list.substr(at,end-at);
    if(k=="group"){if(group)return false;group=true;}else if(k=="gate"){if(gate)return false;gate=true;}else if(k=="d1" || k=="store" || k=="do-sql")kind=true;else return false;
    at=end+1;}
  return kind;
}
// The flag `gate` (storage stage S3): the frontend holds this app's replies, WebSocket messages and the worker's outgoing calls until the
// store confirms what the worker committed (SB_LTX_GATE=1; the runtime counts only from its compatibility date 2026-11-20).
static bool scope_flag(const std::string& list,const char* flag){size_t at=0;while(at<=list.size()){size_t end=list.find(',',at);if(end==std::string::npos)end=list.size();if(list.compare(at,end-at,flag)==0)return true;at=end+1;}return false;}
static bool scope_group(const std::string& list){size_t at=0;while(at<=list.size()){size_t end=list.find(',',at);if(end==std::string::npos)end=list.size();if(list.compare(at,end-at,"group")==0)return true;at=end+1;}return false;}
static std::string scope_kinds(const std::string& list){std::string out;size_t at=0;while(at<=list.size()){size_t end=list.find(',',at);if(end==std::string::npos)end=list.size();std::string k=list.substr(at,end-at);if(k!="group" && k!="gate"){if(!out.empty())out+=',';out+=k;}at=end+1;}return out;}
static bool is_scope(const std::string& capture){return capture.compare(0,6,"scope:")==0;}
struct AppSpec {std::string id,module,state,secrets;double cpu=REQUEST_CPU,wall=REQUEST_WALL;long memory=33554432;double rate=0,burst=0;long storage=0;std::string capture;
  // Plan 018, Durable Object eviction (the worker's SB_DO_IDLE_MS, SB_DO_MAX, SB_DO_WAIT_MS): do_idle -1 and the others 0 leave the runtime's default.
  long do_idle=-1,do_max=0,do_wait=0;
  // P3: the module as deployed (`module` is then its copy in the version store) and its version.
  std::string source,version;
  // P3 split: a canary runs as its app's tenant (uid, token, state), in its own slot; -1: its own.
  long tenant=-1;
  // Service bindings: binding name -> callee app id on this host (admin `services`, docs/bindings.md).
  std::map<std::string,std::string> services;
  // Static assets of the open daemon (src/assets-serve.h): the frontend answers from this directory before the worker sees the request. The config token
  // (`dir=...,html=...`, assetsrv::encode), empty for none. Only with `sandbox open`.
  std::string assets;
  // Design 048: may this app run extra copies of itself? A property of the VERSION, like a Cloudflare version declaring its Durable Object classes: the deploy
  // says yes (`deploy ID /MODULE copies=1`, the Cloud knowing what the version's config declares), and every deploy starts at no. A redeploy, a rollback and a
  // split never inherit the flag of the version before. 0 no (the default), 1 yes.
  int copies=0;};
static bool valid_binding_name(const std::string& n){if(n.empty() || n.size()>100)return false;for(char c:n)if(!(isalnum((unsigned char)c) || c=='_' || c=='$'))return false;return true;}
// "BINDING=APP,BINDING=APP"; false on a bad entry. "-" is the empty map.
static bool parse_services(const std::string& text,std::map<std::string,std::string>& out){
  out.clear();if(text=="-")return true;
  size_t at=0;
  while(at<=text.size()){
    size_t end=text.find(',',at);if(end==std::string::npos)end=text.size();
    const std::string pair=text.substr(at,end-at);size_t eq=pair.find('=');
    if(eq==std::string::npos || !valid_binding_name(pair.substr(0,eq)) || !valid_app_id(pair.substr(eq+1)) || !out.emplace(pair.substr(0,eq),pair.substr(eq+1)).second || out.size()>MAX_SERVICES)return false;
    at=end+1;if(end==text.size())break;
  }
  return !out.empty();
}
static std::string describe_services(const std::map<std::string,std::string>& m){
  if(m.empty())return "-";std::string out;for(auto& [b,c]:m)out+=(out.empty()?"":",")+b+"="+c;return out;
}
static constexpr long LIMIT_STORAGE_MB_MAX=1l<<20;  // 1 TiB
static constexpr long LIMIT_MEMORY_MIN=LIMIT_MEMORY_MB.lo<<20,LIMIT_MEMORY_MAX=LIMIT_MEMORY_MB.hi<<20;  // bytes; the ranges of cpu-ms, wall-ms and memory-mb are in src/limit-ranges.h, shared with `sproutd serve`
// "cpu-ms N", "wall-ms N", "memory-mb N" pairs, applied to spec; false on a bad pair.
static bool parse_limits(const std::vector<std::string>& w,size_t from,AppSpec& spec,bool admin=false){
  if(from>=w.size() || (w.size()-from)%2)return false;
  AppSpec out=spec;
  for(size_t i=from;i<w.size();i+=2){
    char* e;long v=strtol(w[i+1].c_str(),&e,10);if(*e)return false;
    if(w[i]=="cpu-ms" && limit_in_range(LIMIT_CPU_MS,v))out.cpu=v/1000.0;
    else if(w[i]=="wall-ms" && limit_in_range(LIMIT_WALL_MS,v))out.wall=v/1000.0;
    else if(w[i]=="memory-mb" && limit_in_range(LIMIT_MEMORY_MB,v))out.memory=v<<20;
    else if(w[i]=="storage-mb" && v>=1 && v<=LIMIT_STORAGE_MB_MAX)out.storage=v<<20;
    else if(w[i]=="do-idle-ms" && (v==0 || (v>=100 && v<=600000)))out.do_idle=v;  // how long an idle object stays in memory; 0 keeps every object
    else if(w[i]=="objects" && v>=1 && v<=100000)out.do_max=v;                    // most Durable Objects awake in the worker
    else if(w[i]=="do-wait-ms" && v>=10 && v<=600000)out.do_wait=v;               // how long an object's first event waits for a slot before it fails
    else if(admin && w[i]=="copies" && v==0)out.copies=0;                         // 048: the off switch of the running version; "yes" only comes with a deploy (copies=1)
    else return false;
  }
  spec=out;return true;
}
// C6: "rate ID N [BURST]": at most N requests a second, BURST at once (default N, at least
// 1); N 0 lifts the limit. False on a bad line.
static bool parse_rate(const std::vector<std::string>& w,size_t from,AppSpec& spec){
  if(w.size()<from+1 || w.size()>from+2)return false;
  char* e;double rate=strtod(w[from].c_str(),&e);if(*e || !(rate>=0) || rate>100000)return false;
  double burst=std::max(rate,1.0);
  if(w.size()==from+2){burst=strtod(w[from+1].c_str(),&e);if(*e || !(burst>=1) || burst>100000)return false;}
  spec.rate=rate;spec.burst=rate>0?burst:0;return true;
}
// The Durable Object keys, only when set (an app that never sets them prints and saves what it always did).
static std::string do_limits(const AppSpec& spec){
  return (spec.do_idle>=0?" do-idle-ms "+std::to_string(spec.do_idle):std::string())+(spec.do_max>0?" objects "+std::to_string(spec.do_max):std::string())+(spec.do_wait>0?" do-wait-ms "+std::to_string(spec.do_wait):std::string());
}
static std::string describe_limits(const AppSpec& spec){
  return "cpu-ms="+std::to_string((long)(spec.cpu*1000+0.5))+" wall-ms="+std::to_string((long)(spec.wall*1000+0.5))+" memory-mb="+std::to_string(spec.memory>>20)+(spec.storage?" storage-mb="+std::to_string(spec.storage>>20):std::string())+(spec.do_idle>=0?" do-idle-ms="+std::to_string(spec.do_idle):std::string())+(spec.do_max>0?" objects="+std::to_string(spec.do_max):std::string())+(spec.do_wait>0?" do-wait-ms="+std::to_string(spec.do_wait):std::string())+(spec.copies==1?" copies=1":std::string());
}
// S7: with `disk-quota on|required` an app with no `storage-mb` is told the host's default (not the runtime's 10 GiB), and none is told more
// than the host's maximum, so the runtime's own check (the clear error) always trips before the kernel's hard limit does. 0: the runtime's default.
static long disk_quota_default=0,disk_quota_max=0;
static long effective_storage(const AppSpec& spec){
  long bytes=spec.storage>0?spec.storage:disk_quota_default;
  if(disk_quota_max>0 && bytes>disk_quota_max)bytes=disk_quota_max;
  return bytes;
}
// Design 048: whether an app may have copies: its running version's flag (the deploy's). There is no host default.
static bool copies_eligible(const AppSpec& spec){return spec.copies==1;}
// The spawn's last field: where the worker's cgroup goes. "" is today's flat ROOT/app-N-GEN. With copies on and an app that may have them, the app's group
// ROOT/app-N holds a leaf per worker, and its cpu.max (percent of one core, 0 none) is what every copy of the app shares: the per-worker allowance times
// the most copies. "c" after the number marks an extra copy (the fork server then does not make it the app's data-helper group). A canary stays flat.
static std::string copies_layout(const AppSpec& spec,bool copy){
  if(!cgroup_on || copies_state->tune.app_max<=1 || !copies_eligible(spec) || spec.tenant>=0)return "";
  return std::to_string(app_cpu_percent>0?app_cpu_percent*copies_state->tune.app_max:0)+(copy?"c":"");
}
// SLOT: the slot the worker is spawned in; the pair it gets is its tenant's (a canary's app's). COPY: an extra copy of the app in SLOT.
static std::string encode(const AppSpec& spec,long slot,bool copy=false){std::string s=spec.module;s+='\0';s+=spec.state;s+='\0';s+=spec.secrets;s+='\0';s+=std::to_string(spec.memory);s+='\0';s+=std::to_string(effective_storage(spec));s+='\0';s+=spec.capture;s+='\0';s+=std::to_string(spec.tenant);s+='\0';s+=std::to_string(spec.do_idle);s+='\0';s+=std::to_string(spec.do_max);s+='\0';s+=std::to_string(spec.do_wait);s+='\0';s+=owner_lock_on?(spec.tenant>=0?"deny":"1"):"";s+='\0';s+=ship_gid>=0?std::to_string(ship_gid):"";s+='\0';
  const SlotTokens& tokens=slot_tokens(spec.tenant>=0?spec.tenant:slot);s+=tokens.trigger;s+='\0';s+=tokens.edge;s+='\0';s+=copies_layout(spec,copy);s+='\0';s+=capture_baseline_text;s+='\0';s+=std::to_string((long)(spec.cpu*1000+0.5));s+='\0';return s;}
static constexpr size_t MAX_SPEC=3*4096;
static std::vector<AppSpec> app_specs;
// `capture ID DB` from the config, kept by id: an app removed and deployed again through
// the admin socket keeps capturing (a new deploy otherwise starts from defaults).
static std::unordered_map<std::string,std::string> configured_capture;
static std::unordered_map<std::string,long> app_ids;
static bool path_routing=true;
static std::string admin_path;
// `data-helper PATH` (the config): the binary the admin verb `data-exec` runs as an app's own uid (the host agent's D1 and R2
// data routes). Empty: the verb answers an error and the agent's routes answer 503.
static std::string data_helper;
// B21: each app's stdout and stderr (console output, uncaught errors, the worker's own
// failure messages) go to STATE.log, next to its state directory and outside it.
// S7: the host writes that file, never the tenant. A worker's stdout and stderr are a
// pipe whose read end the frontend holds (LogPipe below), so the tenant has no descriptor on
// the file at all: the frontend appends, and rotates by rename when the file reaches log_max
// (the old copy-and-truncate stalled the event loop for as long as the copy took, and a
// writer between two checks could add any amount). The file is at most log_max plus the chunk
// being appended (64 KiB), and its rotated part STATE.log.1 the same, so an app keeps at most
// about twice that; the cap is the config's `log-max BYTES` (default 8 MiB).
// `log-rate BYTES` (default 4 MiB) is what one app's output may take each second, and the
// frontend as a whole takes 16 times that: past it the frontend stops reading the pipe, the
// pipe fills, and the worker's write waits (the app slows, nothing else does).
// `log-max-age DAYS` (default 7, Workers Logs' paid retention; 0 for none) bounds lines in
// time too: the log is rotated once half that has passed since the last rotation, and a
// rotated part older than half is deleted, so no line is kept longer than DAYS.
// `request-log on` also appends one line per request (Workers Logs' invocation logs; off
// by default, as `observability.enabled` is).
// Logs step 2: each stored line starts with `@<epoch ms> ` (src/log-stamp.h), and a request line ends with cpu=, event= and detail= fields.
static off_t log_max=8<<20;
static double log_max_age=7*86400.0;
static double log_rate=4.0*(1<<20);
static bool request_log=false;
static std::string log_path(const std::string& state){return state+".log";}
// Appends to STATE.log and rotates it first when it has reached log_max. Returns how many bytes were written (log_append: whether all of them were); fewer than
// LENGTH means a disk full, a quota or a path that is not ours, and the caller drops the rest, since the writer must never wait on a log.
static size_t log_write(const std::string& state,const char* data,size_t length,bool needs_state=false){
  const std::string path=log_path(state);
  // A worker's last lines can arrive after `purge` removed the app: no state directory, no log (it would be an orphan).
  if(needs_state){struct stat s;if(stat(state.c_str(),&s))return 0;}
  for(int attempt=0;attempt<2;attempt++){
    int fd=open(path.c_str(),O_WRONLY|O_APPEND|O_CREAT|O_CLOEXEC|O_NOFOLLOW,0600);if(fd<0)return 0;
    struct stat st;
    if(!fstat(fd,&st) && st.st_size>=log_max && attempt==0){close(fd);if(rename(path.c_str(),(path+".1").c_str())){}continue;}  // past the cap: the rotated part is replaced
    ssize_t n=-1;do n=write(fd,data,length);while(n<0 && errno==EINTR);
    close(fd);return n>0?(size_t)n:0;
  }
  return 0;
}
static bool log_append(const std::string& state,const char* data,size_t length,bool needs_state=false){return log_write(state,data,length,needs_state)==length;}
// Age and size rotation, from each app's check (every 10 s). Rotation is a rename: nothing holds the file open, so nothing follows it.
static void cap_log(const std::string& state){
  const std::string path=log_path(state);struct stat st,old;
  if(stat(path.c_str(),&st))return;
  const bool rotated=!stat((path+".1").c_str(),&old);const double t=now(CLOCK_REALTIME),half=log_max_age/2;
  if(rotated && log_max_age>0 && t-(double)old.st_mtime>half && unlink((path+".1").c_str())){}
  // Without a rotated part the log's age counts from its creation (statx birth time; when
  // the filesystem has none, from the first check, as a rotated part's absence then means
  // nothing older has been kept).
  double started=rotated?(double)old.st_mtime:t;
  if(!rotated){struct statx sx;if(!statx(AT_FDCWD,path.c_str(),0,STATX_BTIME,&sx) && (sx.stx_mask&STATX_BTIME))started=(double)sx.stx_btime.tv_sec;}
  if(st.st_size<=log_max && !(log_max_age>0 && st.st_size>0 && t-started>half))return;
  if(rename(path.c_str(),(path+".1").c_str())){}
}
// A line from sproutd itself in an app's log (B22: a cron run that was skipped or failed).
static void app_log(const std::string& state,const std::string& line){
  const std::string text=log_stamp::of((long long)epoch_ms())+"sproutd: "+line+"\n";log_append(state,text.data(),text.size());
}
// The read end of one worker's stdout and stderr. The poll is level-triggered, so a pipe that still holds data after one pass is
// read again on the next turn of the loop; each pass takes at most the app's tokens (log_rate a second, refilled on the 100 ms
// tick) and the frontend's. With none left the pipe is not polled until the tick gives some: the worker is the one that waits.
static bool log_piped=false;      // serve mode: workers write to pipes (a benchmark layout has no state root and keeps the file)
static double log_global_tokens=0;
static constexpr double LOG_GLOBAL_FACTOR=16;
struct LogPipe:Peer {
  std::string state;double tokens=0;bool paused=false,done=false,mid=false;  // mid: the last chunk ended inside a line, which the next one continues
  static std::vector<std::unique_ptr<LogPipe>>& all(){static std::vector<std::unique_ptr<LogPipe>> v;return v;}
  static double burst(){return std::max(log_rate>0?log_rate/4:0.0,65536.0);}
  void receive(std::string_view)override{}
  void failure(const char*)override{finish();}
  // A worker that ended mid-line: the line is closed, so the next worker's first line (or the host's) does not join it.
  void finish(){if(!done){done=true;detach();if(mid){mid=false;log_append(state,"\n",1,true);}}}
  void ready()override{pump(true);}
  void pause(){if(!paused && poll){paused=true;us_poll_change(poll,(us_loop_t*)uWS::Loop::get(),0);}}
  void resume(){if(paused && poll){paused=false;us_poll_change(poll,(us_loop_t*)uWS::Loop::get(),LIBUS_SOCKET_READABLE);}}
  // `limited` false: read what is there regardless of the budget (a request's console lines before its tail event; one chunk).
  void pump(bool limited){
    if(done || fd<0)return;
    char buffer[65536];
    for(int pass=0;pass<8;pass++){
      size_t allow=sizeof(buffer);
      if(limited && log_rate>0){
        const double room=std::min(tokens,log_global_tokens);
        if(room<1){pause();return;}
        allow=(size_t)std::min<double>((double)allow,room);
      }
      ssize_t n=read(fd,buffer,allow);
      if(n<0 && errno==EINTR)continue;
      if(n<0 && (errno==EAGAIN || errno==EWOULDBLOCK))return;
      if(n<=0){finish();return;}
      if(limited){tokens-=(double)n;log_global_tokens-=(double)n;}
      const bool mid_before=mid;
      const std::string stamped=log_stamp::lines(buffer,(size_t)n,mid,(long long)epoch_ms());
      // The stamps make a chunk longer than what was read; it is appended in pieces of at most 64 KiB, each checked against log-max, so the file still passes the cap by no more than one 64 KiB append.
      size_t wrote=0;
      for(size_t at=0;at<stamped.size();at+=65536){
        const size_t piece=std::min<size_t>(65536,stamped.size()-at),w=log_write(state,stamped.data()+at,piece,true);
        wrote+=w;if(w<piece)break;
      }
      // `mid` says whether the FILE ends inside a line, so it comes from what was written, not from what was read: after a refused or partial append the next chunk
      // must neither start an unstamped line (an app could put a stamp of its own there) nor stamp the middle of one.
      mid=wrote==0?mid_before:stamped[wrote-1]!='\n';
      if((size_t)n<allow)return;
      if(!limited)return;
    }
  }
  static void drain(const std::string& state){for(auto& p:all())if(!p->done && p->state==state)p->pump(false);}
  // Every 100 ms: refill, resume what waited, forget what ended.
  static void tick(){
    auto& v=all();
    if(log_rate>0){
      log_global_tokens=std::min(log_global_tokens+log_rate*LOG_GLOBAL_FACTOR*0.1,log_rate*LOG_GLOBAL_FACTOR*0.25);
      for(auto& p:v)p->tokens=std::min(p->tokens+log_rate*0.1,burst());
    }
    for(auto& p:v)if(p->paused && !p->done && (log_rate<=0 || (p->tokens>=1 && log_global_tokens>=1))){p->resume();p->pump(true);}
    v.erase(std::remove_if(v.begin(),v.end(),[](auto& p){return p->done;}),v.end());
  }
};
static bool log_loop=false;
static std::vector<std::pair<int,std::string>> boot_logs;
static void attach_log(int fd,const std::string& state){auto p=std::make_unique<LogPipe>();p->state=state;p->tokens=LogPipe::burst();p->attach(fd);LogPipe::all().push_back(std::move(p));}
// The worker's end of a new log pipe for app ID (-1: the worker opens the file itself, as a benchmark layout does). At boot the
// frontend's end waits in boot_logs until the event loop exists.
static int open_log(const std::string& id){
  if(!log_piped || state_root.empty())return -1;
  int pair[2];if(pipe2(pair,O_CLOEXEC))return -2;
  const std::string state=state_root+"/"+id;
  if(log_loop)attach_log(pair[0],state);else boot_logs.emplace_back(pair[0],state);
  return pair[1];
}
// The last `lines` lines of an app's log (and its rotated part when the log is short).
// CAP bytes at most are read from the end of each of the two files (1 MiB for the last lines; a time window reads with log_read_cap() and read_tail instead).
static std::string log_text(const std::string& state,off_t cap){
  std::string text;
  for(const std::string& path:{log_path(state)+".1",log_path(state)}){
    int fd=open(path.c_str(),O_RDONLY|O_CLOEXEC);if(fd<0)continue;
    struct stat st;off_t from=0;if(!fstat(fd,&st) && st.st_size>cap)from=st.st_size-cap;
    char buffer[65536];ssize_t n;if(lseek(fd,from,SEEK_SET)==from)while((n=read(fd,buffer,sizeof(buffer)))>0)text.append(buffer,(size_t)n);close(fd);
  }
  return text;
}
static std::vector<std::string> log_tail(const std::string& state,size_t lines){
  const std::string text=log_text(state,1<<20);
  std::vector<std::string> out;size_t end=text.size();
  if(end && text[end-1]=='\n')end--;
  while(out.size()<lines && end>0){size_t start=text.rfind('\n',end-1);size_t from=start==std::string::npos?0:start+1;out.push_back(text.substr(from,end-from));if(start==std::string::npos)break;end=start;}
  std::reverse(out.begin(),out.end());return out;
}
static std::string json_string(const std::string& in){
  std::string out="\"";
  for(unsigned char c:in){if(c=='"' || c=='\\'){out+='\\';out+=(char)c;}else if(c<0x20){char b[8];snprintf(b,sizeof(b),"\\u%04x",c);out+=b;}else out+=(char)c;}
  return out+"\"";
}
// `logs ID N since MS`: a time window of the stored lines, a page at a time (log_stamp::window). The JSON reply:
// {"lines":[...],"more":false} or {"lines":[...],"more":true,"until":MS,"skip":K} with the cursor of the next older page.
static constexpr size_t LOGS_PAGE_BYTES=1<<20;
// The most one windowed page reads: a log and its rotated part hold up to twice log-max, but a page reads from the end and stops at its `since`, so it
// reaches that far only for an old window or a deep cursor. The cap keeps one `logs` verb (it runs on the event loop) to about 1.5 log-max, and a window
// that needs more is cut at the cap, as it always was.
static size_t log_read_cap(){return (size_t)std::max<off_t>(log_max,1<<20)*3/2;}
static std::string log_window_reply(const std::string& state,size_t lines,long long since,long long until,size_t skip){
  const size_t cap=log_read_cap();size_t budget=std::min<size_t>(256<<10,cap);
  log_stamp::Page page;
  for(;;){
    bool whole=true;const std::string text=log_stamp::read_tail(log_path(state),budget,whole);
    page=log_stamp::window(text,lines,LOGS_PAGE_BYTES,since,until,skip,whole);
    if(!page.incomplete || whole || budget>=cap)break;
    budget=std::min<size_t>(budget*4,cap);
  }
  std::string out="ok {\"lines\":[";bool first=true;
  for(const auto& line:page.lines){if(!first)out+=",";first=false;out+=json_string(line);}
  out+=page.more?"],\"more\":true,\"until\":"+std::to_string(page.until)+",\"skip\":"+std::to_string(page.skip)+"}":"],\"more\":false}";
  return out;
}
// P3: version ids are the first 16 hex digits of a module's SHA-256 (FIPS 180-4).
// (sha256_hex is in src/sha256.h)
// P3: every module an app is deployed with is copied to STATE/ID.versions/VID.so (0711 and
// 0644: the app's uid reads its module; Landlock still limits it to that one file) before its
// worker loads it, so a module rewritten at its source path changes no stored version.
// STATE/ID.versions/index has one line per version, oldest first: VID UPLOADED_MS SECRETS|- ABI|-.
// ABI (plan 002): the generation the module was built for, 8 lowercase hex, or - when unknown (a line
// of three fields, written before tags, reads as -). `versions-keep N` (default 10) keeps the newest N
// and any in use, and the newest version of up to two other ABIs (the swap's payload and its rollback);
// 0 stores nothing.
static long versions_keep=10;
// `bad`: when the daemon rolled this version back by itself (design 023): the 5th field of its index line, `rolledback:MS`. A version marked so
// is never the default target of a rollback, and the agent does not deploy it again; deploying it by hand clears the mark.
struct Version {std::string id;long long uploaded=0;std::string secrets,abi;long long bad=0;};
// The ABI this daemon's generation was built as (the `abi` config line, else the generation's manifest.json):
// "" when unknown, and then none of plan 002's behaviour applies. Always the first 8 hex digits, as the Cloud writes it.
static std::string daemon_abi;
static std::string abi_normalize(std::string text){
  if(text.size()<8 || text.size()>64)return "";
  for(char& c:text){if(!isxdigit((unsigned char)c))return "";c=(char)tolower((unsigned char)c);}
  return text.substr(0,8);
}
// `abi` of DIR/../manifest.json (DIR is the config's `runtime`, generation/native-host), "" when there is none.
static std::string manifest_abi(const std::string& runtime){
  FILE* f=fopen((runtime+"/../manifest.json").c_str(),"r");if(!f)return "";
  std::string text;char buffer[4096];size_t n;while((n=fread(buffer,1,sizeof(buffer),f))>0 && text.size()<(1u<<20))text.append(buffer,n);fclose(f);
  size_t at=text.find("\"abi\"");if(at==std::string::npos)return "";
  at=text.find(':',at);if(at==std::string::npos)return "";
  at=text.find('"',at);if(at==std::string::npos)return "";
  size_t end=text.find('"',at+1);if(end==std::string::npos)return "";
  return abi_normalize(text.substr(at+1,end-at-1));
}
static std::string versions_dir(const std::string& id){return state_root+"/"+id+".versions";}
static std::string version_module(const std::string& id,const std::string& vid){return versions_dir(id)+"/"+vid+".so";}
// A stored module is read once (the copy, a rollback's load); the page cache must not keep a second copy of every version of every app. DONTNEED drops only clean,
// unmapped pages. Best effort: a failure changes nothing. Never opens a link or waits on a pipe: the directory is the daemon's, but this runs on the frontend's thread.
static void drop_page_cache(const char* path){
  int fd=open(path,O_RDONLY|O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK);if(fd<0)return;
  struct stat st;if(!fstat(fd,&st) && S_ISREG(st.st_mode))posix_fadvise(fd,0,0,POSIX_FADV_DONTNEED);
  close(fd);
}
// Every stored module of one app but the versions in KEEP (ids): those run, or are about to, and a worker reads its whole module back, so dropping it only costs a disk read
// (a deploy's spawn, a restart's first request). Read from the directory, not the index.
static void drop_version_caches(const std::string& id,const std::vector<std::string>& keep={}){
  const std::string dir=versions_dir(id);DIR* d=opendir(dir.c_str());if(!d)return;
  while(auto* e=readdir(d)){
    const size_t n=strlen(e->d_name);if(n<=3 || strcmp(e->d_name+n-3,".so") || (e->d_type!=DT_REG && e->d_type!=DT_UNKNOWN))continue;
    const std::string name(e->d_name,n-3);if(std::find(keep.begin(),keep.end(),name)!=keep.end())continue;
    drop_page_cache((dir+"/"+e->d_name).c_str());
  }
  closedir(d);
}
static void drop_version_caches_later(const std::string& id);
static std::vector<Version> read_versions(const std::string& id){
  std::vector<Version> out;FILE* f=fopen((versions_dir(id)+"/index").c_str(),"r");if(!f)return out;
  char line[4096];
  while(fgets(line,sizeof(line),f)){
    char vid[64],secrets[4000],abi[64]="-",mark[64]="";long long ms;
    const int got=sscanf(line,"%63s %lld %3999s %63s %63s",vid,&ms,secrets,abi,mark);
    if(got>=3)out.push_back({vid,ms,strcmp(secrets,"-")?secrets:"",got>=4?abi_normalize(abi):"",got==5 && !strncmp(mark,"rolledback:",11)?atoll(mark+11):0});
  }
  fclose(f);return out;
}
static bool write_versions(const std::string& id,const std::vector<Version>& list){
  const std::string dir=versions_dir(id);
  std::string text;for(auto& v:list)text+=v.id+" "+std::to_string(v.uploaded)+" "+(v.secrets.empty()?"-":v.secrets)+" "+(v.abi.empty()?"-":v.abi)+(v.bad?" rolledback:"+std::to_string(v.bad):"")+"\n";
  const std::string tmp=dir+"/index.tmp";int fd=open(tmp.c_str(),O_WRONLY|O_CREAT|O_TRUNC|O_CLOEXEC,0600);
  bool ok=fd>=0 && write(fd,text.data(),text.size())==(ssize_t)text.size();if(fd>=0)close(fd);
  return ok && !rename(tmp.c_str(),(dir+"/index").c_str());
}
// Copies SOURCE into the store; returns the version id, or "" (with `error` set).
static std::string store_version(const std::string& id,const std::string& source,const std::string& secrets,const std::string& abi,const std::vector<std::string>& in_use,std::string& error){
  const std::string dir=versions_dir(id);
  if(mkdir(dir.c_str(),0711) && errno!=EEXIST){error="cannot create "+dir;return "";}
  int in=open(source.c_str(),O_RDONLY|O_CLOEXEC);if(in<0){error="cannot read "+source;return "";}
  std::string data;char buffer[65536];ssize_t n;
  while((n=read(in,buffer,sizeof(buffer)))>0){data.append(buffer,(size_t)n);if(data.size()>(256u<<20)){close(in);error="module over 256 MiB";return "";}}
  close(in);if(n<0){error="cannot read "+source;return "";}
  const std::string vid=sha256_hex(data).substr(0,16),path=version_module(id,vid);
  if(access(path.c_str(),R_OK)){
    const std::string tmp=path+".tmp";int out=open(tmp.c_str(),O_WRONLY|O_CREAT|O_TRUNC|O_CLOEXEC,0644);
    bool ok=out>=0 && fchmod(out,0644)==0 && write(out,data.data(),data.size())==(ssize_t)data.size() && !fsync(out);if(out>=0)close(out);
    if(!ok || rename(tmp.c_str(),path.c_str())){unlink(tmp.c_str());error="cannot write "+path;return "";}
  }
  auto list=read_versions(id);
  if(list.empty() || list.back().id!=vid || list.back().secrets!=secrets)list.push_back({vid,(long long)epoch_ms(),secrets,abi});
  else{if(!abi.empty())list.back().abi=abi;list.back().bad=0;}  // the same module again: it learns its tag, and a deploy by hand clears a rollback mark
  // Prune: the newest versions_keep distinct ids, any in use, and (plan 002) the newest version of each of up to two ABIs
  // other than this daemon's: the next generation's staged module and the previous generation's rollback.
  std::vector<std::string> other;std::vector<std::string> protect;
  if(!daemon_abi.empty())for(auto it=list.rbegin();it!=list.rend() && other.size()<2;++it)
    if(!it->abi.empty() && it->abi!=daemon_abi && std::find(other.begin(),other.end(),it->abi)==other.end()){other.push_back(it->abi);protect.push_back(it->id);}
  std::vector<Version> kept;std::vector<std::string> ids;
  for(auto it=list.rbegin();it!=list.rend();++it){
    const bool listed=std::find(ids.begin(),ids.end(),it->id)!=ids.end();
    if(listed){kept.push_back(*it);continue;}
    if((long)ids.size()<versions_keep || std::find(in_use.begin(),in_use.end(),it->id)!=in_use.end() || std::find(protect.begin(),protect.end(),it->id)!=protect.end() || it->id==vid){ids.push_back(it->id);kept.push_back(*it);}
  }
  std::reverse(kept.begin(),kept.end());
  if(!write_versions(id,kept)){error="cannot write the version index";return "";}
  for(auto& v:list)if(std::find(ids.begin(),ids.end(),v.id)==ids.end())unlink(version_module(id,v.id).c_str());
  // The older copies, but not the new one (written and synced above; its worker reads it all in a moment) nor the ones in use. A version that ran until an earlier deploy was
  // mapped by its worker, and the pages it touched stay in the cache after the worker is gone: dropped here, or after the drain for the one this deploy replaces.
  {std::vector<std::string> keep=in_use;keep.push_back(vid);drop_version_caches(id,keep);}
  return vid;
}
// The module a deploy names becomes a stored version (versions-keep > 0) and SPEC loads the
// copy. `keep`: versions in use that pruning must leave.
static bool stage_version(AppSpec& spec,const std::vector<std::string>& keep,std::string& error,const std::string& tag=""){
  spec.source=spec.module;spec.version.clear();
  if(versions_keep<=0)return true;
  const std::string vid=store_version(spec.id,spec.source,spec.secrets,tag.empty()?daemon_abi:tag,keep,error);if(vid.empty())return false;
  spec.module=version_module(spec.id,vid);spec.version=vid;
  drop_version_caches_later(spec.id);  // the version this one replaces is still mapped by its draining worker now
  return true;
}
// B2: `native-host serve CONFIG`, workerd-style. One directive per line, '#' comments,
// relative paths against the config file's directory:
//   runtime DIR          generation: DIR/module-a.so, DIR/libsprout-native.so
//   state DIR            app state in DIR/ID (created)
//   port N               127.0.0.1 and ::1; 0 picks one
//   cgroup on            per-worker cgroups (needs a delegated scope)
//   reap-ms N            idle reaping
//   app-cpu-max P        each app's worker may use P percent of one core (cgroup cpu.max, and a rolling CPU budget that every reply does not reset);
//                        `off` or 0 none. Default 50 with `cgroup on`, none without. Read at start (a SIGHUP does not move it)
//   path-routing on      also serve /ID/... on hosts without a route (diagnostics)
//   app ID MODULE        ID: 1-64 of [A-Za-z0-9_-]
//   host ID HOSTNAME     route; repeatable
//   app-port ID PORT     the app's own listen port, beside its routes (wrangler `dev.port`; src/app-ports.h): from 1024 up, not another app's, on the same addresses as
//                        `port`. A line that is not a port, is below 1024 or names a port another app has is said on stderr (both apps named) and costs that app its port,
//                        nothing else: the config is good and the daemon starts. The daemon's own `port` is no refusal either: the app is reached on it by hostname, no listener
//                        is opened for it. A port another program holds is refused when it is opened (said on stderr, the app is served by hostname without it). Applied at start and by SIGHUP when the line changed. A generation before this one refuses the word:
//                        remove the lines before a rollback
//   secrets ID FILE      NAME=VALUE lines (B11)
//   capture ID DB        capture D1 database DB's writes as LTX files (docs/bindings.md)
//   capture-scope ID L   capture every file of kinds L (d1, store, do-sql) of app ID as LTX, into STATE/ID.ltx (storage S1, docs/bindings.md)
//   capture-default L    the same for every app without its own capture line
//   owner-lock on        one storage owner per app: every worker takes DATA/.owner.lock (a canary: deny)
//   store-gate PATH      the store's gate socket (storage S3): replies of apps whose scope has the flag `gate` wait for its confirmation
//   store-gate-fail-ms N a reply the store has not confirmed after N ms (default 30000) is answered 503
//   store-shards N       the store has N shards and sends its read lease per shard (`S shard 0|1`, storage S4): a request for a gated app whose shard
//                        this host does not serve is answered 503
//   ship-group NAME      the spool is this group's, mode 2770, for an unprivileged shipper; with `uids` STATE is this group's, 0751, too
//   assets-views DIR     a worker may also read DIR/ID (its app's view of the Cloud asset store, kept by the host agent) and gets SB_ASSETS_DIR
//                        (absent: nothing changes; read when the host starts, a SIGHUP does not move it). A line may also be in a drop-in,
//                        CONFIG.d/*.conf (src/config-dropin.h), which a generation that predates it never reads
//   admin PATH           unix socket for deploy/remove/host while running (mode 0600)
//   log-max BYTES        rotate an app's log past this (default 8 MiB)
//   log-max-age DAYS     keep log lines at most this long (default 7; 0 for no limit)
//   request-log on       also log one line per request in the app's log (B21)
//   uids BASE            app N runs as uid/gid BASE+N (D2; needs CAP_SETUID/SETGID/CHOWN)
//   egress-allow LIST    addresses fetch() may reach despite being private (SB_EGRESS_ALLOW)
//   egress-deny LIST     addresses and CIDR ranges that count as this platform's own, besides the interfaces' (a NAT's public address, other hosts of a
//                        fleet): reachable on ports 80 and 443 only. Read at start (not by SIGHUP). Write it in a drop-in: an older generation errors on it.
//   drain-ms N           on SIGTERM, finish in-flight work for at most N ms (default 30000)
//   shutdown-delay-ms N  on the first SIGTERM, keep serving N ms (default 0, at most 120000) before the drain starts, for load balancers that go on
//                        sending connections for a while; a second SIGTERM, or SIGUSR1, starts the drain at once
//   ready-path on|off    GET /ready answers 200 while serving and 503 from the first SIGTERM, for any Host that no app route claims (default off)
//   boot lazy            start apps asleep: each wakes on its first request or trigger
//   abi HEX              this generation's ABI (8 to 64 hex); default: abi in RUNTIME/../manifest.json (plan 002)
// A config stays parseable by the generations before this one (a rollback starts one on the same file): a new directive is an error to them.
// What a swap needs is therefore not in the file but on the command line and in the environment (`serve CONFIG [--handover-required]`, $NOTIFY_SOCKET).
// D-4 (docs/operations.md): SIGHUP re-reads this file and applies what changed. sproutd keeps
// the apps it serves, admin changes included, in STATE/.sproutd/apps, with the config they
// were made on top of in STATE/.sproutd/config, so a restart comes back to the same apps; an
// app whose config lines changed since then follows the config.
struct AppEntry {AppSpec spec;std::vector<std::string> hosts;bool suspended=false,local=false;long slot=-1;std::vector<std::string> crons;std::string split;double split_percent=0;long port=0;};  // port: the app's own listen port (config line `app-port`, src/app-ports.h), 0 for none; not part of same_entry, the saved files or entry_text (see set_app_port)
static bool same_entry(const AppEntry& a,const AppEntry& b){
  const AppSpec &x=a.spec,&y=b.spec;auto ha=a.hosts,hb=b.hosts;std::sort(ha.begin(),ha.end());std::sort(hb.begin(),hb.end());
  return x.module==y.module && x.secrets==y.secrets && x.cpu==y.cpu && x.wall==y.wall && x.memory==y.memory && x.rate==y.rate && x.burst==y.burst && x.storage==y.storage && x.do_idle==y.do_idle && x.do_max==y.do_max && x.do_wait==y.do_wait && x.capture==y.capture && x.services==y.services && x.assets==y.assets && ha==hb;
}
struct Config {
  std::string runtime,state,admin,egress,egress_deny,trusted_proxies,data_helper,abi,capture_default,capture_baseline,ship_group,store_gate,assets_views;double store_gate_fail=30;long store_shards=0;long port=-1,uids=-1;bool cgroup=false,path_routing=false,request_log=false,lazy=false,owner_lock=false,quiet=false;
  double reap=0,log_max_age=7*86400.0,drain=30,shutdown_delay=0,log_rate=4.0*(1<<20);bool ready_path=false;off_t log_max=8<<20;long versions_keep=10;
  // S7: `disk-quota off|on|required` (kernel user quotas on the state filesystem; docs/operations.md, "Disk quota"), what an app with no storage-mb gets, and the most any app may.
  int disk_quota=0;long quota_default_mb=10240,quota_max_mb=1l<<20;
  // B7: `app-cpu-max P`, P percent of one core per app (100 = one core, 0 or `off` = none); unset (-1): 50 with `cgroup on`, none without.
  long app_cpu_max=-1;
  // Design 048 (docs/operations.md, "Copies of a busy app"): `app-copies-max N|auto` copies per app, the primary included (1, the default, is off; auto: one per
  // hardware thread, 16 at most), `host-copies-max N|auto` extra copies on the whole host at once (auto: hardware threads minus one), and for tests and tuning
  // `app-copies-life-ms` / `-idle-ms` / `-memory-spawn` / `-memory-shed`. There is no host default for the per-app flag: it is a property of the deployed version.
  // A generation from before this refuses these words in the main file and in CONFIG.d/*.conf, which it reads, so they are read from CONFIG.d/*.copies only
  // (a file it never opens) and refused anywhere else here: rollback to the generation before this one needs nothing removed.
  long copies_max=1,host_copies_max=-1;bool copies_auto=false,host_copies_auto=true;double copies_life=30,copies_idle=10,copies_mem_spawn=0.85,copies_mem_shed=0.92;
  // `isolation full|any` (src/isolation.h): `full` makes the host refuse to start below full isolation. Prefer SPROUTD_ISOLATION=full in the unit's
  // environment where an older generation may be rolled back to: it refuses this word (a rollback starts it on the same file), never the environment.
  isolation::Pin isolation=isolation::Pin::Any;
  // `sandbox open|hardened`: which provider confines the workers (`hardened` only in a build that has the closed provider; the default is the
  // hardened one there and `open` here; src/sandbox-open.h, src/sandbox-hardened.h). `listen ADDRESS`: the address
  // the frontend binds (default: 127.0.0.1 and ::1); an address that is not loopback gets 127.0.0.1 beside it, which a service call and the host's own checks use.
  // `rlimit-cpu SECONDS` and `rlimit-data MB` tune the open provider's limits (-1: its defaults).
#ifdef SPROUTD_CLOSED_PROVIDER
  bool sandbox_open=false;std::string listen;long rlimit_cpu=-1,rlimit_data=-1;  // default: the hardened provider
#else
  bool sandbox_open=true;std::string listen;long rlimit_cpu=-1,rlimit_data=-1;   // default: the open provider (all this build has)
#endif
  std::vector<AppEntry> apps;
  AppEntry* find(const std::string& id){for(auto& a:apps)if(a.spec.id==id)return &a;return nullptr;}
  const AppEntry* find(const std::string& id)const{for(auto& a:apps)if(a.spec.id==id)return &a;return nullptr;}
};
static bool valid_app_id(const std::string& id){return fork_guard::app_id_ok(id);}
// The config, or (`saved`) one of sproutd's own files in STATE/.sproutd, which add
// `slot ID N`, `suspend ID`, `local ID` and `cron ID EXPR` and hold absolute paths only.
// S9: the words of a config file that are about an app (its lines are the host's app table). The daemon's second pass reads the file without them before it forks the fork server
// (parse_config, SETTINGS_ONLY), so that the fork server, and every worker forked from it, never holds a line of the table in its heap or its stack.
static bool app_word(const char* s,size_t n){
  static const char* const words[]={"app","host","secrets","capture","capture-scope","services","assets","limits","rate","slot","source","version","suspend","local","split","cron","app-port"};
  for(const char* w:words)if(strlen(w)==n && !memcmp(w,s,n))return true;
  return false;
}
static bool parse_config(const std::string& path,Config& c,bool saved,bool settings_only=false){
  FILE* f=fopen(path.c_str(),"r");if(!f){if(!saved)fprintf(stderr,"config: cannot open %s\n",path.c_str());return false;}
  std::string base(path);base=base.find('/')==std::string::npos?".":base.substr(0,base.rfind('/'));
  auto resolve=[&](const std::string& p){return p[0]=='/'?p:base+"/"+p;};
  std::vector<std::vector<std::string>> about;  // lines about an app, applied once every app is known
  bool ok=true;
  // One file's lines: the main config, then (not for sproutd's own saved files) each drop-in of CONFIG.d, all into the same Config.
  auto read_lines=[&](FILE* f,const std::string& file,bool copies_file){
  char raw[4096];int number=0;
  if(settings_only)setvbuf(f,nullptr,_IONBF,0);  // no stdio buffer, which would hold the whole file in the heap after fclose
  while(ok && fgets(raw,sizeof(raw),f)){
    number++;
    if(settings_only){
      // A comment or a line about an app is neither parsed nor copied: it is wiped from the buffer it was read into.
      const char* s=raw+strspn(raw," \t\r\n");
      if(*s=='#' || app_word(s,strcspn(s," \t\r\n"))){explicit_bzero(raw,sizeof(raw));continue;}
    }
    std::string line(raw);line=line.substr(0,line.find('#'));
    std::vector<std::string> w;size_t at=0;
    while((at=line.find_first_not_of(" \t\r\n",at))!=std::string::npos){size_t end=line.find_first_of(" \t\r\n",at);w.push_back(line.substr(at,end-at));at=end;}
    if(w.empty())continue;
    const std::string& k=w[0];
    // The runtime is kept as the directory it is, not the name it was reached by: a unit that runs a `current` symlink must not follow it to the
    // next generation when it is repointed during a swap (plan 002b).
    const bool copies_word=k=="app-copies-max" || k=="host-copies-max" || k=="app-copies-life-ms" || k=="app-copies-memory-spawn" || k=="app-copies-memory-shed" || k=="app-copies-idle-ms";
    if(copies_file && !copies_word)ok=false;  // a .copies file takes the copies words and nothing else
    else if(k=="runtime" && w.size()==2){c.runtime=resolve(w[1]);char* real=realpath(c.runtime.c_str(),nullptr);if(real){c.runtime=real;free(real);}}
    else if(k=="state" && w.size()==2)c.state=resolve(w[1]);
    else if(k=="port" && w.size()==2){char* e;c.port=strtol(w[1].c_str(),&e,10);ok=!*e && c.port>=0 && c.port<=65535;}
    else if(k=="cgroup" && w.size()==2 && (w[1]=="on" || w[1]=="off"))c.cgroup=w[1]=="on";
    else if(k=="reap-ms" && w.size()==2){char* e;c.reap=strtol(w[1].c_str(),&e,10)/1000.0;ok=!*e && c.reap>0;}
    else if(k=="log-max" && w.size()==2){char* e;long v=strtol(w[1].c_str(),&e,10);ok=!*e && v>=4096;if(ok)c.log_max=v;}
    else if(k=="log-max-age" && w.size()==2){char* e;double v=strtod(w[1].c_str(),&e);ok=!*e && v>=0 && v<=3650;if(ok)c.log_max_age=v*86400;}
    else if(k=="log-rate" && w.size()==2){char* e;c.log_rate=strtod(w[1].c_str(),&e);ok=!*e && c.log_rate>=0 && c.log_rate<=(1<<30);}
    else if(k=="disk-quota" && w.size()==2 && (w[1]=="off" || w[1]=="on" || w[1]=="required"))c.disk_quota=w[1]=="off"?0:w[1]=="on"?1:2;
    else if(k=="isolation" && w.size()==2)ok=isolation::parse_pin(w[1],c.isolation);
#ifdef SPROUTD_CLOSED_PROVIDER
    else if(k=="sandbox" && w.size()==2 && (w[1]=="open" || w[1]=="hardened"))c.sandbox_open=w[1]=="open";
#else
    else if(k=="sandbox" && w.size()==2 && (w[1]=="open" || w[1]=="hardened")){
      if(w[1]=="open")c.sandbox_open=true;
      else{fprintf(stderr,"config: `sandbox hardened` needs the closed provider, which this build does not have; use `sandbox open`\n");ok=false;}
    }
#endif
    else if(k=="listen" && w.size()==2){in6_addr a6;in_addr a4;ok=w[1].size()<=45 && (inet_pton(AF_INET,w[1].c_str(),&a4)==1 || inet_pton(AF_INET6,w[1].c_str(),&a6)==1);if(ok)c.listen=w[1];}
    else if(k=="rlimit-cpu" && w.size()==2){char* e;long v=strtol(w[1].c_str(),&e,10);ok=!*e && v>=0 && v<=31536000;if(ok)c.rlimit_cpu=v;}
    else if(k=="rlimit-data" && w.size()==2){char* e;long v=strtol(w[1].c_str(),&e,10);ok=!*e && v>=0 && v<=1048576;if(ok)c.rlimit_data=v;}
    else if(k=="app-cpu-max" && w.size()==2){if(w[1]=="off")c.app_cpu_max=0;else{char* e;long v=strtol(w[1].c_str(),&e,10);ok=!*e && v>=0 && v<=6400;if(ok)c.app_cpu_max=v;}}
    else if(copies_word && !copies_file){
      // Not here: a generation from before design 048 reads this file and refuses a word it does not know, so a rollback would not start.
      fprintf(stderr,"config: %s is not a word of this file: write it in CONFIG.d/NAME.copies (a generation before design 048 would refuse it, and so would not start after a rollback)\n",k.c_str());ok=false;
    }
    else if(k=="app-copies-max" && w.size()==2){if(w[1]=="auto"){c.copies_auto=true;}else{char* e;long v=strtol(w[1].c_str(),&e,10);ok=!*e && v>=1 && v<=64;if(ok){c.copies_max=v;c.copies_auto=false;}}}
    else if(k=="host-copies-max" && w.size()==2){if(w[1]=="auto"){c.host_copies_auto=true;}else{char* e;long v=strtol(w[1].c_str(),&e,10);ok=!*e && v>=0 && v<=1024;if(ok){c.host_copies_max=v;c.host_copies_auto=false;}}}
    else if(k=="app-copies-life-ms" && w.size()==2){char* e;long v=strtol(w[1].c_str(),&e,10);ok=!*e && v>=0 && v<=3600000;if(ok)c.copies_life=v/1000.0;}
    else if(k=="app-copies-memory-spawn" && w.size()==2){char* e;double v=strtod(w[1].c_str(),&e);ok=!*e && v>=0 && v<=1;if(ok)c.copies_mem_spawn=v;}
    else if(k=="app-copies-memory-shed" && w.size()==2){char* e;double v=strtod(w[1].c_str(),&e);ok=!*e && v>=0 && v<=1;if(ok)c.copies_mem_shed=v;}
    else if(k=="app-copies-idle-ms" && w.size()==2){char* e;long v=strtol(w[1].c_str(),&e,10);ok=!*e && v>=0 && v<=3600000;if(ok)c.copies_idle=v/1000.0;}
    else if(k=="disk-quota-default-mb" && w.size()==2){char* e;c.quota_default_mb=strtol(w[1].c_str(),&e,10);ok=!*e && c.quota_default_mb>=1 && c.quota_default_mb<=LIMIT_STORAGE_MB_MAX;}
    else if(k=="disk-quota-max-mb" && w.size()==2){char* e;c.quota_max_mb=strtol(w[1].c_str(),&e,10);ok=!*e && c.quota_max_mb>=1 && c.quota_max_mb<=LIMIT_STORAGE_MB_MAX;}
    else if(k=="request-log" && w.size()==2 && (w[1]=="on" || w[1]=="off"))c.request_log=w[1]=="on";
    else if(k=="path-routing" && w.size()==2 && (w[1]=="on" || w[1]=="off"))c.path_routing=w[1]=="on";
    else if(k=="drain-ms" && w.size()==2){char* e;long v=strtol(w[1].c_str(),&e,10);ok=!*e && v>=0 && v<=900000;c.drain=v/1000.0;}
    else if(k=="shutdown-delay-ms" && w.size()==2){char* e;long v=strtol(w[1].c_str(),&e,10);ok=!*e && v>=0 && v<=120000;c.shutdown_delay=v/1000.0;}
    else if(k=="ready-path" && w.size()==2 && (w[1]=="on" || w[1]=="off"))c.ready_path=w[1]=="on";
    else if(k=="quiet" && w.size()==1)c.quiet=true;  // no start notices but errors (`sproutd serve` without --verbose)
    else if(k=="versions-keep" && w.size()==2){char* e;c.versions_keep=strtol(w[1].c_str(),&e,10);ok=!*e && c.versions_keep>=0 && c.versions_keep<=1000;}
    else if(k=="abi" && w.size()==2){c.abi=abi_normalize(w[1]);ok=!c.abi.empty();}
    else if(k=="boot" && w.size()==2 && (w[1]=="lazy" || w[1]=="eager"))c.lazy=w[1]=="lazy";
    else if(k=="app" && w.size()==3 && valid_app_id(w[1]) && !c.find(w[1])){AppEntry a;a.spec={w[1],resolve(w[2]),"",""};c.apps.push_back(a);}
    else if(k=="admin" && w.size()==2)c.admin=resolve(w[1]);
    else if(k=="data-helper" && w.size()==2)c.data_helper=resolve(w[1]);
    else if(k=="owner-lock" && w.size()==2 && (w[1]=="on" || w[1]=="off"))c.owner_lock=w[1]=="on";
    else if(k=="store-gate" && w.size()==2)c.store_gate=resolve(w[1]);
    else if(k=="store-shards" && w.size()==2){char* e;long v=strtol(w[1].c_str(),&e,10);ok=!*e && v>=1 && v<=4096 && (c.store_shards=v,true);}
    else if(k=="store-gate-fail-ms" && w.size()==2){char* e;long v=strtol(w[1].c_str(),&e,10);ok=!*e && v>=100 && v<=600000 && (c.store_gate_fail=v/1000.0,true);}
    else if(k=="capture-default" && w.size()==2)ok=scope_ok(w[1]) && (c.capture_default=w[1],true);
    else if(k=="capture-baseline" && w.size()>=2 && w.size()%2==0 && w[1]=="required"){
      long v[3]={0,0,0};bool seen[3]={false,false,false};
      for(size_t i=2;i<w.size() && ok;i+=2){const int at=w[i]=="epoch"?0:w[i]=="since"?1:w[i]=="spread"?2:-1;char* e=nullptr;long n=at<0?-1:strtol(w[i+1].c_str(),&e,10);
        ok=at>=0 && !seen[at] && !w[i+1].empty() && !*e && n>=0 && n<=(at==0?1000000000000l:at==1?4000000000l:86400l);if(ok){v[at]=n;seen[at]=true;}}
      if(ok)c.capture_baseline=std::to_string(v[0])+","+std::to_string(v[1])+","+std::to_string(v[2]);
    }
    else if(k=="ship-group" && w.size()==2)ok=w[1].size()<=32 && w[1].find_first_not_of("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")==std::string::npos && (c.ship_group=w[1],true);
    else if(k=="assets-views" && w.size()==2){std::string dir=resolve(w[1]);while(dir.size()>1 && dir.back()=='/')dir.pop_back();ok=dir.size()>1 && dir.size()<=4000 && (c.assets_views=dir,true);}
    else if(k=="uids" && w.size()==2){char* e;c.uids=strtol(w[1].c_str(),&e,10);ok=!*e && c.uids>0;}
    else if(k=="egress-allow" && w.size()==2)c.egress=w[1];
    else if(k=="trusted-proxies" && w.size()==2){std::vector<egresslimit::Net> nets;std::string bad;ok=egresslimit::parse_nets(w[1],nets,bad);if(ok)c.trusted_proxies=w[1];else fprintf(stderr,"config: trusted-proxies: %s is not an address or CIDR range\n",bad.c_str());}
    else if(k=="egress-deny" && w.size()==2){std::vector<egresslimit::Net> nets;std::string bad;ok=egresslimit::parse_nets(w[1],nets,bad);if(ok)c.egress_deny=w[1];else fprintf(stderr,"config: egress-deny: %s is not an address or CIDR range\n",bad.c_str());}
    else if((!saved && k=="app-port" && w.size()==3) || ((k=="host" || k=="secrets" || k=="capture" || k=="capture-scope" || k=="services" || k=="assets") && w.size()==3) || (k=="limits" && w.size()>=4) || (k=="rate" && w.size()>=3) ||
            (saved && (((k=="slot" || k=="source" || k=="version") && w.size()==3) || ((k=="suspend" || k=="local") && w.size()==2) || (k=="split" && w.size()==4) || (k=="cron" && w.size()>=3))))about.push_back(w);
    else ok=false;
    if(!ok)fprintf(stderr,"%s %s:%d: invalid line\n",saved?"state":"config",file.c_str(),number);
  }
  if(settings_only)explicit_bzero(raw,sizeof(raw));
  };
  read_lines(f,path,false);
  fclose(f);
  // Optional drop-ins, `PATH.d/*.conf` (src/config-dropin.h): a bad line in one fails the whole parse, like one in the main file. Relative paths in them are
  // relative to the main config's directory.
  if(ok && !saved){
    std::vector<std::string> files,notes;
    if(!config_dropin::list(path,files,notes)){fprintf(stderr,"config: cannot read %s.d\n",path.c_str());ok=false;}
    for(auto& n:notes)fprintf(stderr,"config: %s\n",n.c_str());
    for(auto& file:files){
      FILE* g=ok?config_dropin::open(file):nullptr;
      if(!g){if(ok)fprintf(stderr,"config: cannot open %s (a link, or writable by its group or by others)\n",file.c_str());ok=false;break;}
      read_lines(g,file,false);fclose(g);
      if(!ok)break;
    }
    // CONFIG.d/*.copies (design 048): the copies words, in files no generation before it ever reads.
    files.clear();notes.clear();
    if(ok && !config_dropin::list(path,files,notes,".copies")){fprintf(stderr,"config: cannot read %s.d\n",path.c_str());ok=false;}
    for(auto& n:notes)fprintf(stderr,"config: %s\n",n.c_str());
    for(auto& file:files){
      FILE* g=ok?config_dropin::open(file):nullptr;
      if(!g){if(ok)fprintf(stderr,"config: cannot open %s (a link, or writable by its group or by others)\n",file.c_str());ok=false;break;}
      read_lines(g,file,true);fclose(g);
      if(!ok)break;
    }
  }
  if(!c.capture_default.empty())for(auto& a:c.apps)if(a.spec.capture.empty())a.spec.capture="scope:"+c.capture_default;
  std::unordered_map<std::string,std::string> taken;std::map<long,std::string> taken_ports;
  for(auto& w:about){
    AppEntry* a=c.find(w[1]);const std::string& k=w[0];bool good=a!=nullptr;
    if(!good){}
    else if(k=="host"){std::string h=normalize_route_key(w[2]);auto t=taken.emplace(h,w[1]);good=t.second || t.first->second==w[1];if(good && t.second)a->hosts.push_back(h);}
    else if(k=="app-port"){
      // An app's own listen port. What can be said without the daemon running is said here, naming both apps; the rest (a port another program holds) when it is opened.
      // A bad or clashing line costs that app its port and nothing else: the config is still good and every other app is served (the daemon never stops for one app's port).
      char* e;const long p=strtol(w[2].c_str(),&e,10);std::string why;
      if(w[2].empty() || *e)why=w[2]+" is not a port (1 to 65535)";
      else why=appports::refusal(p);
      if(why.empty() && !appports::is_main(p,c.port)){auto t=taken_ports.emplace(p,w[1]);if(!t.second && t.first->second!=w[1])why=appports::taken(p,t.first->second,w[1]);}
      if(why.empty())a->port=p;  // the daemon's own port is kept as asked: set_app_port says it needs no listener of its own
      else fprintf(stderr,"config: app-port %s: %s; the app is served by hostname without its port\n",w[1].c_str(),why.c_str());
    }
    else if(k=="secrets")a->spec.secrets=resolve(w[2]);
    else if(k=="capture")good=(valid_app_id(w[2]) || (is_scope(w[2]) && scope_ok(w[2].substr(6)))) && (a->spec.capture=w[2],true);
    else if(k=="capture-scope")good=scope_ok(w[2]) && (a->spec.capture="scope:"+w[2],true);
    else if(k=="services")good=parse_services(w[2],a->spec.services);
    else if(k=="assets"){assetsrv::Conf parsed;std::string why;good=assetsrv::decode(w[2],parsed,why);if(good)a->spec.assets=w[2];else fprintf(stderr,"config: assets of %s: %s\n",w[1].c_str(),why.c_str());}
    else if(k=="limits"){good=parse_limits(w,2,a->spec);if(!good && std::find(w.begin(),w.end(),"copies")!=w.end())fprintf(stderr,"config: `copies` is not a config word: an app may have copies when its deploy says so (deploy ID /MODULE copies=1)\n");}
    else if(k=="rate")good=parse_rate(w,2,a->spec);
    else if(k=="slot"){char* e;a->slot=strtol(w[2].c_str(),&e,10);good=!*e && a->slot>=0 && a->slot<MAX_APPS;}
    else if(k=="source")a->spec.source=w[2];
    else if(k=="version")a->spec.version=w[2];
    else if(k=="suspend")a->suspended=true;
    else if(k=="local")a->local=true;
    else if(k=="split"){char* e;a->split=w[2];a->split_percent=strtod(w[3].c_str(),&e);good=!*e && a->split_percent>0 && a->split_percent<100;}
    else if(k=="cron"){std::string expr;for(size_t i=2;i<w.size();i++)expr+=(i>2?" ":"")+w[i];a->crons.push_back(expr);}
    if(!good){fprintf(stderr,"config: bad %s for %s (unknown app, host taken or bad value)\n",k.c_str(),w[1].c_str());ok=false;}
  }
  if((long)c.apps.size()>MAX_APPS){fprintf(stderr,"config: at most %ld apps\n",MAX_APPS);ok=false;}
  // Storage S3: the flag `gate` holds replies for the store's confirmation; with no store to ask it would hold them for nothing.
  // Static assets are answered by the frontend from a directory the config names: only the open provider (a person's own apps) takes that; the Cloud's edge serves its assets.
  if(!saved)for(auto& a:c.apps)if(!a.spec.assets.empty() && !c.sandbox_open){fprintf(stderr,"config: `assets` of %s needs `sandbox open` (the hardened provider's assets come from the Cloud's store: assets-views)\n",a.spec.id.c_str());ok=false;}
  // The two gate checks below are about the config the operator wrote. A saved file (.sproutd/apps, .sproutd/config) has no store-gate or owner-lock line of its own, so a
  // saved `capture ID scope:...,gate` made them fail and the whole saved state was dropped at the next start: after capture is turned off (which removes those lines) every
  // app deployed through the admin socket was gone.
  if(!saved)for(auto& a:c.apps)if(is_scope(a.spec.capture) && scope_flag(a.spec.capture.substr(6),"gate") && c.store_gate.empty()){fprintf(stderr,"config: app %s has the capture flag gate but there is no store-gate line\n",a.spec.id.c_str());ok=false;}
  // Storage S12: replicated capture (the flag gate) is refused without `owner-lock on`. The baseline pass, and the marker cloud's reseed waits for before it removes a live file,
  // run under the owner lock; without them capture would ship what a deposed leader made as new history. A scope without the flag stays as it was.
  if(!saved)for(auto& a:c.apps)if(is_scope(a.spec.capture) && scope_flag(a.spec.capture.substr(6),"gate") && !c.owner_lock){fprintf(stderr,"config: app %s has the capture flag gate but owner-lock is not on: the baseline pass needs the lock (capture is refused without its marker)\n",a.spec.id.c_str());ok=false;}
  return ok;
}
// The config's changes since `before` (the config `state` was last made on top of), applied
// to `state`: an app added or changed in the config takes its config lines (keeping its slot,
// and its triggers if the module stayed); an app the config dropped goes.
static void merge_config(Config& state,const Config& before,const Config& config){
  for(auto& n:config.apps){
    const AppEntry* o=before.find(n.spec.id);if(o && same_entry(*o,n))continue;
    AppEntry* s=state.find(n.spec.id);
    if(!s){state.apps.push_back(n);continue;}
    AppEntry kept=*s;*s=n;s->slot=kept.slot;s->suspended=kept.suspended;
    if(kept.spec.module==n.spec.module){s->crons=kept.crons;s->local=kept.local;}
  }
  for(auto& o:before.apps)if(!config.find(o.spec.id))state.apps.erase(std::remove_if(state.apps.begin(),state.apps.end(),[&](const AppEntry& a){return a.spec.id==o.spec.id;}),state.apps.end());
}
static std::string entry_text(const AppEntry& a,bool saved){
  const AppSpec& s=a.spec;const std::string& id=s.id;
  std::string t="app "+id+" "+s.module+"\n";
  if(saved && a.slot>=0)t+="slot "+id+" "+std::to_string(a.slot)+"\n";
  if(saved && !s.source.empty())t+="source "+id+" "+s.source+"\n";
  if(saved && !s.version.empty())t+="version "+id+" "+s.version+"\n";
  if(!s.secrets.empty())t+="secrets "+id+" "+s.secrets+"\n";
  if(!s.capture.empty())t+="capture "+id+" "+s.capture+"\n";
  if(!s.services.empty())t+="services "+id+" "+describe_services(s.services)+"\n";
  if(!s.assets.empty())t+="assets "+id+" "+s.assets+"\n";
  t+="limits "+id+" cpu-ms "+std::to_string((long)(s.cpu*1000+0.5))+" wall-ms "+std::to_string((long)(s.wall*1000+0.5))+" memory-mb "+std::to_string(s.memory>>20)+(s.storage?" storage-mb "+std::to_string(s.storage>>20):std::string())+do_limits(s)+"\n";
  if(s.rate>0){char r[64];snprintf(r,sizeof(r),"%.17g %.17g",s.rate,s.burst);t+="rate "+id+" "+r+"\n";}
  for(auto& h:a.hosts)t+="host "+id+" "+h+"\n";
  if(saved && a.suspended)t+="suspend "+id+"\n";
  if(saved && a.local)t+="local "+id+"\n";
  if(saved && !a.split.empty()){char p[32];snprintf(p,sizeof(p),"%g",a.split_percent);t+="split "+id+" "+a.split+" "+p+"\n";}
  if(saved)for(auto& c:a.crons)t+="cron "+id+" "+c+"\n";
  return t;
}
static bool write_atomic(const std::string& path,const std::string& text){
  const std::string tmp=path+".tmp";int fd=open(tmp.c_str(),O_WRONLY|O_CREAT|O_TRUNC|O_CLOEXEC,0600);if(fd<0)return false;
  bool ok=write(fd,text.data(),text.size())==(ssize_t)text.size() && !fsync(fd);close(fd);
  return ok && !rename(tmp.c_str(),path.c_str());
}
static Config boot_config,applied_config;  // as started; the config last applied (boot or SIGHUP)
static std::string config_path;
static bool boot_lazy=false,ready_path=false;static double drain_after=30,shutdown_delay=0;
static std::vector<AppEntry> boot_entries;  // by slot: triggers and suspension to restore at boot
// Hardware threads this process may run on (the affinity mask, so a taskset-pinned bench counts what it has).
static long hardware_threads(){
  cpu_set_t set;CPU_ZERO(&set);
  if(!sched_getaffinity(0,sizeof(set),&set)){const long n=CPU_COUNT(&set);if(n>0)return n;}
  const long n=sysconf(_SC_NPROCESSORS_ONLN);return n>0?n:1;
}
static void apply_settings(const Config& c){
  {
    auto& t=copies_state->tune;const long hw=hardware_threads();
    t.app_max=c.copies_auto?appcopies::auto_app_max(hw):c.copies_max;
    t.host_max=c.host_copies_auto?appcopies::auto_host_max(hw):c.host_copies_max;
    t.min_life=c.copies_life;t.idle=c.copies_idle;t.memory_spawn=c.copies_mem_spawn;t.memory_shed=c.copies_mem_shed;
  }
  owner_lock_on=c.owner_lock;capture_default=c.capture_default;capture_baseline_text=c.capture_baseline;store_gate_path=c.store_gate;store_gate_fail=c.store_gate_fail;store_shards=c.store_shards;
  ship_gid=-1;
  if(!c.ship_group.empty()){struct group* g=getgrnam(c.ship_group.c_str());if(g)ship_gid=(long)g->gr_gid;else fprintf(stderr,"config: ship-group %s does not exist; spools stay private\n",c.ship_group.c_str());}
  data_helper=c.data_helper;reap_after=c.reap;log_max=c.log_max;log_max_age=c.log_max_age;log_rate=c.log_rate;disk_quota_default=c.disk_quota?std::min(c.quota_default_mb,c.quota_max_mb)<<20:0;disk_quota_max=c.disk_quota?c.quota_max_mb<<20:0;request_log=c.request_log;path_routing=c.path_routing;drain_after=c.drain;shutdown_delay=c.shutdown_delay;ready_path=c.ready_path;egress_allow=c.egress;versions_keep=c.versions_keep;
}
// Plan 002, activation at boot: before any worker exists (so before a request, a cron, a queue delivery or an alarm can reach
// the app), an app whose active version was built for another ABI than this daemon's runs the newest stored version tagged
// for this ABI instead, keeping its hosts, limits and secrets file exactly as `rollback` does. A version of unknown ABI
// (-) counts as another ABI, so a store from before tags can be activated into, unless STATE/.sproutd/abi says this very ABI ran
// on this state last (then an untagged version is one the operator rolled back to, and stays). An app with no such version stays
// as it is (it answers 503 `app restarting` until a module for this ABI is deployed, as before) and says so on stderr.
static size_t activated_apps=0,unserved_apps=0;static double activation_seconds=0;static bool abi_continues=false;
// `serve` re-execs itself with a clean environment right after the config load (the fork-server template must hold no
// credentials), so load_config runs twice and only the second pass's result is served: it alone logs, and nothing it reads may be
// written by the first (STATE/.sproutd/abi is recorded once the daemon listens).
// (The environment is emptied once the template is loaded, and the app table is read after that (S9): the answer is kept in OwnState by then.)
static bool final_pass(){return own_state->final_pass_seen || (environ && environ[0] && !strcmp(environ[0],"SB_TEMPLATE_CLEAN=1"));}
// A stored version names a secrets file that does not exist any more (the control adapter wipes the files of replaced versions). That is NOT "no secrets": the fork
// server refuses to start a worker whose secrets path is missing (fork_guard::regular_file(secrets,true)), so an app pointed at such a file is down (503). Every place
// that points an app at a stored version's secrets (rollback, probation rollback, canary, activation at boot) checks this first.
static bool secrets_gone(const Version& v){return !v.secrets.empty() && access(v.secrets.c_str(),R_OK);}
static void activate_for_abi(AppEntry& a){
  struct Timed{double since=now(CLOCK_MONOTONIC);~Timed(){activation_seconds+=now(CLOCK_MONOTONIC)-since;}} timed;
  AppSpec& spec=a.spec;
  if(daemon_abi.empty() || spec.id.empty() || spec.version.empty())return;
  const auto list=read_versions(spec.id);
  std::string current;
  for(auto& v:list)if(v.id==spec.version)current=v.abi;
  if(current==daemon_abi || (current.empty() && abi_continues))return;
  const Version* next=nullptr;
  for(auto it=list.rbegin();it!=list.rend() && !next;++it)if(it->abi==daemon_abi && !access(version_module(spec.id,it->id).c_str(),R_OK))next=&*it;
  if(!next){
    if(!current.empty()){if(final_pass())fprintf(stderr,"app %s has no version for abi %s (active %s is abi %s)\n",spec.id.c_str(),daemon_abi.c_str(),spec.version.c_str(),current.c_str());unserved_apps++;}
    return;
  }
  if(final_pass() && !startup_quiet)fprintf(stderr,"app %s: activated version %s (abi %s) in place of %s (abi %s)\n",spec.id.c_str(),next->id.c_str(),daemon_abi.c_str(),spec.version.c_str(),current.empty()?"unknown":current.c_str());
  spec.module=version_module(spec.id,next->id);spec.source=spec.module;spec.version=next->id;
  // The control adapter keeps no secrets file for a version staged for another ABI (it keeps the active version's), so the newest version for this ABI may name a file that
  // is gone. Starting on it would be a 503 (the fork server refuses a missing secrets path): keep the app's current secrets, the active file, which is always kept.
  if(secrets_gone(*next)){
    if(final_pass())fprintf(stderr,"app %s: version %s names secrets that are gone (%s): keeping the current secrets\n",spec.id.c_str(),next->id.c_str(),next->secrets.c_str());
  }
  else spec.secrets=next->secrets;
  // A split's canary runs another stored version: one for a different ABI cannot load, so the split ends.
  if(!a.split.empty())for(auto& v:list)if(v.id==a.split && v.abi!=daemon_abi){a.split.clear();a.split_percent=0;}
  activated_apps++;
}
// Design 048: the versions whose deploy said they may have copies, from STATE/.sproutd/copies: lines of `ID VERSION 1`, exactly three words (a malformed line, or a
// comment, is skipped and never stops the lines after it).
static std::set<std::pair<std::string,std::string>> load_copy_flags(const std::string& path){
  std::set<std::pair<std::string,std::string>> out;
  FILE* f=fopen(path.c_str(),"r");if(!f)return out;
  char raw[512];
  while(fgets(raw,sizeof(raw),f)){
    std::vector<std::string> w;std::string line(raw);size_t at=0;
    while((at=line.find_first_not_of(" \t\r\n",at))!=std::string::npos){size_t end=line.find_first_of(" \t\r\n",at);w.push_back(line.substr(at,end-at));at=end;}
    if(w.size()==3 && w[2]=="1" && w[0][0]!='#')out.insert({w[0],w[1]});
  }
  fclose(f);return out;
}
// The ports the admin verb `app-port` gave apps, from STATE/.sproutd/ports: lines of `ID PORT` (the file is in a place of its own, as .sproutd/copies is: a generation before
// per-app ports refuses an unknown word in .sproutd/apps and would drop every saved app). The config alone decides for an app it names; this file is for the others.
static std::map<std::string,long> load_ports_file(const std::string& path){
  std::map<std::string,long> out;
  FILE* f=fopen(path.c_str(),"r");if(!f)return out;
  char raw[512];
  while(fgets(raw,sizeof(raw),f)){
    std::vector<std::string> w;std::string line(raw);size_t at=0;
    while((at=line.find_first_not_of(" \t\r\n",at))!=std::string::npos){size_t end=line.find_first_of(" \t\r\n",at);w.push_back(line.substr(at,end-at));at=end;}
    char* e=nullptr;long p=w.size()==2 && w[0][0]!='#' && valid_app_id(w[0])?strtol(w[1].c_str(),&e,10):0;
    if(p>0 && p<=65535 && e && !*e)out[w[0]]=p;
  }
  fclose(f);return out;
}
// The ports to open once the frontend listens, by app id (so in id order): what the config says for its apps and the ports file for the rest.
static std::map<std::string,long> boot_ports;
// S9: the config in two parts. The settings (every word that is not about an app) come first and are all the fork server's start needs; the app table (the config's app
// lines, STATE/.sproutd/apps, the version store) is read by load_config_apps, which the daemon's second pass calls after the fork server exists. A first pass reads both at once.
static bool load_config_settings(const char* path,Config& config,bool settings_only){
  config_path=path;
  if(!parse_config(path,config,false,settings_only))return false;
  if(config.runtime.empty() || config.state.empty() || config.port<0 || (!settings_only && config.apps.empty() && config.admin.empty())){fprintf(stderr,"config: needs runtime, state, port and an app or an admin socket\n");return false;}
  daemon_abi=config.abi.empty()?manifest_abi(config.runtime):config.abi;
  if(mkdir(config.state.c_str(),0700) && errno!=EEXIST){fprintf(stderr,"config: cannot create %s\n",config.state.c_str());return false;}
  sandbox_open_selected=config.sandbox_open?1:0;startup_quiet=config.quiet;listen_address=config.listen;
  uid_base=config.uids;admin_path=config.admin;boot_lazy=config.lazy;assets_views=config.assets_views;{std::string bad;egresslimit::parse_nets(config.egress_deny,own_state->deny,bad);egresslimit::parse_nets(config.trusted_proxies,own_state->trusted,bad);own_state->trusted_text=config.trusted_proxies;}
  state_root=config.state;log_piped=true;apply_settings(config);
  // With per-app uids each tenant must reach STATE/ID: traverse, never list. With a ship group (the store's user)
  // the state root is that group's, 0751: the store lists STATE to find the spools, tenants still only traverse.
  {std::string error;if(!stateroot::prepare(config.state,uid_base>=0,ship_gid,error)){fprintf(stderr,"config: %s\n",error.c_str());return false;}}
  const std::string dir=state_root+"/.sproutd";
  if(mkdir(dir.c_str(),0700) && errno!=EEXIST){fprintf(stderr,"config: cannot create %s\n",dir.c_str());return false;}
  if(!daemon_abi.empty()){
    // The ABI the last daemon on this state ran as (plan 002); this one records itself once its activation pass is done.
    char last[64]={};if(FILE* f=fopen((dir+"/abi").c_str(),"r")){if(fgets(last,sizeof(last),f))last[strcspn(last,"\n")]=0;fclose(f);}
    abi_continues=daemon_abi==last;
  }
  return true;
}
// REPARSE: CONFIG was read without its app lines (settings_only): read the file again, whole, and take that as the config.
static bool load_config_apps(const char* path,Config& config,bool reparse){
  if(reparse){
    Config whole;
    if(!parse_config(path,whole,false))return false;
    if(whole.apps.empty() && whole.admin.empty()){fprintf(stderr,"config: needs runtime, state, port and an app or an admin socket\n");return false;}
    config=std::move(whole);
  }
  boot_config=config;applied_config=config;
  const std::string dir=state_root+"/.sproutd";
  Config state=config,saved,before;
  if(parse_config(dir+"/apps",saved,true) && parse_config(dir+"/config",before,true)){
    merge_config(saved,before,config);state.apps=saved.apps;
    // Storage S12: an app the config does not name (an admin deploy) was given its capture by `capture-default` and saved it. The off switch removes that
    // default, so a scope kept from the saved file is dropped with it: turning capture off must stop capture for every app, not only the config's.
    if(config.capture_default.empty())for(auto& a:state.apps)if(is_scope(a.spec.capture) && !config.find(a.spec.id))a.spec.capture.clear();
  }
  // An app's port: the config's for an app it names, else the one the admin verb saved. (Not part of what merge_config keeps: the saved files carry no port.)
  boot_ports.clear();
  {
    const std::map<std::string,long> given=load_ports_file(dir+"/ports");
    for(auto& a:state.apps){
      const AppEntry* named=config.find(a.spec.id);auto g=given.find(a.spec.id);
      a.port=named?named->port:g==given.end()?0:g->second;
      if(a.port>0)boot_ports[a.spec.id]=a.port;
    }
  }
  // Slots (cgroup names, uids with `uids`) stay as they were; new apps take the next free ones.
  std::vector<AppEntry> slots;
  for(auto& a:state.apps)if(a.slot>=0){if((size_t)a.slot>=slots.size())slots.resize((size_t)a.slot+1);if(slots[(size_t)a.slot].spec.id.empty())slots[(size_t)a.slot]=a;else a.slot=-1;}
  for(auto& a:state.apps)if(a.slot<0){a.slot=(long)slots.size();slots.push_back(a);}
  if((long)slots.size()>MAX_APPS){fprintf(stderr,"config: at most %ld apps\n",MAX_APPS);return false;}
  const std::set<std::pair<std::string,std::string>> copy_flags=load_copy_flags(dir+"/copies");
  for(auto& a:slots){
    a.spec.state=a.spec.id.empty()?"":state_root+"/"+a.spec.id;
    // P3: a config app (or a saved one whose stored copy is gone) becomes a stored version.
    if(!a.spec.id.empty() && (a.spec.version.empty() || access(a.spec.module.c_str(),R_OK))){
      if(!a.spec.source.empty())a.spec.module=a.spec.source;
      std::string error;if(!stage_version(a.spec,{},error)){fprintf(stderr,"versions: %s: %s; loading %s in place\n",a.spec.id.c_str(),error.c_str(),a.spec.module.c_str());a.spec.source=a.spec.module;a.spec.version.clear();}
    }
    activate_for_abi(a);
    // What an earlier daemon left in the cache: every stored copy but the one this app will run. Once, in the pass that starts the workers.
    if(!a.spec.id.empty() && final_pass())drop_version_caches(a.spec.id,{a.spec.version});
    // The flag belongs to the version it was deployed with: an app takes it only if the file names the very version it will run (after the ABI's activation), so a
    // redeploy, a rollback, a staged generation or a half-written pair of files leaves it at no. A config app has no deploy to say yes: it never has copies.
    a.spec.copies=!a.spec.id.empty() && !a.spec.version.empty() && copy_flags.count({a.spec.id,a.spec.version})?1:0;
    if(!a.spec.id.empty()){app_ids[a.spec.id]=(long)app_specs.size();for(auto& h:a.hosts)host_routes.emplace(h,(long)app_specs.size());}
    app_specs.push_back(a.spec);
  }
  for(auto& a:config.apps)if(!a.spec.capture.empty())configured_capture[a.spec.id]=a.spec.capture;
  boot_entries=slots;
  if(!daemon_abi.empty() && final_pass() && !startup_quiet)fprintf(stderr,"abi %s: %zu apps activated into it, %zu with no version for it, %.1f ms in activation\n",daemon_abi.c_str(),activated_apps,unserved_apps,activation_seconds*1000);
  return true;
}
static bool load_config(const char* path,Config& config){return load_config_settings(path,config,false) && load_config_apps(path,config,false);}
// B12: --routes=FILE maps "HOSTNAME INDEX" lines to apps. A routed request reaches its
// app with the real host and path, so absolute URLs the app builds are right. Other
// hosts keep the /INDEX/ path prefix (benchmarks, diagnostics).
// ponytail: static file at startup; the control plane owns routes once one exists.
static bool load_routes(const char* path,long count){
  FILE* f=fopen(path,"r");if(!f)return false;
  char host[256];long index;int got;bool ok=true;
  while((got=fscanf(f,"%255s %ld",host,&index))==2){
    std::string h=normalize_route_key(host);
    if(index<0 || index>=count || !host_routes.emplace(h,index).second)ok=false;
  }
  ok=ok && got==EOF;fclose(f);return ok;
}
// B22: a replaced worker (a redeploy) that still has background work (ctx.waitUntil, timers,
// fetches) keeps running off the app's traffic until that work is done, at most
// App::BACKGROUND_GRACE, as a reaped one would. Its "due" notes (an alarm its waitUntil
// set, a message it sent) still reach the app.
static void forward_note(App* app,const std::string& text);
// B21: whether an admin connection tails app INDEX, and handing it one JSON event line.
static bool tail_watching(long index);
static void tail_emit(long index,const std::string& json);
static bool want_events(long index){return request_log || tail_watching(index);}
static std::string event_head(const char* type,const std::string& id,long long ts=-1){return "{\"type\":\""+std::string(type)+"\",\"app\":"+json_string(id)+",\"ts\":"+std::to_string(ts>=0?ts:(long long)epoch_ms());}
// Design 023: how a deploy came about. WATCHED: an operator's or the control plane's deploy, the new version is on probation (App::Watch).
// ROLLBACK: the daemon's own rollback of a version on probation; the bad worker's work is cut at once instead of drained.
enum DeployKind:uint8_t {DEPLOY_PLAIN=0,DEPLOY_WATCHED=1,DEPLOY_ROLLBACK=2};
static std::string deploy_app(const AppSpec& spec,std::function<void(const std::string&)> done,DeployKind kind=DEPLOY_PLAIN);
static void end_split(App* app);
static App* find_app(const std::string& id);
static std::unordered_map<std::string,int> deploying;  // apps with a worker loading for a deploy
struct Retiring:Peer {
  App* app=nullptr;pid_t pid=-1;double since=now(CLOCK_MONOTONIC);bool done=false;
  static std::vector<std::unique_ptr<Retiring>>& all(){static std::vector<std::unique_ptr<Retiring>> v;return v;}
  void receive(std::string_view packet)override{
    Reader r{packet};if(r.number()!=0)return;  // a reply or a stream chunk nobody waits for
    uint32_t kind=r.number();
    if(kind==0)finish();
    else if(kind==2){auto text=r.field();std::string t(text.data,text.length);if(!t.compare(0,4,"due "))forward_note(app,t);}
  }
  void failure(const char*)override{finish();}
  void finish(){if(done)return;done=true;detach();retire_async(pid);}
  // From the frontend's timer, never inside a Retiring's own callback.
  static void check(double grace){
    auto& v=all();const double t=now(CLOCK_MONOTONIC);
    for(auto& r:v)if(t-r->since>grace)r->finish();
    v.erase(std::remove_if(v.begin(),v.end(),[](auto& r){return r->done;}),v.end());
  }
};
// Plan 019: the daemon-wide revision (bumped with every change to any app's stats), the epoch that tells a restart apart, and whether workers
// have cgroups to read (config `cgroup on`).
static uint64_t stats_rev=0;
static std::string stats_epoch;
static bool read_text(const std::string& path,char* buf,size_t size){
  int fd=open(path.c_str(),O_RDONLY|O_CLOEXEC);if(fd<0)return false;
  ssize_t n=read(fd,buf,size-1);close(fd);if(n<0)return false;buf[n]=0;return true;
}
// Design 048: the host's memory use as the copies policy reads it, every 250 ms and only with the knob on. The provider reads its own side, in the daemon's
// cgroup (sandbox()->host_memory: anonymous and kernel memory against memory.high, memory.max when high is `max`; page cache is not counted, because the
// kernel only reclaims it near the limit, so it would always look like pressure). Without a limit (a bench box, no cgroup) the machine's own: what
// /proc/meminfo calls total and available.
static bool host_memory_tick(){
  auto& cs=*copies_state;const double t=now(CLOCK_MONOTONIC);
  if(t-cs.memory_at<0.25)return false;cs.memory_at=t;
  char buf[16384];  // on the stack: a static of this size would move the host's .bss (see OwnState)
  SproutSandboxHostMemory reading{};sandbox()->host_memory(&reading);
  double used=reading.used,high=reading.high,max=reading.max,total=0,available=-1;
  if(used<0 || (high<=0 && max<=0)){
    if(read_text("/proc/meminfo",buf,sizeof(buf))){
      if(const char* a=strstr(buf,"MemTotal:"))total=strtod(a+9,nullptr)*1024;
      if(const char* a=strstr(buf,"MemAvailable:"))available=strtod(a+13,nullptr)*1024;
    }
  }
  cs.memory=appcopies::memory_fraction(used,high,max,total,available);
  return true;
}
struct App;
static void reap_enqueue(App* app);
struct App:Peer {
  bool reap_queued=false;  // in reap_queue
  // The parsed form of spec.assets, kept while the text is the same (a request compares two short strings, it does not parse).
  std::string assets_text;assetsrv::Conf assets_conf;
  // B18: requests wait in `queue`; up to MAX_INFLIGHT are sent to the worker at once and
  // wait in `inflight` by id until their reply, which can come back in any order.
  static constexpr size_t MAX_INFLIGHT=8;
  double worker_since=0;  // when this worker took over: time a request spent waiting for it to start is not queue wait
  std::deque<std::shared_ptr<Request>> queue;
  // ---- Design 048, stage 1b: copies of a busy app (src/app-copies.h has the policy). An App is the connection to ONE worker process and, for the
  // primary (copy 0, what has always run), also the app: its queue, spec, triggers, stats and CPU bucket. An extra copy is an App too, so that the
  // reply, stream, body and failure code is the same for every worker, but it is reached only through its primary (`copy_of`): it holds no slot, no
  // uid, no queue and no triggers, and is not in `apps`. Its requests wait in the primary's queue, which is where every copy takes them from.
  App* copy_of=nullptr;
  std::vector<std::unique_ptr<App>> copies;  // the primary's extra copies: a pool that grows and never shrinks, so nothing that points at a copy dangles
  appcopies::Heat heat;double born=0,retiring_at=0;bool retiring=false,counted=false;
  double room_at=0,copies_blocked=0;unsigned copy_crashes=0;
  struct CopyCounters{uint64_t spawned=0,retired=0,crashed=0,refused_cap=0,refused_host=0,refused_memory=0,refused_crash=0,refused_flat=0,peak=0;double spawn_s=0,spawn_max=0,spawn_last=0;} cc;  // spawn_*: seconds from the decision to a copy that answered ready (fork server queue, fork, cgroup, sandbox, the app's init)
  App* root(){return copy_of?copy_of:this;}
  const App* root()const{return copy_of?copy_of:this;}
  struct Sent {std::shared_ptr<Request> request;double wall,limit;bool held=false;};  // held: the reply is here, waiting for the store (S3); the deadline does not run
  std::unordered_map<uint32_t,Sent> inflight;uint32_t next_id=1;
  // B19: replies whose body is still streaming, by stream id, until their end frame. They
  // hold no request slot and no deadline (a Server-Sent Events feed can stay open), but
  // the CPU budget still applies and progress is any chunk.
  std::unordered_map<uint32_t,std::shared_ptr<Request>> streams;
  void close_streams(){auto open=std::move(streams);streams.clear();for(auto& [id,req]:open)if(!req->aborted){req->aborted=true;req->response->close();}}
  // B19: what the runtime does (SPROUT_FEATURE_*, from the fork server), per worker.
  uint32_t features=0;
  // Streamed bodies the worker may still read, by request id.
  std::unordered_map<uint32_t,std::shared_ptr<Request>> bodies;
  void body_frame(uint32_t id,uint32_t kind,std::string_view data){
    size_t at=0;
    do{size_t n=std::min(data.size()-at,MAX_FRAME-64);std::string f;number(f,BODY_FRAME);number(f,id);number(f,kind);field(f,{data.data()+at,n});send_held(std::move(f));at+=n;}while(at<data.size());
  }
  // Nothing will read the rest of req's body: tell the worker (if it has the request) and
  // let a paused client go on, its bytes discarded.
  void fail_body(const std::shared_ptr<Request>& req){
    if(req->discard)return;
    req->discard=true;req->waiting.clear();req->unacked=0;
    if(req->sent_id && bodies.erase(req->sent_id) && fd>=0 && !req->body_end){try{body_frame(req->sent_id,2,{});}catch(const std::exception& e){failure(e.what());return;}}
    if(req->paused && !req->aborted && !req->responded){req->paused=false;req->response->resume();}
  }
  // Bytes of a streamed body from the client.
  void body_data(const std::shared_ptr<Request>& req,std::string_view chunk,bool last){
    req->body_total+=chunk.size();
    if(req->body_total>BODY_STREAM_MAX || req->unacked+req->waiting.size()+chunk.size()>BODY_HARD){
      // Too large (or a client that ignores the pause): the handler's stream fails and the
      // connection closes, as on a standalone sprout.
      const bool open=!req->aborted && !req->responded;fail_body(req);
      if(open){req->aborted=true;req->response->close();}
      return;
    }
    if(req->discard)return;
    if(req->sent_id && fd>=0 && req->waiting.empty() && req->unacked<BODY_WINDOW){
      try{if(!chunk.empty())body_frame(req->sent_id,0,chunk);if(last){body_frame(req->sent_id,1,{});req->end_sent=true;}}catch(const std::exception& e){failure(e.what());return;}
      req->unacked+=chunk.size();
    }
    else req->waiting.append(chunk);
    if(last){req->body_end=true;return;}
    if(!req->paused && !req->responded && req->unacked+req->waiting.size()>=BODY_WINDOW){req->paused=true;req->response->pause();}
  }
  // The worker's credit for a body: CONSUMED bytes read, or CLOSED (it reads no more).
  void body_credit(uint32_t id,uint32_t consumed,bool closed){
    auto it=bodies.find(id);if(it==bodies.end())return;
    auto req=it->second;
    req->unacked-=std::min<size_t>(req->unacked,consumed);
    progress_refresh();last_used=now(CLOCK_MONOTONIC);
    if(auto sent=inflight.find(id);sent!=inflight.end())sent->second.wall=last_used;  // reading the body is progress
    if(closed){bodies.erase(it);req->discard=true;req->waiting.clear();req->unacked=0;}
    else if((!req->waiting.empty() || (req->body_end && !req->end_sent)) && req->unacked<BODY_WINDOW && fd>=0){
      // What waited in the frontend goes on as the worker makes room, and the end of the body once nothing waits.
      const size_t n=std::min(req->waiting.size(),BODY_WINDOW-req->unacked);
      const bool all=n==req->waiting.size();
      try{if(n)body_frame(id,0,std::string_view(req->waiting).substr(0,n));if(all && req->body_end && !req->end_sent){body_frame(id,1,{});req->end_sent=true;}}catch(const std::exception& e){failure(e.what());return;}
      req->waiting.erase(0,n);req->unacked+=n;
    }
    if(req->paused && !req->aborted && !req->responded && req->unacked+req->waiting.size()<BODY_WINDOW){req->paused=false;req->response->resume();}
  }
  // The client's response is complete: a body still arriving has no reader left that the
  // client can see, so it fails (and pause/resume no longer apply to the connection).
  void responded(const std::shared_ptr<Request>& req){
    release_body(*req);
    if(!req->streamed || req->responded)return;
    if(req->paused && !req->aborted){req->paused=false;req->response->resume();}
    req->responded=true;
    if(!req->body_end)fail_body(req);
  }
  // B19: WebSockets of this app's worker, by the id its runtime gave them.
  std::unordered_map<uint32_t,WebSocket*> sockets;
  std::unordered_map<uint32_t,std::string> ws_partial;
  // Messages of a socket that closed while the app had not yet handled them still count in
  // ws_unacked (the app is busy, not idle: it must not be reaped mid-handler) until acknowledged.
  std::unordered_map<uint32_t,size_t> ws_ghost;
  void ws_orphan(WsData* d){if(d->unacked)ws_ghost[d->id]+=d->unacked;d->unacked=0;}
  size_t ws_unacked=0;
  size_t hib_count=0;
  struct WsPending{uint32_t id,kind,code;std::string data;};
  std::deque<WsPending> ws_pending;  // closes of hibernated sockets that arrived while the worker was gone
  bool open_io()const{return !streams.empty() || sockets.size()>hib_count;}
  // The worker is back: tell it which hibernated sockets are open, then hand over what arrived.
  void ws_resume(){
    if(sockets.empty() && ws_pending.empty())return;
    try{
      std::string ids;for(auto& [id,ws]:sockets)if(ws->getUserData()->hib){ids+=std::to_string(id);ids+=' ';}
      // A socket that closed while the worker was gone still has its close to deliver.
      for(auto& e:ws_pending){ids+=std::to_string(e.id);ids+=' ';}
      if(!ids.empty())ws_frame(0,7,0,ids);
      for(auto& [id,ws]:sockets){
        auto* d=ws->getUserData();if(!d->hib)continue;
        while(!d->held.empty() && d->unacked<=WS_WINDOW){
          auto& [text,bytes]=d->held.front();
          ws_frame(id,text?0:1,0,bytes);d->unacked+=bytes.size();ws_unacked+=bytes.size();d->held_bytes-=bytes.size();d->held.pop_front();
        }
        if(!d->held.empty() && !d->paused){d->paused=true;ws_pause(ws,true);}
      }
      auto pending=std::move(ws_pending);ws_pending.clear();
      for(auto& e:pending)ws_frame(e.id,e.kind,e.code,e.data);
    }catch(const std::exception& e){failure(e.what());}
  }
  // A hibernated socket has something for the app: start its worker (as a request would).
  // The trigger starts the worker like a request; its handler parks the prelude's restore timer.
  void ws_wake(){
    if(!asleep || waking)return;
    if(dead || suspended || removed || restarting()){close_sockets(1011,"app unavailable");return;}
    trigger("websocket","{}",[](int){});
  }
  void ws_frame(uint32_t id,uint32_t kind,uint32_t code,std::string_view data){
    size_t at=0;
    do{size_t n=std::min(data.size()-at,MAX_FRAME-64);const bool last=at+n==data.size();std::string f;number(f,WS_FRAME);number(f,id);number(f,kind|(last?0:(uint32_t)MORE));number(f,code);field(f,{data.data()+at,n});send_held(std::move(f));at+=n;}while(at<data.size());
  }
  // The worker side is gone (failure, redeploy): close every socket with CODE.
  void close_sockets(int code,const char* reason){
    auto open=std::move(sockets);sockets.clear();ws_partial.clear();ws_ghost.clear();ws_unacked=0;hib_count=0;ws_pending.clear();
    for(auto& [id,ws]:open){ws->getUserData()->app=nullptr;ws->end(code,reason);}
  }
  void ws_message(WebSocket* ws,std::string_view message,uWS::OpCode op){
    auto* d=ws->getUserData();
    // A hibernated app's auto-response is answered here; any other message wakes it.
    if(d->hib && op==uWS::OpCode::TEXT && !d->auto_req.empty() && message==d->auto_req){ws->send(d->auto_res,uWS::OpCode::TEXT);return;}
    if(d->hib && (asleep || waking)){
      if(d->held_bytes+message.size()>WS_MAX_MESSAGE+BODY_HARD){d->app=nullptr;sockets.erase(d->id);hib_count--;ws->close();return;}
      d->held_bytes+=message.size();d->held.emplace_back(op==uWS::OpCode::TEXT,std::string(message));
      last_used=now(CLOCK_MONOTONIC);ws_wake();return;
    }
    if(pid<0 || fd<0 || asleep)return;
    if(!ws_unacked && inflight.empty() && streams.empty())progress_reset();
    last_used=now(CLOCK_MONOTONIC);
    if(d->paused || !d->held.empty()){
      if(d->held_bytes+message.size()>WS_MAX_MESSAGE+BODY_HARD){d->app=nullptr;sockets.erase(d->id);ws_orphan(d);try{ws_frame(d->id,3,1006,{});}catch(const std::exception&){}ws->close();return;}
      d->held_bytes+=message.size();d->held.emplace_back(op==uWS::OpCode::TEXT,std::string(message));return;
    }
    try{ws_frame(d->id,op==uWS::OpCode::TEXT?0:1,0,message);}catch(const std::exception& e){failure(e.what());return;}
    d->unacked+=message.size();ws_unacked+=message.size();
    if(!d->paused && d->unacked>WS_WINDOW){d->paused=true;ws_pause(ws,true);}
  }
  // The client side closed (a close frame, or 1006 when the connection dropped), or the app
  // closed and uWS reports it: the app gets a close event with the code either way.
  void ws_closed(WebSocket* ws,int code,std::string_view reason){
    auto* d=ws->getUserData();d->app=nullptr;
    auto it=sockets.find(d->id);if(it==sockets.end() || it->second!=ws)return;
    sockets.erase(it);ws_orphan(d);ws_partial.erase(d->id);
    if(d->hib){
      hib_count--;
      if(asleep || waking){
        // The object's webSocketClose still runs: wake the app for it.
        ws_pending.push_back({d->id,code==1006?3u:2u,(uint32_t)code,code==1006?std::string():std::string(reason)});
        last_used=now(CLOCK_MONOTONIC);ws_wake();return;
      }
    }
    if(fd>=0 && pid>=0 && !asleep){try{ws_frame(d->id,code==1006?3:2,(uint32_t)code,code==1006?std::string_view():reason);}catch(const std::exception& e){failure(e.what());return;}}
    if(next.pid>0 && inflight.empty() && streams.empty()){swap_to_next();pump();}
  }
  // Tell the worker its stream's client connection took N more bytes (flow control: the pump reads no more of its
  // source while a window of them is unacknowledged).
  // Offer a declared-length stream's unsent bytes to the connection (tryEnd: Content-Length, the part it took is
  // credited to the worker, the rest waits for the socket to drain).
  void write_declared(uint32_t stream,const std::shared_ptr<Request>& req){
    auto* res=req->response;
    while(!req->unsent.empty() && !req->finished){
      const uintmax_t before=res->getWriteOffset();bool ok=false,done=false;
      res->cork([&](){auto r=res->tryEnd(req->unsent,(uintmax_t)req->declared);ok=r.first;done=r.second;});
      const size_t wrote=ok?req->unsent.size():(size_t)(res->getWriteOffset()-before);
      req->unsent.erase(0,wrote);credit_stream(stream,wrote+req->owed);req->owed=0;
      // S4: the response is complete and the connection is the next request's: the stream is over for the host, whatever the worker sends for it afterwards (its end frame, a failure frame, or its own death, which closes every stream still listed).
      if(done){req->finished=true;responded(req);streams.erase(stream);if(next.pid>0 && inflight.empty() && streams.empty()){swap_to_next();pump();}return;}
      if(!ok){
        if(!req->writable_set){req->writable_set=true;res->onWritable([this,stream,req](uintmax_t){if(!req->aborted && !req->finished)write_declared(stream,req);return req->unsent.empty();});}
        return;
      }
    }
    if(req->owed){credit_stream(stream,req->owed);req->owed=0;}
  }
  void credit_stream(uint32_t stream,size_t n){
    if(!n || pid<0 || asleep || fd<0)return;
    try{std::string frame;number(frame,BODY_FRAME);number(frame,stream);number(frame,4);const uint32_t v=(uint32_t)std::min<size_t>(n,UINT32_MAX);field(frame,{(const char*)&v,sizeof(v)});send_frame(frame);}
    catch(const std::exception& e){failure(e.what());}
  }
  void abort_stream(uint32_t stream){
    if(!streams.erase(stream) || pid<0 || asleep)return;
    try{std::string frame;number(frame,0);number(frame,stream);send_frame(frame);}catch(const std::exception& e){failure(e.what());}
  }
  size_t bytes=0,incoming=0;
  bool dead=false,asleep=false,waking=false,removed=false;
  // C1: a worker that crashed, overran its budget or failed to load leaves the app
  // asleep; the next request starts a fresh one after a backoff that doubles with each
  // failure in a row (0.1 s to 30 s) and resets on the first good reply.
  unsigned failures=0;double retry_at=0;
  // B22: the worker still has timers or fetches after its last reply. Reaping waits for
  // them, at most BACKGROUND_GRACE past the reap delay (workerd allows waitUntil 30 s).
  static constexpr double BACKGROUND_GRACE=30;
  bool background=false;
  // B22: the triggers sproutd delivers itself, waking the app for them as a request does.
  // The worker's runtime reports them in notes: its crons ("crons"), that it consumes queues
  // or Durable Object alarms ("local"), and when the next of those falls due ("due T" at
  // the latest by T, "next T" exactly, -1 for nothing; epoch ms). A `due` trigger delivers
  // what is due; one at a time, and a cron's run never overlaps its previous one.
  // ponytail: kept in memory. After a daemon restart every app's first worker reports again
  // (and is asked for what is due); a cron minute the daemon was down for is not replayed.
  static constexpr double TRIGGER_WALL=900;  // workerd's limit for a cron or queue invocation
  static constexpr size_t MAX_CRONS=64;
  double crons_saved_at=-1e9;bool crons_save_due=false;  // S2: the state file is rewritten for a crons note at most once in 10 s
  double cron_log_at=0;int cron_log_n=0;  // S2: the unsupported-cron log lines of the last minute
  std::vector<std::string> crons;std::string crons_reported;std::string do_note;std::unordered_map<std::string,bool> cron_running;
  double due_at=-1;bool due_known=false,due_inflight=false;
  // D-4: the worker said it consumes queues or alarms ("local"); kept with the crons in
  // STATE/.sproutd/apps, so a lazy boot knows to ask for due work and when crons run.
  bool local=false;
  void forget_triggers(){crons.clear();crons_reported.clear();due_at=-1;due_known=false;local=false;}
  void due_by(double at){if(at>=0 && (due_at<0 || at<due_at))due_at=at;}
  // P3 split: PERCENT of the app's requests go to `canary`, a second worker of another stored
  // version in its own slot, run as this app's tenant. A canary leaves triggers to its app and,
  // once retired, stops after its last request.
  App* canary=nullptr;App* primary=nullptr;double split_percent=0;bool retired=false;
  void note(const std::string& text){
    // A copy reports what its runtime reports, but the app's triggers and counters are the primary's: all that matters here is a Durable Object, which
    // an app with copies must not have (the deploy said it had none; if the runtime says otherwise, the copies end).
    if(copy_of){
      if(!text.compare(0,3,"do ")){copy_of->do_note=text.substr(3);copy_of->retire_copies();}
      else if(!text.compare(0,4,"due ")){char* end=nullptr;const double at=strtod(text.c_str()+4,&end);if(end && !*end)copy_of->due_by(at);}  // a queue send on a copy: the primary delivers it
      return;
    }
    if(primary)return;
    if(text=="hosted")return;
    if(text=="local"){if(!local){local=true;state_dirty=true;}if(!due_known)due_by(epoch_ms());return;}
    if(!text.compare(0,6,"crons\n")){
      if(text==crons_reported)return;  // every worker of the module reports the same list
      crons_reported=text;std::vector<std::string> list;
      // S2: each line the host cannot run is one log write (open, append, close); a worker that reports lists of them, each one new, gets a few lines in the log and no more.
      int refused=0;
      for(const auto& line:split_on(text.substr(6),"\n")){
        if(list.size()>=MAX_CRONS || line.size()>256)break;
        tm probe{};probe.tm_mday=1;
        if(cron_matches(line,probe)<0){
          const double t=now(CLOCK_MONOTONIC);if(t-cron_log_at>60){cron_log_at=t;cron_log_n=0;}
          if(refused++<4 && cron_log_n++<16)app_log(spec.state,"cron \""+line+"\" is not supported (5 fields of *, */N, A-B or N, UTC); it never runs");
        }
        else list.push_back(line);
      }
      // S2: the list is written to the state file only when what runs changed, and at most once in 10 s for a note (a worker that alternates two valid lists would
      // otherwise rewrite and fsync the whole state file ten times a second); a change that waits is saved by check().
      if(list!=crons){crons=std::move(list);const double t=now(CLOCK_MONOTONIC);if(t-crons_saved_at>=10){crons_saved_at=t;state_dirty=true;crons_save_due=false;}else crons_save_due=true;}
      return;
    }
    char* end=nullptr;
    if(!text.compare(0,4,"due ")){double at=strtod(text.c_str()+4,&end);if(end && !*end)due_by(at);return;}
    // Plan 018: the runtime's Durable Object counters (objects_awake=N evicted_idle=N ...), the last one kept per app.
    if(!text.compare(0,3,"do ")){do_note=text.substr(3);retire_copies();return;}
    if(!text.compare(0,5,"next ")){double at=strtod(text.c_str()+5,&end);if(end && !*end){due_known=true;due_at=at<0?-1:at;}return;}
  }
  // Delivers trigger KIND to the worker (waking it if it sleeps) with header x-sb-trigger.
  void trigger(const std::string& kind,const std::string& body,std::function<void(int)> done,const std::string& detail=std::string()){
    auto req=std::make_shared<Request>();req->response=nullptr;req->internal=std::move(done);req->limit=TRIGGER_WALL;req->body_done=true;
    const std::string method="POST",url="http://localhost/cdn-cgi/handler/"+kind;
    const std::pair<std::string,std::string> headers[]={{"x-sb-trigger",kind},{"x-sb-token",slot_tokens(spec.tenant>=0?spec.tenant:index).trigger},{"content-type","application/json"}};
    req->app=index;req->started=now(CLOCK_MONOTONIC);req->trigger=true;req->detail=detail.empty()?kind:detail;req->event=kind=="scheduled"?"scheduled":"trigger";
    if(want_events(index)){req->traced=true;req->method=method;req->url=url;}
    field(req->packet,view(method));field(req->packet,view(url));field(req->packet,view(body));number(req->packet,3);
    for(auto& h:headers){field(req->packet,view(h.first));field(req->packet,view(h.second));}
    number(req->packet,0);submit(req);
  }
  void run_crons(long minute){
    if(crons.empty() || removed)return;
    const time_t at=(time_t)minute*60;tm t{};gmtime_r(&at,&t);
    for(const auto& expr:crons){
      if(cron_matches(expr,t)!=1)continue;
      char when[32];strftime(when,sizeof(when),"%Y-%m-%dT%H:%MZ",&t);
      if(cron_running[expr]){app_log(spec.state,"cron \""+expr+"\" at "+when+" skipped: its previous run is still running");continue;}
      cron_running[expr]=true;
      const std::string body="{\"cron\":"+json_string(expr)+",\"scheduledTime\":"+std::to_string((long long)minute*60000)+"}";
      trigger("scheduled",body,[this,expr,stamp=std::string(when)](int status){
        cron_running[expr]=false;
        if(status<200 || status>299)app_log(spec.state,"cron \""+expr+"\" at "+stamp+" did not run: status "+std::to_string(status));
      },expr);
    }
  }
  void deliver_due(){
    // Ask again in 30 s unless the worker says otherwise (a failed delivery still retries).
    due_inflight=true;due_at=epoch_ms()+30000;
    trigger("due","{}",[this](int){due_inflight=false;});
  }
  // C6: admin suspension and the request rate's token bucket (refilled on use).
  bool suspended=false;double tokens=-1,refilled=0;
  void failed(){failures++;retry_at=now(CLOCK_MONOTONIC)+std::min(0.1*(double)(1u<<std::min(failures-1,9u)),30.0);}
  bool restarting()const{return asleep && now(CLOCK_MONOTONIC)<retry_at;}
  std::function<void()> retire;
  // Plan 019: this app's counters (a canary's requests are counted on its primary), and the worker's cgroup sampled once a second while awake and
  // once more as it goes. cpu and oom_kill are cumulative per worker, so the app's totals add what each reading gained.
  appstats::AppStats stats;std::string cg;double sampled_at=0,wake_began=0;uint64_t last_cpu=0,last_oom=0;
  void touch(){root()->stats.rev=++stats_rev;}
  // The app's counters: a canary's are its app's, and a copy's.
  App* stats_owner(){return primary?primary:copy_of?copy_of:this;}
  bool sample_due()const{return cgroup_on && pid>0 && !asleep && !waking && !removed && now(CLOCK_MONOTONIC)-sampled_at>=1;}
  void sample(bool final=false){
    if(!cgroup_on || pid<=0)return;
    sampled_at=now(CLOCK_MONOTONIC);
    if(cg.empty()){SproutSandboxGroup g;if(sandbox()->worker_group(pid,index,&g))return;cg=g.path;}
    SproutSandboxSample c{};if(sandbox()->sample(cg.c_str(),&c)){cg.clear();return;}
    bool changed=false;
    auto& st=root()->stats;  // a copy's CPU and kills count in its app's totals
    if(c.cpu_us!=last_cpu){st.c.cpu_us+=c.cpu_us>=last_cpu?c.cpu_us-last_cpu:c.cpu_us;last_cpu=c.cpu_us;changed=true;}
    if(c.oom!=last_oom){st.c.oom+=c.oom>=last_oom?c.oom-last_oom:c.oom;last_oom=c.oom;changed=true;}
    if(!copy_of && (c.cur!=stats.mem_cur || c.peak!=stats.mem_peak)){stats.mem_cur=c.cur;stats.mem_peak=c.peak;changed=true;}
    (void)final;if(changed)touch();
  }
  long index=-1;AppSpec spec;
  // A loaded replacement waiting for the old worker's in-flight requests to finish.
  struct Next {pid_t pid=-1;int socket=-1;AppSpec spec;std::function<void(const std::string&)> done;double since=now(CLOCK_MONOTONIC);uint32_t features=spawn_features;DeployKind kind=DEPLOY_PLAIN;} next;
  void drop_next(const char* why){if(next.pid<0)return;Next n=std::move(next);next=Next{};close(n.socket);retire_async(n.pid);if(n.done)n.done(why);}
  void swap_to_next(){Next n=std::move(next);next=Next{};adopt(n.pid,n.socket,n.features);const AppSpec before=spec;spec=n.spec;state_dirty=true;if(n.kind==DEPLOY_WATCHED)watch_begin(before);else{watch=Watch{};rollback_due=false;rollback_tries=0;if(n.kind!=DEPLOY_ROLLBACK)rolled=Rolled{};}if(n.done)n.done("ok replaced "+spec.id);}
  // Design 023, probation and automatic rollback. For the first requests after a deploy the daemon counts the ones that failed: a worker
  // failure (crash, wall, CPU, memory, a failed start), a 5xx the app answered (an uncaught exception is one), and a refusal while the
  // worker restarts. It trips on 3 failures among the first 5 requests, or on more than half of the first 20, inside WATCH_SECONDS. A trip
  // rolls back to the earlier stored version through the blue/green path (the bad worker's work is cut at once), marks the bad version
  // (`rolledback:MS` in the version index) and writes a line in the app's log; the agent leaves a marked version alone. It lives here
  // because only the daemon sees every reply and worker failure, with the swap's clock; the agent and the reconciler see none of them.
  // Cron, queue and alarm deliveries are not counted (a poison message is not a bad release); a crash during one is.
  static constexpr double WATCH_SECONDS=60;
  static constexpr unsigned WATCH_EARLY=5,WATCH_EARLY_FAILS=3,WATCH_FIRST=20;
  struct Watch {bool on=false;double began=0;unsigned seen=0,failed=0;} watch;
  // The last probation rollback of this app: the version the daemon rolled back, when (epoch ms) and why. Kept in memory until a deploy of another version
  // replaces it, and reported by the admin verb `deploy-status` (sproutd serve shows it on GET /apps and does not send that build again).
  struct Rolled {std::string version,why;long long at=0;} rolled;
  bool rollback_due=false;std::string rollback_why;unsigned rollback_tries=0;
  void watch_begin(const AppSpec& before);
  void watch_unit(bool failure){
    if(!watch.on || rollback_due)return;
    watch.seen++;if(failure)watch.failed++;
    const bool early=watch.failed>=WATCH_EARLY_FAILS && watch.seen<=WATCH_EARLY;
    const bool half=watch.failed*2>WATCH_FIRST;
    if(early || half){rollback_due=true;rollback_why=std::to_string(watch.failed)+" of the first "+std::to_string(watch.seen)+" requests failed, "+std::to_string((long)(now(CLOCK_MONOTONIC)-watch.began))+" s after the deploy";watch.on=false;return;}
    if(watch.seen>=WATCH_FIRST)watch.on=false;  // the first 20 passed
  }
  // n requests (at least one unit: a failure with no request in flight is one) failed with the worker.
  void watch_failed(size_t n){for(size_t i=0;i<std::max<size_t>(n,1);i++)watch_unit(true);}
  void auto_rollback();
  // CPU the worker used since it last answered or went idle: requests waiting on I/O
  // use none, so only a handler that spins without answering reaches the budget.
  pid_t pid=-1;double progress_cpu=0,progress_at=0,last_used=now(CLOCK_MONOTONIC);
  // The CPU budget counts what the worker used since it last made progress (answered, streamed, read a body, or went from idle to busy). A
  // CPU clock is a syscall: an idle-to-busy start reads it exactly (progress_reset); a later sign of progress less than 1 ms after the last
  // baseline keeps that baseline (progress_refresh), which counts at most 1 ms of CPU twice against a budget polled every 100 ms and of at
  // least 10 ms. Plan 022 (the hop): two clock syscalls a request become one, and none under load.
  void progress_reset(){progress_cpu=cpu_of(pid);progress_at=now(CLOCK_MONOTONIC);}
  // B7: a rolling CPU budget that a reply does not reset. A leaky bucket of the worker's CPU: it fills with what the worker uses and drains at
  // app-cpu-max (percent of one core), so an app that answers every request quickly but burns more than its share still reaches the limit. The bucket holds
  // the app's cpu-ms limit (at least ROLLING_CPU_FLOOR: a cpu-ms of 50 must not kill a burst of three 20 ms requests) and belongs to the app, not the
  // worker: a killed worker's replacement starts with the debt, so a restart is no way round it. Off (app_cpu_percent 0) it costs nothing.
  double bucket=0,bucket_cpu=0,bucket_at=0;
  bool charge_cpu(double cpu_now,double t){
    if(app_cpu_percent<=0)return false;
    const double drain=app_cpu_percent/100.0;
    bucket=std::max(0.0,bucket+(cpu_now-bucket_cpu)-(bucket_at>0?(t-bucket_at)*drain:0.0));bucket_cpu=cpu_now;bucket_at=t;
    const double cap=std::max(spec.cpu,ROLLING_CPU_FLOOR);
    if(bucket>cap){bucket=cap;return true;}  // the debt a kill leaves is the cap, so the replacement is judged on what it uses from here
    return false;
  }
  void progress_refresh(){const double t=now(CLOCK_MONOTONIC);if(t-progress_at<0.001)return;progress_at=t;progress_cpu=cpu_of(pid);}
  bool busy()const{return incoming || !queue.empty() || !inflight.empty() || waking || !gated.empty() || copies_busy();}
  // Storage S3: a frame the store has not confirmed in store_gate_fail seconds fails (the oldest is the first to expire).
  void gate_sweep(){
    const double t=now(CLOCK_MONOTONIC);
    if(!gated.empty() && t-gated.front().since>store_gate_fail){gate_fail(gated_top,"timeout");return;}
    gate_release();  // S11 N1: frames that were durable but held for want of a served lease leave when it is back
    // M7: after an F the older frames are gone, the newer ones are still held and nothing is outstanding at the store: ask again (backed off)
    gate_retry(t);
  }
  void use(pid_t worker,int socket,uint32_t with=spawn_features){
    attach(socket);pid=worker;asleep=false;background=false;last_used=worker_since=now(CLOCK_MONOTONIC);features=with;gate_clear();
    cg.clear();last_cpu=last_oom=0;stats.mem_cur=stats.mem_peak=0;bucket_cpu=0;touch();
    retire=[worker](){retire_async(worker);};
  }
  // keep: hibernatable sockets stay open (the app is only idle), the rest are closed.
  void sleep(bool keep=false){
    if(pid>0)sample(true);  // the last reading of the worker that is going, before its cgroup is removed
    close_streams();gate_clear();
    if(keep){
      std::vector<WebSocket*> plain;for(auto& [id,ws]:sockets)if(!ws->getUserData()->hib)plain.push_back(ws);
      for(auto* ws:plain){auto* d=ws->getUserData();d->app=nullptr;sockets.erase(d->id);ws->end(1012,"service restart");}
      ws_partial.clear();ws_ghost.clear();ws_unacked=0;
    }
    else close_sockets(1012,"service restart");
    detach();input.clear();output.clear();written=0;held.clear();held_bytes=0;
    for(auto& [id,req]:bodies)if(!req->discard){req->discard=true;req->waiting.clear();if(req->paused && !req->aborted && !req->responded){req->paused=false;req->response->resume();}}
    bodies.clear();
    if(retire){retire();retire=nullptr;}pid=-1;asleep=true;touch();
  }
  // B22: a worker being replaced while it has background work retires on its own (Retiring).
  void hand_off(){
    if(!background || pid<0 || fd<0 || asleep || !retire)return;
    auto r=std::make_unique<Retiring>();r->app=this;r->pid=pid;r->input=take_input();
    close_streams();close_sockets(1012,"service restart");r->attach(release());retire=nullptr;output.clear();written=0;held.clear();held_bytes=0;
    Retiring::all().push_back(std::move(r));
  }
  // Replace the worker of an idle app (redeploy); a dead app comes back. The new module
  // reports its own triggers.
  // Whether the app keeps state that two workers must not write at once: Durable Objects (the runtime has reported them; alarms are theirs)
  // or capture. A queue consumer is not counted: its deliveries come from the daemon's `due` trigger, which the old worker no longer gets.
  // Conservative until plan 013's owner note says it exactly.
  bool owns_storage()const{return !spec.capture.empty() || !do_note.empty();}
  // Storage S1 (dark behind owner-lock): an app that owns storage cannot run a canary beside its worker, because the second worker would
  // either fail every storage call (SB_OWNER_LOCK=deny) or, without the lock, write the same files. Split needs routing (storage stage 2).
  bool split_refused()const{return owner_lock_on && owns_storage();}
  bool handing_over()const{return draining && owner_lock_on && owns_storage();}
  // Design 023 (finding 4): the old worker of an app that owns storage does not run on beside the new one (background work of a Durable
  // Object kept writing from a second instance for the rest of its grace). It ends with the swap, and the app's log says so.
  void adopt(pid_t worker,int socket,uint32_t with=spawn_features){
    if(!owns_storage())hand_off();
    else if(background && pid>=0 && fd>=0 && !asleep)app_log(spec.state,"deploy: ended the previous worker's background work with the swap (the app owns storage; two workers would write to it)");
    sleep();forget_triggers();dead=false;failures=0;retry_at=0;use(worker,socket,with);
  }
  // Answers 503 to what the worker had in flight and, unless keep_queue, to what waited for it. keep_queue: a replacement worker is
  // waiting and takes the queue over (the requests that waited for the old worker did nothing wrong).
  size_t reject(const char* why,const char* outcome=nullptr,bool keep_queue=false){
    // Taken first: a trigger's callback may queue the next one.
    auto sent=std::move(inflight);inflight.clear();close_streams();gated.clear();gated_bytes=0;
    std::deque<std::shared_ptr<Request>> waiting;
    size_t& queued_bytes=root()->bytes;
    // The byte count is the app's, shared by its workers: with copies (this is one, or has some holding requests) only what is rejected here is taken off it.
    const bool shared=copy_of || copies_busy();
    if(keep_queue){for(auto& [id,s]:sent)queued_bytes-=std::min(queued_bytes,s.request->packet.size());}
    else{
      waiting=std::move(queue);queue.clear();
      if(shared){
        for(auto& [id,s]:sent)queued_bytes-=std::min(queued_bytes,s.request->packet.size());
        for(auto& req:waiting)queued_bytes-=std::min(queued_bytes,req->packet.size());
      }else queued_bytes=0;
    }
    size_t users=0;
    for(auto& [id,s]:sent)if(!s.request->aborted){if(!s.request->internal)users++;s.request->outcome=outcome;answer(s.request,"503 Service Unavailable",why);}
    for(auto& req:waiting)if(!req->aborted){if(!req->internal)users++;answer(req,"503 Service Unavailable",why);}
    return users;  // the requests of clients that were answered
  }
  // The replacement takes over although the old worker still has work: after DEPLOY_DRAIN seconds, or once DRAIN_QUEUE requests wait.
  // What the old worker has in flight is cut (a 503; a cron or queue delivery is retried by its schedule), with a line in the app's log.
  const char* drain_due(double t)const{
    if(t-next.since>DEPLOY_DRAIN)return "the 30 s drain ended";
    if(queue.size()>=DRAIN_QUEUE)return "half the request queue is waiting";
    return nullptr;
  }
  void cut_for_swap(const char* why){
    for(auto& [id,s]:inflight)app_log(spec.state,std::string("deploy: cut ")+(s.request->internal?"a trigger run ("+s.request->detail+")":"a request")+" that was still running when the swap could not wait longer ("+why+")");
    reject("app restarting",nullptr,true);
  }
  // Send request REQ (taken off the queue) to this worker: its frame, and its streamed body from where it is.
  bool send_request(const std::shared_ptr<Request>& req){
    try{
      if(inflight.empty())progress_reset();
      uint32_t id=next_id++;if(!id || id>=BODY_FRAME){id=1;next_id=2;}std::string frame;number(frame,id);frame+=req->packet;
      req->holder=this;
      inflight.emplace(id,Sent{req,now(CLOCK_MONOTONIC),req->limit>0?req->limit:spec.wall});send_frame_deferred(frame);
      // B19: a streamed body follows its request: what arrived so far, then the rest live.
      if(req->streamed && !req->discard){
        req->sent_id=id;bodies[id]=req;
        const size_t n=std::min(req->waiting.size(),BODY_WINDOW);const bool all=n==req->waiting.size();
        if(n)body_frame(id,0,std::string_view(req->waiting).substr(0,n));
        req->waiting.erase(0,n);req->unacked+=n;
        if(all && req->body_end){body_frame(id,1,{});req->end_sent=true;}
      }
      return true;
    }catch(const std::exception& e){failure(e.what());return false;}
  }
  // Send queued requests while there is room. Nothing new goes to a worker that a loaded replacement is waiting to take over. One worker (the usual case,
  // and every app while the copies knob is 1) takes the queue in order, as it always has; with copies running, each request goes to the copy with the fewest
  // in flight (src/app-copies.h), and a trigger or an upgrade waits for the primary.
  void pump(){
    if(copy_of){copy_of->pump();return;}
    if(copies_running()){pump_copies();return;}
    if(dead || asleep || waking || pid<0 || next.pid>0)return;
    while(!queue.empty() && inflight.size()<MAX_INFLIGHT){
      auto req=queue.front();queue.pop_front();
      if(req->aborted){bytes-=req->packet.size();continue;}
      if(!req->internal && !req->streamed && now(CLOCK_MONOTONIC)-std::max(req->queued_at,worker_since)>MAX_QUEUE_WAIT){bytes-=req->packet.size();answer(req,"503 Service Unavailable","app queue full");continue;}
      if(!send_request(req))break;  // the worker failed: failure() has dealt with the queue
    }
  }
  // ---- copies ---------------------------------------------------------------------------------------------------------------------------------
  // The worker takes requests: it runs, is not draining, and no replacement waits to take the app over (the primary's `next`).
  bool takes_work()const{return !dead && !asleep && !waking && pid>=0 && fd>=0 && !retiring && (copy_of || next.pid<=0);}
  bool copy_running()const{return pid>0 && !asleep && !waking;}
  size_t copies_running()const{size_t n=0;for(auto& c:copies)if(c->copy_running())n++;return n;}
  size_t copies_starting()const{size_t n=0;for(auto& c:copies)if(c->waking)n++;return n;}
  bool copies_busy()const{for(auto& c:copies)if(c->waking || (c->copy_running() && (!c->inflight.empty() || !c->streams.empty() || c->background || c->ws_unacked || !c->gated.empty())))return true;return false;}
  bool primary_only_waiting()const{for(auto& r:queue)if(!r->aborted && !copy_ok(*r))return true;return false;}
  bool others_take_work()const{for(auto& c:copies)if(c->takes_work())return true;return false;}
  bool any_takes_work()const{return takes_work() || others_take_work();}
  // Whether this app's own state allows another copy now (everything in appcopies::may_spawn but the count of copies and the host's resources).
  appcopies::SpawnFacts copy_facts(bool with_pending=true){
    appcopies::SpawnFacts f;const auto& t=copies_state->tune;
    f.app_max=t.app_max;f.host_max=t.host_max;f.live_extra=(long)copies_running();f.pending_extra=with_pending?(long)copies_starting():0;f.host_live=copies_state->host_live;
    f.eligible=copies_eligible(spec);f.owns_storage=owns_storage();f.owner_lock=owner_lock_on;f.canary=primary!=nullptr || copy_of!=nullptr;
    f.split=canary!=nullptr;f.suspended=suspended;f.swapping=next.pid>0 || deploying.count(spec.id)>0;f.draining=draining;f.crashing=now(CLOCK_MONOTONIC)<copies_blocked;
    f.memory=copies_state->memory;f.rate_ok=copies_state->rate.peek(now(CLOCK_MONOTONIC),t.spawn_rate);
    return f;
  }
  // The app can still add a copy (the clamp on saturated copies holds only then): a spawn in progress or the host's rate do not count against it.
  bool copy_can_grow(){const auto r=appcopies::may_spawn(copy_facts(false),copies_state->tune);return r==appcopies::Refusal::None || r==appcopies::Refusal::Rate;}
  static bool copy_ok(const Request& r){return !r.internal && !r.upgrade;}
  appcopies::View view_of(App* c,bool grow,double t){
    appcopies::View v;v.usable=c->takes_work();v.inflight=c->inflight.size();v.primary=c==this;v.primary_busy=c==this && (open_io() || !sockets.empty() || due_inflight);
    v.limit=appcopies::inflight_limit(c->heat.hot(copies_state->tune),grow);(void)t;return v;
  }
  bool pumping=false;
  void pump_copies(){
    if(queue.empty() || pumping)return;  // a worker that fails inside this loop asks for a pump: the loop goes on by itself
    struct Guard{bool& b;Guard(bool& x):b(x){b=true;}~Guard(){b=false;}} guard(pumping);
    const double t=now(CLOCK_MONOTONIC);const bool grow=copy_can_grow();
    std::vector<App*> inst;inst.push_back(this);for(auto& c:copies)inst.push_back(c.get());
    std::vector<appcopies::View> views;
    for(size_t i=0;i<inst.size();i++){auto v=view_of(inst[i],grow,t);v.index=(int)i;views.push_back(v);}
    bool room=false,under=false;for(auto& v:views){if(v.usable && v.inflight<appcopies::MAX_INFLIGHT)room=true;if(v.usable && v.inflight<v.limit)under=true;}
    // The queue's age is counted from the last time the app held a request back for a copy (room under B18's limit, but not under the clamp's), never from a moment
    // when every worker was simply full: that wait is the overload the 0.5 s refusal is for.
    if(room && !under)room_at=t;
    for(size_t at=0;at<queue.size();){
      bool any=false;for(auto& v:views)if(v.usable && v.inflight<v.limit)any=true;
      if(!any)break;
      auto req=queue[at];
      if(req->aborted){queue.erase(queue.begin()+(long)at);bytes-=req->packet.size();continue;}
      // A request that waited long for a free worker is refused, as with one worker; but not for the time the app had room under B18's limit and held
      // the request back for a copy (the clamp), nor for the time a copy was starting.
      if(!req->internal && !req->streamed && t-std::max({req->queued_at,worker_since,room_at})>MAX_QUEUE_WAIT){queue.erase(queue.begin()+(long)at);bytes-=req->packet.size();answer(req,"503 Service Unavailable","app queue full");continue;}
      const int pick=appcopies::pick(views,!copy_ok(*req));
      if(pick<0){at++;continue;}
      queue.erase(queue.begin()+(long)at);
      inst[(size_t)pick]->send_request(req);
      views[(size_t)pick]=view_of(inst[(size_t)pick],grow,t);views[(size_t)pick].index=pick;
    }
  }
  // Reading and acting, once per 100 ms tick, for the primary's copies: enforce the budgets of each, retire the idle, and add one when the trigger says so.
  void copies_tick(double t){
    for(auto& c:copies)if(c->copy_running())c->copy_check(t);
    for(auto& c:copies)if(c->sample_due())c->sample();
    if(copies_state->tune.app_max<=1 || primary || dead || removed || !copies_eligible(spec))return;
    // The trigger: a copy's JS thread saturated for two polls in a row, with work that no copy can start.
    const auto& tune=copies_state->tune;
    bool hot=false;size_t backlog=queue.size();double oldest=queue.empty()?0:t-queue.front()->queued_at;
    auto read=[&](App* c){
      if(!c->copy_running() && c!=this){c->heat.idle();return;}
      if(c->takes_work() && !c->inflight.empty()){
        c->heat.read(thread_cpu(c->pid),t,tune,app_cpu_percent>0?std::min(1.0,app_cpu_percent/100.0):1.0);  // a worker held to half a core is saturated at half a core
        if(c->heat.hot(tune)){
          hot=true;if(c->inflight.size()>1)backlog+=c->inflight.size()-1;
          for(auto& [id,sent]:c->inflight)oldest=std::max(oldest,t-sent.wall);
        }
      }else c->heat.idle();
    };
    read(this);for(auto& c:copies)read(c.get());
    if(!hot)return;
    auto f=copy_facts();
    const long room=std::max(0L,std::min(f.app_max-1-f.live_extra-f.pending_extra,f.host_max-f.host_live));
    const long want=appcopies::spawn_count(true,backlog,oldest,f.pending_extra,room,tune);
    if(want<=0){
      // Why it did not (counted once per tick that the trigger fired and a copy was wanted).
      if(backlog>0 && oldest>=tune.backlog_wait && f.pending_extra==0){
        const auto why=appcopies::may_spawn(f,tune);
        if(why==appcopies::Refusal::Cap){cc.refused_cap++;copies_state->refused[0]++;}
        else if(why==appcopies::Refusal::Host){cc.refused_host++;copies_state->refused[1]++;}
        else if(why==appcopies::Refusal::Memory){cc.refused_memory++;copies_state->refused[2]++;}
        else if(why==appcopies::Refusal::Crashing)cc.refused_crash++;
      }
      return;
    }
    // A primary whose worker is in a flat leaf (the knob was raised by a reload while it ran) cannot take copies beside it, and must not take the host's spawn
    // tokens for them: counted, and check() restarts it into the nested layout at its next idle moment.
    if(!primary_nested()){cc.refused_flat++;return;}
    for(long i=0;i<want;i++){
      auto why=appcopies::may_spawn(copy_facts(),tune);
      if(why!=appcopies::Refusal::None){
        if(why==appcopies::Refusal::Memory){cc.refused_memory++;copies_state->refused[2]++;}
        else if(why==appcopies::Refusal::Crashing)cc.refused_crash++;
        break;
      }
      if(!copies_state->rate.take(t,tune.spawn_rate))break;
      spawn_copy();
    }
  }
  // Start one extra copy: the same module and limits as the primary, as the app's tenant, in a leaf of the app's cgroup.
  // Where the primary's worker lives: with the layout of this knob it is a leaf of ROOT/app-N. A flag that arrives after the worker started (the adapter deploys,
  // then sends the limits) leaves it flat, and copies beside it would not share the app's ceiling: they wait for its next worker.
  // The answer is kept for the worker it was read for (a /proc read per call would be one per tick per busy app).
  pid_t nested_pid=-1;bool nested_is=true;
  bool primary_nested(){
    if(!cgroup_on)return true;
    if(nested_pid==pid)return nested_is;
    SproutSandboxGroup g;if(sandbox()->worker_group(pid,index,&g))return true;  // not readable: no verdict against it (and none kept)
    const bool is=g.nested!=0;
    nested_pid=pid;nested_is=is;return is;
  }
  void spawn_copy(){
    App* c=nullptr;
    for(auto& x:copies)if(x->asleep && !x->waking){c=x.get();break;}
    if(!c){copies.push_back(std::make_unique<App>());c=copies.back().get();}
    // (A setup that fails leaves the pool entry asleep, so the next attempt takes it again.)
    int pair[2];if(socketpair(AF_UNIX,SOCK_STREAM|SOCK_CLOEXEC,0,pair)){c->asleep=true;return;}
    int log=-1,egress=open_egress(spec.id,&log);if(egress<0){close(pair[0]);close(pair[1]);c->asleep=true;return;}
    c->copy_of=this;c->index=index;c->spec=spec;c->dead=c->removed=false;c->asleep=false;c->waking=true;c->retiring=false;c->retiring_at=0;c->failures=0;c->heat=appcopies::Heat{};
    c->bucket=c->bucket_cpu=c->bucket_at=0;c->progress_cpu=0;
    c->counted=true;copies_state->host_live++;cc.spawned++;touch();
    const int mine=pair[0];const double began=now(CLOCK_MONOTONIC);
    control_channel.push({index,pair[1],{egress,log},encode(spec,index,true),[this,c,mine,began](pid_t worker){
      c->waking=false;
      if(removed || worker<0){
        close(mine);if(worker>=0)retire_async(worker);
        c->asleep=true;c->unregister();
        if(worker<0 && !removed){cc.crashed++;copy_crashes++;copy_crash_at=now(CLOCK_MONOTONIC);copies_blocked=now(CLOCK_MONOTONIC)+appcopies::crash_backoff(copy_crashes,copies_state->tune);touch();}
        return;
      }
      c->spec.cpu=spec.cpu;c->spec.wall=spec.wall;c->spec.copies=spec.copies;  // what changed while it was starting (limits, the flag)
      c->use(worker,mine);c->born=now(CLOCK_MONOTONIC);
      {const double took=c->born-began;cc.spawn_s+=took;cc.spawn_last=took;cc.spawn_max=std::max(cc.spawn_max,took);}
      cc.peak=std::max<uint64_t>(cc.peak,copies_running());touch();
      if(draining || next.pid>0 || suspended || !copies_eligible(spec))c->retiring=true;  // the app no longer allows it (`limits ID copies 0` while it started)
      pump();
    },true});
  }
  void unregister(){if(counted){counted=false;copies_state->host_live--;}}
  // `limits ID cpu-ms|wall-ms` (and a reload) reach the copies that run now, as they do the primary from its next request; memory and storage, as for the primary, from a worker's next start.
  void sync_copy_limits(){for(auto& c:copies)if(c->copy_running()){c->spec.cpu=spec.cpu;c->spec.wall=spec.wall;c->spec.copies=spec.copies;}}
  // A good reply from a copy: the crashes "in a row" are forgotten only after 30 s with no crash, so a poison request among healthy ones (it kills two copies every
  // time, and the replies between would otherwise clear the count) still reaches the back-off. It never touches the primary's own back-off (`failures`).
  double copy_crash_at=0;
  void copy_calm(){if(copy_crashes && now(CLOCK_MONOTONIC)-copy_crash_at>30)copy_crashes=0;}
  // A copy that takes no new request and goes once it has nothing to do. Every copy of an app that is redeployed, removed, suspended, split or drained.
  void retire_copies(){for(auto& c:copies)if(c->copy_running() || c->waking)c->retiring=true;}
  // At once, with an answer for what was in flight (the app is being removed).
  void kill_copies(const char* why){
    for(auto& c:copies){
      if(!c->copy_running()){if(c->waking)c->retiring=true;continue;}
      c->reject(why);c->sleep();c->unregister();
    }
  }
  // An extra copy's own tick: its request and CPU budgets (as the primary's), then retirement.
  void copy_check(double t){
    App* r=copy_of;
    if(dead || asleep || waking)return;
    if(!inflight.empty() || !streams.empty() || !gated.empty()){if(enforce(t))return;}
    const auto& tune=copies_state->tune;
    // Forced out (no hysteresis, once idle): the app may no longer have copies, or the host is short of memory.
    const auto why=appcopies::may_spawn(r->copy_facts(false),tune);
    using R=appcopies::Refusal;
    bool forced=retiring || why==R::Off || why==R::NotEligible || why==R::Split || why==R::Suspended || why==R::Swapping || why==R::Draining;
    // (Memory pressure is not judged here: shed_one_copy marks one copy a reading, and that copy is then `retiring`.)
    appcopies::Life l;l.age=t-born;l.idle_for=t-last_used;l.forced=forced;
    l.busy=!inflight.empty() || !streams.empty() || background || ws_unacked || !gated.empty() || !sockets.empty();
    if(forced && l.busy){
      retiring=true;if(!retiring_at)retiring_at=t;
      // A copy that is being ended finishes what it holds for as long as a swapped-out worker may (DEPLOY_DRAIN): a stream that never ends, or a timer that rearms, does not keep an old version alive.
      if(t-retiring_at>DEPLOY_DRAIN){app_log(r->spec.state,"copies: ended a retiring copy that was still busy after the drain");reject("app restarting");sleep();unregister();r->cc.retired++;r->touch();}
      return;
    }
    if(appcopies::retire_due(l,tune)){sleep();unregister();r->cc.retired++;r->touch();}
  }
  // The request and CPU budgets of a worker with work: false if it is within them; else the worker has been failed.
  bool enforce(double t){
    for(auto& [id,sent]:inflight)if(!sent.held && t-sent.wall>sent.limit){failure("request deadline exceeded");return true;}
    const double cpu_now=cpu_of(pid);
    if(cpu_now-progress_cpu>spec.cpu){failure("request CPU budget exceeded");return true;}
    if(charge_cpu(cpu_now,t)){failure("request CPU budget exceeded");return true;}
    return false;
  }
  // A worker crashed (or was ended for its budget) with requests in flight: those that cannot be run again fail, 500 for a crash and 503 for a
  // budget, as they would alone; a GET or HEAD without a body that this was not the cause of runs once more on another worker (back to the front of the
  // app's queue). The queue itself is not touched. Returns the clients that were answered.
  size_t crash_inflight(const char* outcome){
    auto sent=std::move(inflight);inflight.clear();close_streams();gated.clear();gated_bytes=0;
    App* r=root();const double t=now(CLOCK_MONOTONIC);size_t users=0;
    const bool crash=!strcmp(outcome,"exception"),wall=!strcmp(outcome,"exceededWallTime");
    std::vector<std::shared_ptr<Request>> again;
    for(auto& [id,s]:sent){
      auto& q=s.request;
      if(q->aborted){r->bytes-=std::min(r->bytes,q->packet.size());continue;}
      const bool own_fault=wall && !s.held && t-s.wall>s.limit;  // this request is the one that hit its wall
      if((crash || (wall && !own_fault)) && q->retriable && !q->retried && !q->internal && !q->streamed){
        q->retried=true;q->holder=nullptr;q->sent_id=0;q->queued_at=t;again.push_back(q);continue;
      }
      if(!q->internal)users++;
      r->bytes-=std::min(r->bytes,q->packet.size());q->outcome=outcome;
      if(crash)answer(q,"500 Internal Server Error","app crashed");else answer(q,"503 Service Unavailable","app unavailable");
    }
    for(auto& q:again)r->queue.push_front(q);
    return users;
  }
  // An extra copy failed (crashed, or was ended for its budget): only its own requests fail; the queue stays with the app, goes to the surviving
  // copies, and a copy is started again only if the trigger asks for one. Three in a row stop new copies for a while.
  void copy_failed(const char* outcome){
    App* r=copy_of;
    {const size_t users=crash_inflight(outcome);if(!retiring)r->watch_failed(users);}
    sleep();unregister();
    r->cc.crashed++;r->copy_crashes++;r->copy_crash_at=now(CLOCK_MONOTONIC);
    r->copies_blocked=now(CLOCK_MONOTONIC)+appcopies::crash_backoff(r->copy_crashes,copies_state->tune);r->touch();
    r->pump();r->settle();
  }
  // The queue has nobody to take it (a retried request, and the last worker gone): wake the app, or refuse as an app that restarts does.
  void settle(){
    if(queue.empty() || any_takes_work() || waking || dead || removed)return;
    if(asleep && !restarting())wake();else if(asleep)reject("app restarting");
  }

  void wake(){
    int pair[2];if(socketpair(AF_UNIX,SOCK_STREAM|SOCK_CLOEXEC,0,pair)){reject("app unavailable");return;}
    int log=-1,egress=open_egress(spec.id,&log);if(egress<0){close(pair[0]);close(pair[1]);reject("app unavailable");return;}
    asleep=false;waking=true;int mine=pair[0];wake_began=now(CLOCK_MONOTONIC);touch();
    control_channel.push({index,pair[1],{egress,log},encode(spec,index),[this,mine](pid_t worker){
      waking=false;
      if(removed){close(mine);if(worker>=0)retire_async(worker);return;}
      if(worker<0){close(mine);asleep=true;failed();stopped("worker failed to start");watch_failed(reject("app unavailable",nullptr,others_take_work()));pump();return;}
      {App* s=stats_owner();s->stats.c.woke((uint64_t)((now(CLOCK_MONOTONIC)-wake_began)*1e6));s->touch();}
      use(worker,mine);ws_resume();pump();  // the open sockets first: a request may construct an object that lists them
    }});
  }
  double log_checked=0;
  // B21: new lines of the log go to whoever tails the app, read from where the tail started
  // (or the last read) on each check and before each request event, at most 256 KiB at a time.
  off_t tail_at=-1;std::string tail_partial;
  void tail_start(){
    if(tail_at>=0)return;struct stat st;
    tail_at=stat(log_path(spec.state).c_str(),&st)?0:st.st_size;tail_partial.clear();
  }
  void pump_tail(){
    if(removed || !tail_watching(index)){tail_at=-1;tail_partial.clear();return;}
    if(tail_at<0)tail_start();
    LogPipe::drain(spec.state);  // what the worker has written is in the pipe until the frontend reads it
    int fd=open(log_path(spec.state).c_str(),O_RDONLY|O_CLOEXEC);if(fd<0)return;
    struct stat st;if(!fstat(fd,&st) && st.st_size<tail_at)tail_at=0;  // rotated or truncated
    char buffer[65536];size_t budget=256<<10;ssize_t n;
    while(budget && (n=pread(fd,buffer,std::min(sizeof(buffer),budget),tail_at))>0){tail_at+=n;budget-=(size_t)n;tail_partial.append(buffer,(size_t)n);}
    close(fd);
    // A stored line carries the time the host read it (src/log-stamp.h): that is the event's ts; a line an older host wrote has none and gets the time of this read.
    size_t at=0,end;
    auto emit_line=[&](size_t from,size_t to){
      size_t text=from;const long long ts=log_stamp::parse(tail_partial,from,text);if(text>to)text=to;
      // request-log's own lines are already request events.
      if(!tail_partial.compare(text,17,"sproutd: request "))return;
      tail_emit(index,event_head("log",spec.id,ts)+",\"message\":"+json_string(tail_partial.substr(text,to-text))+"}");
    };
    while((end=tail_partial.find('\n',at))!=std::string::npos){emit_line(at,end);at=end+1;}
    tail_partial.erase(0,at);
    if(tail_partial.size()>65536){emit_line(0,tail_partial.size());tail_partial.clear();}
  }
  // A worker that stopped (crash, budget, load failure): a line in the app's own log, and an
  // exception event for tails.
  void stopped(const std::string& why){
    app_log(spec.state,"worker stopped: "+why);
    {App* s=stats_owner();appstats::Event e;e.at_ms=(long long)epoch_ms();e.outcome="workerStopped";e.message=why;auto& r=s->stats.ring();appstats::Rings::push(r.exc,r.exc_seq,std::move(e));s->touch();}
    if(tail_watching(index)){pump_tail();tail_emit(index,event_head("exception",spec.id)+",\"message\":"+json_string(why)+"}");}
  }
  void check(){
    if(watch.on && now(CLOCK_MONOTONIC)-watch.began>WATCH_SECONDS)watch.on=false;
    if(rollback_due && !removed && !dead)auto_rollback();
    if(primary && retired && !removed && !busy() && streams.empty()){sleep();asleep=false;dead=removed=true;return;}
    // Design 048: a queue that nobody takes (the primary crashed or slept beside copies that have since gone, or are all retiring) wakes the primary once its back-off ends.
    // (A trigger or an upgrade waits for the primary even while a copy runs, so it counts here.)
    if(restartable && !copies.empty() && asleep && !waking && !dead && !removed && !suspended && !copy_of && !queue.empty() && !restarting() && (!others_take_work() || primary_only_waiting()))wake();
    pump_tail();
    if(double t=now(CLOCK_MONOTONIC);t-log_checked>10){log_checked=t;pump_tail();cap_log(spec.state);}
    if(due_at>=0 && !due_inflight && !draining && restartable && !removed && !suspended && !dead && !restarting() && epoch_ms()>=due_at)deliver_due();
    // A replacement waits for open streams too, at most BACKGROUND_GRACE; then they are cut.
    if(next.pid>0 && !waking){
      const double t=now(CLOCK_MONOTONIC);
      const bool settled=inflight.empty() && (streams.empty() || t-next.since>BACKGROUND_GRACE);
      const char* why=settled?nullptr:next.kind==DEPLOY_ROLLBACK?"rolling back a version that failed":drain_due(t);
      if(settled || why){if(why)cut_for_swap(why);swap_to_next();pump();return;}
    }
    if(!copies.empty() || copies_state->tune.app_max>1)copies_tick(now(CLOCK_MONOTONIC));
    if(crons_save_due){const double t=now(CLOCK_MONOTONIC);if(t-crons_saved_at>=10){crons_saved_at=t;crons_save_due=false;state_dirty=true;}}
    if(dead || asleep || waking)return;
    // A suspended app's worker stops as soon as nothing is in flight (admin `suspend` only stops an idle one): the storage host role replaces
    // the app's files once the worker is gone, and a worker that kept running after its last request would never be.
    if(suspended && !busy()){sleep();return;}
    if(!gated.empty())gate_sweep();
    // Design 048: an eligible app whose worker is flat (it started before the knob was raised) restarts into the nested layout at its first idle moment, so that it can
    // have copies; a worker with background work, sockets or a next version waiting is left alone.
    if(copies_state->tune.app_max>1 && !primary && !copy_of && copies_eligible(spec) && !suspended && !busy() && queue.empty() && !open_io() && !background && next.pid<=0 && !deploying.count(spec.id) && !primary_nested()){
      sleep(true);return;
    }
    if(!inflight.empty() || !streams.empty() || ws_unacked || !gated.empty()){
      enforce(now(CLOCK_MONOTONIC));
    }
    else if(const int r=reap_wanted()){
      // Study 113 (wake tail): an idle reap is queued, not done here (reap_enqueue). A handover's goes at once.
      if(r==REAP_NOW)reap();else if(!reap_queued){reap_queued=true;reap_enqueue(this);}
    }
  }
  // Whether the reap branch of check() puts this app's worker to sleep: REAP_IDLE (idle past reap-ms) or REAP_NOW (a handover), else 0.
  static constexpr int REAP_IDLE=1,REAP_NOW=2;
  int reap_wanted(){
    if(!((reap_after>0 || handing_over()) && !incoming && queue.empty() && !open_io() && !copies_running() && !copies_starting()))return 0;
    // Storage S1: while this daemon drains for a handover, a worker that owns storage sleeps the moment its app is idle (it would
    // otherwise hold the app's owner lock until the daemon exits, and the new daemon's worker would wait for it). The new daemon
    // delivers the triggers now, so nothing here is due.
    if(handing_over())return background?0:REAP_NOW;
    const double idle=now(CLOCK_MONOTONIC)-last_used;
    // Not just before a due trigger (B22): it would wake the app straight away.
    const bool due_soon=due_at>=0 && due_at-epoch_ms()<1000;
    return idle>reap_after && !due_soon && (!background || idle>reap_after+BACKGROUND_GRACE)?REAP_IDLE:0;
  }
  void reap(){{App* s=primary?primary:this;s->stats.c.sleeps++;s->touch();}sleep(true);}
  // A queued reap, when its turn comes (reap_run): done only if check() would still reach the reap branch and take it now. An app that got a
  // request, a trigger, a swap or a removal meanwhile stays as it is; the next tick decides again. App objects are never freed (apps and
  // copies only grow), so a queued pointer stays valid.
  void reap_queued_turn(){
    reap_queued=false;
    if(dead || asleep || waking || suspended || (primary && retired) || next.pid>0 ||!inflight.empty() || !streams.empty() || ws_unacked || !gated.empty())return;
    if(reap_wanted())reap();
  }
  void failure(const char* error)override{
    fprintf(stderr,"native app unavailable: %s\n",error);
    if(!removed){App* s=stats_owner();s->stats.c.crashes++;s->touch();}
    sample(true);detach();held.clear();held_bytes=0;gate_clear();
    close_sockets(1011,"app unavailable");
    if(retire){retire();retire=nullptr;}
    const char* outcome=!strcmp(error,"request deadline exceeded")?"exceededWallTime":!strcmp(error,"request CPU budget exceeded")?"exceededCpu":"exception";
    if(!removed)stopped(error);
    if(copy_of){copy_failed(outcome);return;}
    // A waiting replacement takes over from a failed worker and takes the queue with it: only what the old worker had in flight failed
    // (design 023: a 40 s request that hit the wall used to answer 503 to all 581 requests that waited behind it).
    if(next.pid>0){watch_failed(reject("app unavailable",outcome,true));swap_to_next();pump();return;}
    // Design 048: the primary crashed with copies running beside it. Its own requests fail (or are run again), the queue goes to the copies, and the
    // primary restarts when the next request or trigger wakes it, as an app does after a crash.
    if(copies_running()){
      watch_failed(crash_inflight(outcome));sleep();failed();pump();
      // Copies that are all retiring take nothing: a queue (the retried GETs among it) with nobody to run it starts the primary again at once instead of waiting for a
      // request that may never come (check() does the same once a back-off has run out).
      // (Only the first crash in a row skips the back-off: a primary that keeps crashing waits for check()'s wake, after the back-off that failed() grows.)
      if(restartable && failures<=1 && !queue.empty() && !others_take_work()){retry_at=0;wake();}
      return;
    }
    watch_failed(reject("app unavailable",outcome));
    if(!restartable){dead=true;return;}
    sleep();failed();
  }
  // ---- Storage S3: the acknowledgement gate (design 029 section 3.2) -----------------------------------------------------------------
  // A frame that leaves the worker for a client (a reply, a stream chunk, a WebSocket message or close) waits here when it carries a
  // commit position the store has not confirmed yet, and the frames behind it wait with it (order is kept: Cloudflare's output gate is
  // per object, not per request). The store is asked once per new position; its answer releases everything up to it, in order, to
  // the code below that handled these frames before the gate existed. A held reply stays in `inflight` (the swap waits for it, a
  // failure answers it 503) but its deadline does not run. Not held, ever: frames without a position (old runtimes, apps off the
  // gate), requests that wrote nothing unconfirmed, background notes.
  struct Gated {uint64_t pos;std::string packet;double since;};
  std::deque<Gated> gated;size_t gated_bytes=0;  // S2: what `gated` holds, in bytes; a worker that writes frames faster than the store confirms them fails (gate_fail) past GATED_MAX
  static constexpr size_t GATED_MAX=32u<<20;
  static size_t gated_cost(size_t packet){return packet+64;}  // a held frame costs its bytes and its queue entry (a worker that sends 12-byte frames pays for the entry too)
  GateClient gc;  // gate-client.h: positions the host numbers itself (B2), the re-ask after an F (M7)
  bool gate_on()const{return !store_gate_path.empty() && is_scope(spec.capture) && scope_flag(spec.capture.substr(6),"gate");}
  void gate_ask(uint64_t pos);
  bool store_blocked();  // S4: this app's storage shard is not served by this host right now (the read lease)
  void gate_retry(double t);
  bool store_lapsed();   // M3: the store is connected but the lease is gone (told 0, or an S 1 that is too old)
  void gate_confirm(uint64_t pos);
  // Frames up to the confirmed position leave, while the lease is served (receive_frame may fail the worker and clear the queue: the loop looks again each time).
  void gate_release(){
    while(!gated.empty() && gated.front().pos<=gc.confirmed){
      const Release r=release_decision(store_lapsed(),store_blocked());
      if(r==Release::Wait)return;
      if(r==Release::Fail){gate_fail(gated.front().pos,"storage not served");return;}
      auto g=std::move(gated.front());gated.pop_front();gated_bytes-=std::min(gated_bytes,gated_cost(g.packet.size()));
      // S2: a held frame the worker made bad (a WebSocket limit, an unexpected id) fails this worker here, and nobody else: gate_release runs from the 100 ms timer
      // (an exception there ends the frontend) and from the store's lines (an exception there drops the store connection and every tenant's leases).
      try{receive_frame(g.packet);}catch(const std::exception& e){failure(e.what());return;}
    }
  }
  void gate_fail(uint64_t pos,const char* why);
  static constexpr uint64_t GATE_POS_MAX=1ull<<40;  // a worker's own commit count never gets near this; a stamp above it is not a count
  uint64_t gated_top=0;  // the highest position held in `gated` (meaningful while it is not empty)
  uint64_t raw_top=0;    // the highest stamp this worker has sent (the worker's own numbering)
  // The checks receive_frame makes on a reply's status and headers, run on a copy of the same rules (src/reply-rules.h).
  static void check_reply_header(SproutBytes name,SproutBytes value){
    const std::string_view n(name.data?name.data:"",name.length),v(value.data?value.data:"",value.length);
    if(!reply_rules::name_ok(n) || !reply_rules::value_ok(v) || (reply_rules::is(n,"content-length") && reply_rules::declared_length(v)<0))throw std::runtime_error("invalid reply header");
  }
  static void validate_reply(std::string_view packet){
    Reader r{packet};r.number();const uint32_t status=r.number(),count=r.number();
    if(count>1024 || !reply_rules::status_ok(status))throw std::runtime_error("invalid reply");
    for(uint32_t i=0;i<count;i++){auto key=r.field();auto value=r.field();check_reply_header(key,value);}
    r.field();r.number();r.number();r.number();r.number();r.end();  // the body, the stream and socket ids, the position: the whole shape, so a frame that is held can be parsed again without a throw
  }
  void gate_tell_worker(){
    if(fd<0 || pid<0 || asleep)return;
    try{std::string f;number(f,0);number(f,CONFIRM_MARK);const uint64_t c=gc.to_worker();number(f,(uint32_t)c);number(f,(uint32_t)(c>>32));send_frame(f);}catch(const std::exception& e){failure(e.what());}
  }
  // The position of a frame that a client can observe, or false for one that is not (a control frame, a hibernation note).
  static bool gate_observable(std::string_view p,uint64_t& pos){
    if(p.size()<12)return false;uint32_t id;memcpy(&id,p.data(),4);
    if(id==0)return false;
    if(id==WS_FRAME){uint32_t kind;memcpy(&kind,p.data()+8,4);if((kind&~MORE)>2)return false;}
    uint32_t lo,hi;memcpy(&lo,p.data()+p.size()-8,4);memcpy(&hi,p.data()+p.size()-4,4);pos=(uint64_t)lo|(uint64_t)hi<<32;return true;
  }
  void gate_clear(){gated.clear();gated_bytes=0;raw_top=0;gc.new_worker();}
  void receive(std::string_view packet)override{
    uint64_t pos=0;
    if(gate_on() && gate_observable(packet,pos)){
      // S2: a stamp above GATE_POS_MAX is no count of commits: the worker fails. A runtime's counter only grows (sb_commit_hold = ++sb_commit_seq), but frames do not always
      // reach the socket in the order they were stamped (a WebSocket message written before its upgrade reply is held in `pending` and leaves after the reply, with the older stamp), so
      // a stamp below the last one is not refused: it is read as the last one. The queue then stays in order (it waits for what went out before it, as the output gate wants), and
      // a worker that stamps backwards on purpose gets nothing out of it: everything held is still failed by the cap, up to `gated_top`.
      if(pos>GATE_POS_MAX)throw std::runtime_error("invalid commit position");
      if(pos<raw_top)pos=raw_top;else raw_top=pos;
      pos=gc.lift(pos);gc.observe(pos);
      uint32_t id;memcpy(&id,packet.data(),4);
      const bool lapsed=store_lapsed();
      // S11 N1: it leaves only on a lease that is served now. `!lapsed` was also true while the store connection was down (nothing known about the lease).
      if(reply_may_leave(gated.empty(),pos,gc.confirmed,!store_blocked())){receive_frame(packet);return;}
      if(id!=STREAM_FRAME && id!=WS_FRAME){auto it=inflight.find(id);if(it!=inflight.end())it->second.held=true;}
      // S2: a reply the host would refuse is refused now, while it is held, so it fails the worker at once and not 30 s later from the release path.
      if(id!=STREAM_FRAME && id!=WS_FRAME)validate_reply(packet);
      gated_top=gated.empty()?pos:std::max(gated_top,pos);
      gated.push_back(Gated{pos,std::string(packet),now(CLOCK_MONOTONIC)});gated_bytes+=gated_cost(packet.size());
      // S2: past the cap everything held fails, up to the highest position held (the worker stamps the positions, so the frame that tripped the cap may be below the front).
      if(gated_bytes>GATED_MAX){gate_fail(gated_top,"too much held for the store");return;}
      // M3: the reply of a gated app does not leave on a lease that ran out (the check at admission is long past for a request of 30 s)
      if(lapsed){gate_fail(pos,"storage not served");return;}
      gate_ask(pos);return;
    }
    receive_frame(packet);
  }
  void receive_frame(std::string_view packet){
    Reader r{packet};uint32_t id=r.number();
    if(id==0){  // B22: the worker's background state (0, 1), or a note from its runtime (2)
      uint32_t kind=r.number();
      if(kind==2){auto text=r.field();r.end();
        // Storage S3: the runtime asks for a confirmation (before an outgoing call, in storage.sync()): "gate POSITION".
        if(text.length>5 && !memcmp(text.data,"gate ",5) && gate_on()){const uint64_t p=strtoull(std::string(text.data+5,text.length-5).c_str(),nullptr,10);if(p>GATE_POS_MAX)throw std::runtime_error("invalid commit position");gate_ask(gc.lift(p));return;}
        note(std::string(text.data,text.length));return;}
      if(kind==3){uint32_t request=r.number(),consumed=r.number(),closed=r.number();r.end();body_credit(request,consumed,closed!=0);return;}
      if(kind==4){
        uint32_t socket=r.number(),bytes=r.number();r.end();
        progress_refresh();last_used=now(CLOCK_MONOTONIC);
        auto it=sockets.find(socket);
        if(it==sockets.end()){
          if(auto g=ws_ghost.find(socket);g!=ws_ghost.end()){const size_t n=std::min<size_t>(g->second,bytes);g->second-=n;ws_unacked-=std::min(ws_unacked,n);if(!g->second)ws_ghost.erase(g);}
          return;
        }
        auto* d=it->second->getUserData();const size_t n=std::min<size_t>(d->unacked,bytes);d->unacked-=n;ws_unacked-=std::min(ws_unacked,n);
        while(!d->held.empty() && d->unacked<=WS_WINDOW){
          auto& [text,bytes]=d->held.front();
          try{ws_frame(socket,text?0:1,0,bytes);}catch(const std::exception& e){failure(e.what());return;}
          d->unacked+=bytes.size();ws_unacked+=bytes.size();d->held_bytes-=bytes.size();d->held.pop_front();
        }
        if(d->paused && d->held.empty() && d->unacked<=WS_WINDOW){d->paused=false;ws_pause(it->second,false);}
        return;
      }
      if(kind>1)throw std::runtime_error("invalid control frame");
      background=kind!=0;r.end();return;
    }
    if(id==STREAM_FRAME){
      uint32_t stream=r.number(),kind=r.number();auto data=r.field();r.number();r.number();r.end();
      if(kind>2)throw std::runtime_error("invalid stream frame");
      progress_refresh();last_used=now(CLOCK_MONOTONIC);
      auto it=streams.find(stream);if(it==streams.end())return;  // the client already went away
      auto req=it->second;auto* res=req->response;
      if(kind==0){
        if(req->declared>0){
          // A declared length: identity framing. What the app writes past it is dropped (credited, not sent).
          const size_t take=std::min<size_t>(data.length,(size_t)req->remaining);req->remaining-=(long long)take;
          if(req->finished || !take){credit_stream(stream,data.length);return;}
          req->owed+=data.length-take;
          req->unsent.append(data.data?data.data:"",take);
          write_declared(stream,req);
          if(req->unsent.size()>MAX_QUEUE){req->aborted=true;abort_stream(stream);res->close();}
          return;
        }
        bool sent=true;res->cork([&](){sent=res->write(std::string_view(data.data?data.data:"",data.length));});
        // Flow control: the worker's pump is credited for what the connection took, at once when uWS sent it all and
        // when the socket drains otherwise. A pump that ignores it (an older runtime) is cut off below.
        req->owed+=data.length;
        if(sent){req->backlog=0;const size_t n=req->owed;req->owed=0;credit_stream(stream,n);return;}
        // A client that reads slower than the app writes: uWS holds what it could not send
        // until the socket drains. Cut the stream off once that backlog passes MAX_QUEUE.
        if(!req->backlog)res->onWritable([this,stream,req](uintmax_t){req->backlog=0;const size_t n=req->owed;req->owed=0;credit_stream(stream,n);return true;});
        req->backlog+=data.length;
        if(req->backlog>MAX_QUEUE){req->aborted=true;abort_stream(stream);res->close();}
        return;
      }
      if(kind==1 && req->declared>0 && req->remaining==0){
        // Everything promised was handed over; keep the stream registered until write_declared finishes
        // draining req->unsent (or onAborted fires), so drain/reap/retire/swap do not tear it down mid-body.
        if(req->finished){streams.erase(it);if(next.pid>0 && inflight.empty() && streams.empty()){swap_to_next();pump();}}
        return;
      }
      streams.erase(it);
      if(kind==1 && req->declared>0 && req->remaining>0){fail_body(req);req->aborted=true;res->close();}  // fewer bytes than the length it promised: the client must see the connection fail
      else if(kind==1){responded(req);res->cork([&](){res->end();});}else{fail_body(req);req->aborted=true;res->close();}
      if(next.pid>0 && inflight.empty() && streams.empty()){swap_to_next();pump();}
      return;
    }
    if(id==WS_FRAME){
      uint32_t socket=r.number(),kind=r.number(),code=r.number();auto data=r.field();r.number();r.number();r.end();
      if(kind==4 || kind==6){
        auto it=sockets.find(socket);if(it==sockets.end())return;auto* d=it->second->getUserData();
        if(kind==4){if(!d->hib){d->hib=true;hib_count++;}}
        else{std::string_view v(data.data?data.data:"",data.length);size_t z=v.find('\0');d->auto_req=std::string(v.substr(0,z));d->auto_res=z==std::string_view::npos?std::string():std::string(v.substr(z+1));}
        return;
      }
      if((kind&~MORE)>2)throw std::runtime_error("invalid WebSocket frame");
      last_used=now(CLOCK_MONOTONIC);progress_refresh();
      // S2: a frame for a socket this app does not have (the client went away, or an id the worker made up) keeps nothing: the map of partial messages only ever holds the
      // sockets that exist, at most WS_PARTIAL_MAX of them and WS_PARTIAL_BYTES in all.
      auto it=sockets.find(socket);
      if(it==sockets.end()){ws_partial.erase(socket);return;}
      auto part_at=ws_partial.find(socket);
      if(kind&MORE){
        if(part_at==ws_partial.end()){
          if(ws_partial.size()>=WS_PARTIAL_MAX)throw std::runtime_error("WebSocket partial message limit");
          part_at=ws_partial.emplace(socket,std::string()).first;
        }
        auto& part=part_at->second;
        size_t held=0;for(auto& entry:ws_partial)held+=entry.second.size();
        if(part.size()+data.length>WS_MAX_MESSAGE || held+data.length>WS_PARTIAL_BYTES)throw std::runtime_error("WebSocket message limit");
        part.append(data.data?data.data:"",data.length);return;
      }
      std::string whole;
      if(part_at!=ws_partial.end()){whole=std::move(part_at->second);ws_partial.erase(part_at);}
      if(!whole.empty()){whole.append(data.data?data.data:"",data.length);data=view(whole);}
      WebSocket* ws=it->second;std::string_view bytes(data.data?data.data:"",data.length);
      if(kind==2){ws->end((int)code,bytes.substr(0,123));return;}  // uWS reports it back through ws_closed
      // A client that reads slower than the app writes: uWS holds what it could not send.
      // One already MAX_QUEUE behind is dropped (the app sees 1006), as a stream is cut off.
      if(ws->getBufferedAmount()>MAX_QUEUE){ws->close();return;}
      ws->send(bytes,kind==0?uWS::OpCode::TEXT:uWS::OpCode::BINARY);
      return;
    }
    uint32_t status=r.number(),count=r.number();
    auto it=inflight.find(id);
    if(it==inflight.end())throw std::runtime_error("unexpected app reply");
    if(count>1024 || !reply_rules::status_ok(status))throw std::runtime_error("invalid reply");
    std::vector<SproutHeader> headers;for(uint32_t i=0;i<count;i++){auto key=r.field();auto value=r.field();headers.push_back({key,value});}auto body=r.field();uint32_t stream=r.number(),socket=r.number();r.number();r.number();r.end();
    // S4: nothing a worker wrote goes onto a client connection unchecked (src/reply-rules.h). Before the request leaves `inflight`, so the refusal answers it 503 as any invalid reply does.
    for(auto& h:headers)check_reply_header(h.name,h.value);
    // Keep the request in flight until validation succeeds so failure returns 503.
    auto pending=it->second.request;inflight.erase(it);root()->bytes-=pending->packet.size();
    last_used=now(CLOCK_MONOTONIC);failures=0;if(copy_of)copy_of->copy_calm();
    // The runtime stamps each reply with the CPU time the request took (x-sb-cpu-ms, three decimals). It is for the host's events and request log: the client never sees it.
    for(size_t i=0;i<headers.size();i++){
      // S4: the headers that frame the message or change the connection are the host's to write (uWS adds the length or the chunking).
      // FD-1: and every `sb-` header is the host's and the edge's (contract C2: `sb-not-owner` means "nothing ran"), never a worker's: a worker's own is dropped.
      if(reply_rules::host_owned(std::string_view(headers[i].name.data,headers[i].name.length)) || reply_rules::edge_owned(std::string_view(headers[i].name.data,headers[i].name.length))){headers.erase(headers.begin()+(long)i);i--;continue;}
      if(headers[i].name.length!=11 || strncasecmp(headers[i].name.data,"x-sb-cpu-ms",11))continue;
      const std::string value(headers[i].value.data,headers[i].value.length);char* end=nullptr;const double cpu=strtod(value.c_str(),&end);
      if(value.size()<=24 && end!=value.c_str() && !*end && std::isfinite(cpu) && cpu>=0)pending->cpu=cpu;  // clamped to the request's wall time in request_done
      headers.erase(headers.begin()+(long)i);i--;
    }
    if(!pending->internal && !(copy_of && retiring))root()->watch_unit(status>=500);  // (a retiring copy is the version before a deploy: its replies are not the new version's probation)  // an uncaught exception is the runtime's 500; any 5xx the app answers counts
    // Nothing left in flight (and no stream or socket starting): the next request starts from a fresh, exact baseline (pump), so a clock read here would be thrown away.
    if(stream || socket || !(inflight.empty() && streams.empty() && !ws_unacked))progress_refresh();
    if(pending->app>=0){
      // An uncaught exception is the runtime's untyped "Internal Server Error" 500 (#179).
      bool typed=false;for(auto h:headers)if(h.name.length==12 && !strncasecmp(h.name.data,"content-type",12))typed=true;
      const bool uncaught=status==500 && !typed && body.length==21 && !memcmp(body.data,"Internal Server Error",21);
      request_done(*pending,(int)status,pending->aborted?"canceled":uncaught?"exception":"ok");
    }
    // B19: a WebSocket handshake answer. The client's connection becomes the socket when it
    // asked for one; otherwise the socket is gone at once and the client gets a 500.
    if(socket && (status!=101 || !pending->upgrade || pending->aborted || pending->internal || stream)){
      try{ws_frame(socket,3,1006,{});}catch(const std::exception& e){failure(e.what());return;}
      if(!pending->internal && !pending->aborted){responded(pending);pending->response->writeStatus("500 Internal Server Error")->end("WebSocket response to a request that is not an upgrade");pending->aborted=true;}
      socket=0;status=status==101?500:status;
    }
    else if(socket){
      std::string protocol;
      for(auto h:headers)if(view_is_nocase(h.name,"sec-websocket-protocol"))protocol.assign(h.value.data,h.value.length);
      auto* res=pending->response;responded(pending);  // the connection becomes the socket: no onAborted or onData for the request after this
      res->cork([&](){res->template upgrade<WsData>(WsData{this,socket},pending->ws_key,protocol,"",pending->ws_context);});
      if(next.pid>0){if(inflight.empty() && streams.empty()){swap_to_next();pump();}return;}
      pump();return;
    }
    if(status==101 && !pending->internal && !pending->aborted){responded(pending);pending->aborted=true;pending->response->writeStatus("500 Internal Server Error")->end("status 101 without a WebSocket");}
    if(pending->internal){
      if(stream){streams.emplace(stream,pending);abort_stream(stream);}  // a trigger's reply has no reader
      auto done=std::move(pending->internal);pending->internal=nullptr;done((int)status);
    }
    else if(stream && pending->aborted){streams.emplace(stream,pending);abort_stream(stream);}
    else if(stream && reply_rules::bodyless(status,pending->head)){
      // S4: a streamed body for a HEAD request, a 204 or a 304 is not written (the client's connection would carry bytes the next request on it did not ask for): the answer
      // ends with its headers and the worker's stream is cancelled.
      auto* res=pending->response;responded(pending);
      long long declared=-1;for(auto h:headers)if(view_is_nocase(h.name,"content-length"))declared=reply_rules::declared_length(std::string_view(h.value.data,h.value.length));
      res->cork([&](){
        res->writeStatus(std::to_string(status));
        for(auto h:headers)if(!view_is_nocase(h.name,"content-length"))res->writeHeader(std::string_view(h.name.data,h.name.length),std::string_view(h.value.data,h.value.length));
        if(declared>=0 && status!=204)res->endWithoutBody((size_t)declared,draining);else res->endWithoutBody(std::nullopt,draining);
      });
      streams.emplace(stream,pending);abort_stream(stream);
    }
    else if(stream){
      // B19: status and headers now; the body follows in stream frames.
      auto* res=pending->response;
      // A length the app declared is sent as Content-Length (uWS then writes the body as it is, not chunked).
      for(auto h:headers)if(view_is_nocase(h.name,"content-length")){pending->declared=reply_rules::declared_length(std::string_view(h.value.data,h.value.length));pending->remaining=pending->declared;}
      if(pending->declared==0){
        responded(pending);
        res->cork([&](){res->writeStatus(std::to_string(status));for(auto h:headers)if(!view_is_nocase(h.name,"content-length"))res->writeHeader(std::string_view(h.name.data,h.name.length),std::string_view(h.value.data,h.value.length));res->end("",draining);});
        streams.emplace(stream,pending);abort_stream(stream);
      }else{
        pending->stream=stream;streams.emplace(stream,pending);
        res->cork([&](){res->writeStatus(std::to_string(status));for(auto h:headers)if(!view_is_nocase(h.name,"content-length"))res->writeHeader(std::string_view(h.name.data,h.name.length),std::string_view(h.value.data,h.value.length));});
      }
    }
    else if(!pending->aborted){
      auto* res=pending->response;responded(pending);
      // The length the app declared is for a HEAD answer (whose body is empty) and a streamed body; uWS counts the rest.
      long long declared=-1;for(auto h:headers)if(view_is_nocase(h.name,"content-length"))declared=reply_rules::declared_length(std::string_view(h.value.data,h.value.length));
      res->cork([&](){
        res->writeStatus(std::to_string(status));
        for(auto h:headers)if(!view_is_nocase(h.name,"content-length"))res->writeHeader(std::string_view(h.name.data,h.name.length),std::string_view(h.value.data,h.value.length));
        // S4: a 204 or a 304 has no body, whatever the worker sent after its headers.
        if(pending->head)res->endWithoutBody(declared>=0?(size_t)declared:body.length,draining);
        else if(status==204 || status==304)res->endWithoutBody(declared>=0 && status!=204?std::optional<size_t>((size_t)declared):std::nullopt,draining);
        else res->end(std::string_view(body.data?body.data:"",body.length),draining);
      });
    }  // draining: Connection: close, so a client does not reuse a connection the daemon is about to drop
    // The old worker hands over once its last in-flight request has answered.
    if(next.pid>0){if(inflight.empty() && streams.empty()){swap_to_next();pump();}return;}
    pump();
  }
  void submit(std::shared_ptr<Request> req){
    if(req->aborted)return;
    // FD-1: this box cannot serve the app's shard right now (gate-client.h, not_owner_refuses). Nothing ran; the header names the shard only, and the body is the storage refusal's.
    if(not_owner_refuses((bool)req->internal,gate_on(),[this]{return store_lapsed();})){
      if(req->app>=0)request_done(*req,503,"notOwner");
      req->response->writeStatus("503 Service Unavailable")->writeHeader("Retry-After","1")->writeHeader("sb-not-owner",std::to_string(store_shard_of(spec.id)))->end("storage is not served by this host right now; retry");
      return;
    }
    if(suspended){answer(req,"503 Service Unavailable","app suspended");return;}
    if(spec.rate>0 && !req->internal){
      const double t=now(CLOCK_MONOTONIC);
      tokens=tokens<0?spec.burst:std::min(spec.burst,tokens+(t-refilled)*spec.rate);refilled=t;
      if(tokens<1){if(req->app>=0)request_done(*req,429,"rateLimited");req->response->writeStatus("429 Too Many Requests")->writeHeader("Retry-After",std::to_string((long)std::ceil((1-tokens)/spec.rate)))->end("rate limited");return;}
      tokens-=1;
    }
    if(dead){answer(req,"503 Service Unavailable","app unavailable");return;}
    if(storage_refuses(store_shards,gate_on(),store_blocked())){
      // S11: an internal request (a cron, alarm or queue delivery) is refused like a client's: its run would write storage with no lease
      if(req->internal){answer(req,"503 Service Unavailable","storage not served");return;}
      if(req->app>=0)request_done(*req,503,"storageNotServed");
      req->response->writeStatus("503 Service Unavailable")->writeHeader("Retry-After","1")->end("storage is not served by this host right now; retry");
      return;
    }
    // (Copies running beside a primary that restarts take the request.)
    if(restarting() && (req->internal || !others_take_work() || !copy_ok(*req))){
      if(req->internal){answer(req,"503 Service Unavailable","app restarting");return;}
      watch_unit(true);
      if(req->app>=0)request_done(*req,503,"unavailable");
      req->response->writeStatus("503 Service Unavailable")->writeHeader("Retry-After",std::to_string((long)std::ceil(retry_at-now(CLOCK_MONOTONIC))))->end("app restarting");
      return;
    }
    size_t held=queue.size()+inflight.size();for(auto& c:copies)held+=c->inflight.size();  // (the app's requests: those in flight on its copies count too)
    if(held>=MAX_QUEUED || bytes+req->packet.size()>MAX_QUEUE){answer(req,"503 Service Unavailable","app queue full");return;}
    bytes+=req->packet.size();queue.push_back(req);req->queued=true;req->queued_at=now(CLOCK_MONOTONIC);
    if(asleep){if(!restarting())wake();if(copies.empty())return;}
    pump();
  }
};
// Design 048, memory pressure: above the shed mark ONE extra copy of the whole host is marked `retiring` per memory reading (every 250 ms): one with nothing in
// flight before one with work, and the oldest first, so a short spike takes back a copy or two and not every copy of every app. A marked copy takes no new request
// and goes once it is idle; the mark is on that copy only, so nothing is held against the next reading (the host's own spawn mark, 85 %, keeps new copies away
// meanwhile).
static void shed_one_copy(std::vector<std::unique_ptr<App>>& list){
  App* best=nullptr;
  for(auto& app:list){
    if(app->removed || app->primary)continue;
    for(auto& c:app->copies){
      if(!c->copy_running() || c->retiring)continue;
      const bool idle=c->inflight.empty() && c->streams.empty();
      if(!best){best=c.get();continue;}
      const bool best_idle=best->inflight.empty() && best->streams.empty();
      if(idle!=best_idle){if(idle)best=c.get();continue;}
      if(c->born<best->born)best=c.get();
    }
  }
  if(best)best->retiring=true;
}
// ---- Storage S3: the gate's methods and the connection to the store --------------------------------------------------------------
// One unix-socket connection to the store process (config `store-gate`), lines both ways: `B app position` asks, the store answers
// `D app position` (everything the worker committed up to it is durable) or `F app position why` (timeout, deposed, busy,
// unavailable). Its first line is `H 1`; the host answers `V 2` (gate protocol 2: the store then says `S shard 1 deadline_ms`, gate-client.h). The host reconnects every half second; frames wait meanwhile (and fail after
// store_gate_fail seconds): a gate that cannot be asked fails closed.
struct StoreGate:Peer {
  bool up=false;double next_try=0;
  // the read lease per shard: 1 served here, 0 not; -1 not told yet (blocked while the store is away or silent: fail closed)
  // M3: an S 1 is good for LeaseBoard::stale seconds after it was heard (the store says it every second), so a store that stops talking while its
  // socket stays open does not leave this host serving on a lease that ran out.
  LeaseBoard lease;
  bool blocked(const std::string& app){
    if(store_shards<=0)return false;
    return !up || !lease.served(store_shard_of(app),now(CLOCK_MONOTONIC));
  }
  // connected, and the lease is known to be gone (told so, or aged out): not the same as "the store is away", where frames wait for the reconnect
  bool lapsed(const std::string& app){
    if(store_shards<=0 || !up)return false;
    return lease.state(store_shard_of(app),now(CLOCK_MONOTONIC))==0;
  }
  static StoreGate& get(){static StoreGate g;return g;}
  // S2: while the store has not taken what was written to it (its socket is full), a new position of an app does not queue another line: one pending position
  // per app, the highest, is written when the socket drains (drained()). A gated worker that stamps rising positions cannot grow `output` without bound.
  std::map<std::string,uint64_t> pending;
  void ask(const std::string& app,uint64_t pos){
    if(!up)return;  // asked again when the store is back (see line_in "H")
    if(written<output.size()){auto& p=pending[app];p=std::max(p,pos);return;}
    output+="B "+app+" "+std::to_string(pos)+"\n";
    try{flush();}catch(const std::exception&){down();}
  }
  void drained()override{
    if(pending.empty() || written<output.size())return;
    auto lines=std::move(pending);pending.clear();
    for(auto& [app,pos]:lines)output+="B "+app+" "+std::to_string(pos)+"\n";
    try{flush();}catch(const std::exception&){down();}
  }
  void failure(const char*)override{down();}
  void down(){if(fd>=0)detach();up=false;lease.clear();input.clear();output.clear();pending.clear();written=0;next_try=now(CLOCK_MONOTONIC)+0.5;}
  void receive(std::string_view)override{}
  void tick(){
    if(fd>=0 || store_gate_path.empty())return;
    const double t=now(CLOCK_MONOTONIC);if(t<next_try)return;next_try=t+0.5;
    int sock=socket(AF_UNIX,SOCK_STREAM|SOCK_CLOEXEC,0);if(sock<0)return;
    sockaddr_un a{};a.sun_family=AF_UNIX;
    if(store_gate_path.size()>=sizeof(a.sun_path)){close(sock);return;}
    memcpy(a.sun_path,store_gate_path.c_str(),store_gate_path.size());
    if(connect(sock,(sockaddr*)&a,sizeof(a))){close(sock);return;}
    try{attach(sock);}catch(const std::exception&){close(sock);}
  }
  void ready()override{
    if(written<output.size()){try{flush();}catch(const std::exception&){down();return;}}
    char buffer[4096];
    for(;;){
      ssize_t n=recv(fd,buffer,sizeof(buffer),0);
      if(n<0 && errno==EINTR)continue;
      if(n<0 && (errno==EAGAIN || errno==EWOULDBLOCK))break;
      if(n<=0){down();return;}
      input.append(buffer,(size_t)n);if(input.size()>65536){down();return;}
    }
    size_t end;
    while(fd>=0 && (end=input.find('\n'))!=std::string::npos){std::string line=input.substr(0,end);input.erase(0,end+1);line_in(line);}
  }
  void line_in(const std::string& line);
};
void App::gate_ask(uint64_t pos){
  gc.observe(pos);
  if(!gc.may_ask(now(CLOCK_MONOTONIC)))return;  // after an F: the retry in gate_sweep asks, backed off
  if(!gc.ask(pos))return;
  StoreGate::get().ask(spec.id,pos);
}
bool App::store_blocked(){return StoreGate::get().blocked(spec.id);}
void App::gate_retry(double t){
  uint64_t g=0;if(!gated.empty() && gc.reask_due(t,gated_top,g) && gc.ask(g))StoreGate::get().ask(spec.id,g);
}
bool App::store_lapsed(){return StoreGate::get().lapsed(spec.id);}
void App::gate_confirm(uint64_t pos){
  // an answer for a worker that is gone (B2) is below the base and moves nothing
  if(!gc.confirm(pos))return;
  // receive_frame may fail the worker and with it clear the queue; the loop looks again each time.
  gate_release();  // S11 N1: the same rule as a frame arriving: only on a served lease
  gate_tell_worker();
}
// The store could not confirm up to `pos` (it said so, or the wait ran out): what was held for it is not sent. A reply becomes a 503
// the client may retry (its write may or may not have happened: the store never confirmed it), a WebSocket is closed with 1011, a
// stream chunk is dropped with its stream. The worker's confirmed position does NOT move: nothing built on those commits is released.
void App::gate_fail(uint64_t pos,const char* why){
  // B2: an answer for a worker that is gone is ignored. But a frame of THIS worker that is held at or below POS is failed whatever its position: a reply of a request that wrote
  // nothing carries worker position 0, which the host numbers as gc.base itself, and the old test (pos<=base) took it for an answer of a gone worker. Held there for want of a
  // served lease, with the lease told gone, it was neither released nor failed: the worker stayed busy, the host role waited for it (worker_wait) and then refused to reseed,
  // so a promotion after a demotion with a request in flight never completed (storage-s6-smoke, section 6). Held frames belong to the current worker (gate_clear drops them).
  const GateFailPlan plan=gate_fail_plan(!gated.empty() && gated.front().pos<=pos,pos,gc.base);
  if(plan.ignore)return;
  if(plan.count_failure)gc.failed(pos,now(CLOCK_MONOTONIC));
  std::vector<Gated> failed;
  while(!gated.empty() && gated.front().pos<=pos){gated_bytes-=std::min(gated_bytes,gated_cost(gated.front().packet.size()));failed.push_back(std::move(gated.front()));gated.pop_front();}
  const std::string text=std::string("write not confirmed (")+why+"); retry";
  try{
  for(auto& g:failed){
    Reader r{g.packet};uint32_t id=r.number();
    if(id==STREAM_FRAME){
      uint32_t stream=r.number();
      auto it=streams.find(stream);
      if(it!=streams.end()){
        auto pending=it->second;
        fail_body(pending);
        pending->aborted=true;
        release_body(*pending);
        abort_stream(stream);
        pending->response->close();
      }
      continue;
    }
    if(id==WS_FRAME){uint32_t socket=r.number();auto it=sockets.find(socket);if(it!=sockets.end())it->second->end(1011,"write not confirmed");continue;}
    auto it=inflight.find(id);if(it==inflight.end())continue;
    r.number();const uint32_t count=r.number();
    for(uint32_t i=0;i<count;i++){r.field();r.field();}
    r.field();const uint32_t stream=r.number(),socket=r.number();
    auto pending=it->second.request;inflight.erase(it);bytes-=std::min(bytes,pending->packet.size());
    if(!pending->aborted)answer(pending,"503 Service Unavailable",text.c_str());
    if(stream){streams.emplace(stream,pending);abort_stream(stream);}
    if(socket){try{ws_frame(socket,3,1006,{});}catch(const std::exception& e){failure(e.what());return;}}
  }
  }catch(const std::exception& e){failure(e.what());return;}  // S2: gate_fail runs from the timer and from the store's lines; a frame that does not parse fails its own worker
  if(next.pid>0 && inflight.empty() && streams.empty()){swap_to_next();pump();}
  else pump();
}
void StoreGate::line_in(const std::string& line){
  if(line=="H 1"){
    up=true;
    output+="V 2\n";  // S5: gate protocol 2, `S shard 1 deadline_ms` (CLOCK_MONOTONIC); an older store ignores the line and keeps saying `S shard 1`
    for(auto& a:apps)if(a->gate_on() && a->gc.asked>a->gc.confirmed){output+="B "+a->spec.id+" "+std::to_string(a->gc.asked)+"\n";}
    try{flush();}catch(const std::exception&){down();}
    return;
  }
  std::vector<std::string> w=split_on(line," ");
  if(!w.empty() && w[0]=="S"){
    size_t sh=0;bool served=false;double deadline=-1;
    if(parse_lease_line(w,sh,served,deadline)){
      lease.set(sh,served,now(CLOCK_MONOTONIC),deadline);
      if(served)for(auto& a:apps)if(a->gate_on() && !a->gated.empty() && store_shard_of(a->spec.id)==sh)a->gate_release();
    }
    return;
  }
  if(w.size()>=3 && (w[0]=="D" || w[0]=="F")){
    App* app=find_app(w[1]);if(!app || !app->gate_on())return;
    char* e=nullptr;const uint64_t pos=strtoull(w[2].c_str(),&e,10);if(!e || *e)return;
    if(w[0]=="D")app->gate_confirm(pos);else app->gate_fail(pos,w.size()>3?w[3].c_str():"failed");
  }
}
static void forward_note(App* app,const std::string& text){app->note(text);}
// The version a rollback goes to: the newest one stored before the active version that this daemon can load and that was not itself
// rolled back. nullptr when there is none.
static const Version* rollback_target(const App* app,const std::vector<Version>& list){
  size_t active=list.size();for(size_t i=0;i<list.size();i++)if(list[i].id==app->spec.version && list[i].secrets==app->spec.secrets)active=i;
  if(active==list.size())return nullptr;
  for(size_t i=active;i-->0;)if(!list[i].bad && (daemon_abi.empty() || list[i].abi.empty() || list[i].abi==daemon_abi))return &list[i];
  return nullptr;
}
// A deploy just swapped in: the new version is on probation if there is an earlier one to go back to.
// `before`: the spec that served until this deploy. A deploy of the SAME module with other secrets (a secret set, rotated or deleted) is not put on probation: its only
// rollback target would be the same code with the old secrets, so a failure would bring a deleted or rotated-out secret back and mark the new secrets bad for good
// (the Cloud's secret delete used to end so whenever the app read the secret). A failing secrets-only deploy stays up; fixing it is a deploy of the right secrets.
// The reset on the first line also ends a probation that is still running: a secrets-only deploy arriving inside the window of an earlier code deploy stops its
// watch, and the app then has no automatic rollback until the next code deploy. That is intended. The window of the earlier deploy has been judged by traffic that
// ran with the old secrets, and counting the new secrets' first requests against the code (or rolling the code back for a secret set wrong) would blame the wrong
// change; the one who changed the secrets has the right-secrets deploy as the fix, and a failing secrets-only version stays up (see above).
void App::watch_begin(const AppSpec& before){
  watch=Watch{};rolled=Rolled{};rollback_due=false;rollback_tries=0;
  if(spec.version.empty())return;
  if(!before.version.empty() && before.version==spec.version && before.secrets!=spec.secrets)return;
  const auto list=read_versions(spec.id);
  if(!rollback_target(this,list))return;
  watch.on=true;watch.began=now(CLOCK_MONOTONIC);
}
void App::auto_rollback(){
  if(deploying.count(spec.id))return;  // a deploy is loading; try again on the next tick
  rollback_due=false;
  const std::string why=rollback_why;
  auto list=read_versions(spec.id);const Version* target=rollback_target(this,list);
  if(!target || access(version_module(spec.id,target->id).c_str(),R_OK)){
    app_log(spec.state,"deploy: version "+spec.version+" failed its probation ("+why+") and there is no earlier version to go back to");return;
  }
  if(secrets_gone(*target)){
    app_log(spec.state,"deploy: version "+spec.version+" failed its probation ("+why+") and the earlier version "+target->id+" ran with secrets that are gone: it stays");return;
  }
  const std::string bad=spec.version,id=spec.id;
  for(auto& v:list)if(v.id==bad && v.secrets==spec.secrets)v.bad=(long long)epoch_ms();
  write_versions(id,list);
  rolled=Rolled{bad,why,(long long)epoch_ms()};
  AppSpec back=spec;back.module=version_module(id,target->id);back.source=back.module;back.version=target->id;back.secrets=target->secrets;back.copies=0;  // design 048
  app_log(spec.state,"deploy: version "+bad+" failed its probation ("+why+"); rolling back to version "+target->id+". It is marked rolled back and is not applied again");
  fprintf(stderr,"auto-rollback: %s: version %s -> %s (%s)\n",id.c_str(),bad.c_str(),target->id.c_str(),why.c_str());
  end_split(this);
  const std::string refused=deploy_app(back,[id,bad](const std::string& line){
    App* a=find_app(id);if(!a)return;
    app_log(a->spec.state,"deploy: rollback of version "+bad+": "+line);
    // The worker was waking when the rollback's worker loaded: ask again (a few times; a version that cannot load is not retried).
    if(line=="error busy" && a->rollback_tries++<20)a->rollback_due=true;
  },DEPLOY_ROLLBACK);
  if(!refused.empty())app_log(spec.state,"deploy: rollback of version "+bad+": "+refused);
}
static void adopt_app(App* app,pid_t pid,int socket,const AppSpec& spec,DeployKind kind){app->adopt(pid,socket);const AppSpec before=app->spec;app->spec=spec;state_dirty=true;if(kind==DEPLOY_WATCHED)app->watch_begin(before);else{app->watch=App::Watch{};app->rollback_due=false;app->rollback_tries=0;if(kind!=DEPLOY_ROLLBACK)app->rolled=App::Rolled{};}app->pump();}
// A new app's slot is reserved when its deploy starts, so its index (cgroup name, uid)
// is fixed before its first worker exists; a failed deploy leaves the slot unused.
static long reserve_app(){auto app=std::make_unique<App>();app->index=(long)apps.size();app->dead=app->removed=true;apps.push_back(std::move(app));return apps.back()->index;}
static App* add_app(long index,const AppSpec& spec,pid_t pid,int socket){
  App* app=apps[(size_t)index].get();app->dead=app->removed=false;app->spec=spec;app->forget_triggers();app->use(pid,socket);
  app_ids[spec.id]=index;state_dirty=true;return app;
}
// Study 113 (wake tail): the reaps one 100 ms tick finds are queued, and a 10 ms timer does ceil(queue/10) of them per run, so a tick's worth
// of worker exits is spread over the tick instead of landing at once (on one CPU a wake that arrived just after a tick waited behind 40 exits
// and the fork server's bookkeeping for them). Reaping keeps its speed: a tenth of the queue per 10 ms drains any burst. The timer is armed
// only while the queue is not empty, so an idle host pays nothing for it.
static std::deque<App*> reap_queue;static us_timer_t* reap_timer=nullptr;static bool reap_armed=false;
static void reap_run(us_timer_t* timer){
  for(size_t k=(reap_queue.size()+9)/10;k && !reap_queue.empty();k--){App* app=reap_queue.front();reap_queue.pop_front();app->reap_queued_turn();}
  if(reap_queue.empty()){reap_armed=false;us_timer_set(timer,reap_run,0,0);}
}
static void reap_enqueue(App* app){
  reap_queue.push_back(app);
  if(!reap_timer && !(reap_timer=us_create_timer((us_loop_t*)uWS::Loop::get(),0,0)))abort();
  if(!reap_armed){reap_armed=true;us_timer_set(reap_timer,reap_run,10,10);}
}
static App* find_app(const std::string& id);
// The version a deploy replaces keeps its worker for the drain (drain-ms, 30 s by default), and a page a worker maps is not dropped. So once the drain is over (two seconds
// after it) the app's stored modules are dropped again, but for the active version and a split's: those run, or wake from the cache. At most 20 apps per 50 ms so that a
// rollout of every app does not stall the loop. A deploy while one is queued moves the app's time to its own (the older entry is skipped when its turn comes).
static std::deque<std::pair<double,std::string>> cache_due;static std::unordered_map<std::string,double> cache_latest;static us_timer_t* cache_timer=nullptr;static bool cache_armed=false;
static void cache_drop_run(us_timer_t* timer){
  const double t=now(CLOCK_MONOTONIC);
  for(int k=0;k<20 && !cache_due.empty() && cache_due.front().first<=t;k++){
    const double at=cache_due.front().first;const std::string id=std::move(cache_due.front().second);cache_due.pop_front();
    auto it=cache_latest.find(id);if(it==cache_latest.end() || it->second!=at)continue;  // a later deploy of this app has its own entry
    cache_latest.erase(it);
    std::vector<std::string> keep;
    if(App* app=find_app(id)){if(!app->spec.version.empty())keep.push_back(app->spec.version);if(app->canary && !app->canary->spec.version.empty())keep.push_back(app->canary->spec.version);}
    drop_version_caches(id,keep);
  }
  if(cache_due.empty()){cache_armed=false;us_timer_set(timer,cache_drop_run,0,0);return;}
  const int wait=cache_due.front().first<=t?50:1000;us_timer_set(timer,cache_drop_run,wait,wait);  // 50 ms while some are due, else once a second
}
static void drop_version_caches_later(const std::string& id){
  const double at=now(CLOCK_MONOTONIC)+drain_after+2;cache_latest[id]=at;cache_due.emplace_back(at,id);
  if(!cache_timer && !(cache_timer=us_create_timer((us_loop_t*)uWS::Loop::get(),0,0)))return;
  if(!cache_armed){cache_armed=true;us_timer_set(cache_timer,cache_drop_run,1000,1000);}
}
// ---- an app's own listen port (src/app-ports.h; `dev.port` in a wrangler file, config line `app-port ID PORT`, admin verb `app-port ID PORT|-`) ----
// The frontend's one HTTP handler serves every listener, so an app's port is one more listen socket per address on the same uWS app; `http` reads the connection's
// local port and a port that is an app's goes to that app before any hostname is looked at. These sockets are kept apart from `listeners`: the restart handover
// passes those (one port, at most four sockets) and an app's port is not part of it. A bind never reports a clash (uSockets binds with SO_REUSEPORT), so every
// refusal is made before it: appports::refusal, the table below, and listenprobe for a port another program holds.
static uWS::App* frontend_app=nullptr;                                      // the frontend's uWS app, which every listener serves
static long main_listen_port=0;                                             // the main listener's port, once it is bound
static bool app_ports_seen=false;                                           // an app port has been open since this daemon started: only then does a request's local port get read
static bool took_listeners=false;                                           // this daemon started by taking a running daemon's sockets (that one still holds the app ports until it drains)
static std::map<long,std::vector<us_listen_socket_t*>> app_listeners;       // port -> its listen sockets, one per address
static std::unordered_map<long,long> port_routes;                           // port -> app index
static std::map<std::string,long> app_port_of;                              // app id -> the port it has open
static std::map<std::string,std::pair<long,std::string>> app_port_refused;  // app id -> (the port it asked for, why not): the app is served by hostname without it
// The addresses the main listener is bound to, which an app's port takes too. PROBE: the ones to check for a port another program holds (a dual-stack `::` covers 127.0.0.1).
static std::vector<std::string> listen_addresses(bool probe){
  const std::string first=listen_address.empty()?"127.0.0.1":listen_address;
  std::vector<std::string> v{first};
  if(listen_address.empty())v.push_back("::1");
  else if(first!="127.0.0.1" && first!="0.0.0.0" && (probe?first!="::":true))v.push_back("127.0.0.1");
  return v;
}
// Close what an app has open (other apps' ports, the main listener and every accepted connection stay: closing a listen socket does not close them).
static void close_app_port(const std::string& id){
  auto it=app_port_of.find(id);if(it==app_port_of.end())return;
  const long port=it->second;
  auto l=app_listeners.find(port);
  if(l!=app_listeners.end()){for(auto* s:l->second)us_listen_socket_close(0,s);app_listeners.erase(l);}
  port_routes.erase(port);app_port_of.erase(it);state_dirty=true;
}
// An app's port becomes PORT (0: none). "" when it is done, else why the port was refused: the app keeps what it had on a refusal, and is served by hostname either way.
// The new sockets are opened before the old are closed.
static std::string set_app_port(App* app,long port){
  const std::string id=app->spec.id;
  if(port<=0){close_app_port(id);app_port_refused.erase(id);return "";}
  // The daemon's own port: no refusal (wrangler writes 8787, the `sproutd serve` default). The app is reached on the main listener by hostname already, so it gets no listener of its own.
  if(appports::is_main(port,main_listen_port)){close_app_port(id);app_port_refused.erase(id);return "";}
  auto have=app_port_of.find(id);
  if(have!=app_port_of.end() && have->second==port){app_port_refused.erase(id);return "";}
  auto refuse=[&](const std::string& why){app_port_refused[id]={port,why};return why;};
  if(draining)return refuse("port "+std::to_string(port)+": the daemon is draining");
  std::string why=appports::refusal(port);
  if(why.empty())for(auto& [other,p]:app_port_of)if(p==port && other!=id){why=appports::taken(port,other,id);break;}
  if(!why.empty())return refuse(why);
  if(!frontend_app)return refuse("port "+std::to_string(port)+": the daemon is not listening yet");
  // After a handover the daemon that passed its sockets still holds the app ports until it has drained: bind beside it, as the main listener does.
  if(!took_listeners)for(const std::string& a:listen_addresses(true))if(listenprobe::probe(a,port)==listenprobe::PortState::Taken)return refuse("port "+std::to_string(port)+" is already in use by another program on "+a);
  const std::vector<std::string> addresses=listen_addresses(false);
  std::vector<us_listen_socket_t*> opened;bool first_ok=false;
  for(size_t i=0;i<addresses.size();i++)frontend_app->listen(addresses[i],(int)port,[&](auto* s){if(s)opened.push_back((us_listen_socket_t*)s);if(i==0)first_ok=s!=nullptr;});
  // The first address is the one that matters; a second (::1 with IPv6 off, 127.0.0.1 beside a dual-stack wildcard) may fail.
  if(!first_ok){for(auto* s:opened)us_listen_socket_close(0,s);return refuse("port "+std::to_string(port)+": cannot bind "+addresses[0]);}
  close_app_port(id);
  app_listeners[port]=std::move(opened);port_routes[port]=app->index;app_port_of[id]=port;app_port_refused.erase(id);app_ports_seen=true;state_dirty=true;
  return "";
}
// The same, for a caller with no one to answer to (boot, reload): a refusal is said on stderr and the app is served by hostname without its port.
static void apply_app_port(const std::string& id,long port){
  App* app=find_app(id);if(!app || app->removed)return;
  const std::string why=set_app_port(app,port);
  if(!why.empty())fprintf(stderr,"app %s: %s; the app is served by hostname without its port\n",id.c_str(),why.c_str());
  else if(appports::is_main(port,main_listen_port)){if(!startup_quiet)fprintf(stderr,"app %s: port %ld is this daemon's own listener: no port of its own is opened, the app is reached on it by hostname\n",id.c_str(),port);}
  else if(port>0 && !startup_quiet)fprintf(stderr,"app %s: listening on port %ld\n",id.c_str(),port);
}
// `ports`: `port ID PORT open` or `port ID PORT refused WHY` for each app that has or asked for a port, then `ok N`.
static std::string describe_ports(){
  std::string out;long n=0;
  for(auto& app:apps){
    if(app->removed || app->primary)continue;
    const std::string& id=app->spec.id;auto open=app_port_of.find(id);auto no=app_port_refused.find(id);
    if(open!=app_port_of.end()){out+="port "+id+" "+std::to_string(open->second)+" open\n";n++;}
    else if(no!=app_port_refused.end()){out+="port "+id+" "+std::to_string(no->second.first)+" refused "+no->second.second+"\n";n++;}
  }
  return out+"ok "+std::to_string(n);
}
static void remove_app(App* app){
  close_app_port(app->spec.id);app_port_refused.erase(app->spec.id);
  if(app->canary){app->canary->retired=true;app->canary=nullptr;app->split_percent=0;}  // P3: its split ends too
  app->drop_next("error removed");app->watch=App::Watch{};app->rollback_due=false;
  app->kill_copies("app removed");
  app->sleep();app->asleep=false;app->dead=app->removed=true;app->reject("app removed");
  app_ids.erase(app->spec.id);state_dirty=true;
  egress_meters.erase(app->spec.id);  // a redeployed id starts with an empty bucket and no counts; connect threads still hold their copy
  for(auto it=host_routes.begin();it!=host_routes.end();)if(it->second==app->index)it=host_routes.erase(it);else ++it;
}
static App* find_app(const std::string& id){auto it=app_ids.find(id);return it==app_ids.end()?nullptr:apps[(size_t)it->second].get();}
// The single seam of a service call: caller app and binding -> where the callee is. Today that is an
// app on this host; with apps on several hosts it is where a lookup of the callee's placement answers.
static std::string service_callee(const std::string& caller,const std::string& binding,std::string& callee){
  App* from=find_app(caller);
  if(!from)return "service call refused: the calling app is not deployed";
  auto it=from->spec.services.find(binding);
  if(it==from->spec.services.end())return "service binding "+binding+" is not bound to an app on this host (its callee has not been applied here)";
  App* to=find_app(it->second);
  if(!to || to->removed)return "service binding "+binding+": app "+it->second+" is not deployed on this host (calls between hosts are not supported)";
  if(to->suspended)return "service binding "+binding+": app "+it->second+" is not active";
  callee=it->second;return "";
}
static std::vector<std::string> in_use(App* app){std::vector<std::string> v;if(app && !app->spec.version.empty())v.push_back(app->spec.version);return v;}
// D-4: what sproutd serves now, for the next start (docs/operations.md).
static void save_state(){
  if(state_root.empty() || draining)return;
  std::string text="# sproutd's apps (admin changes included), rewritten as they change; read at start\n";
  for(auto& app:apps){
    if(app->removed || app->primary)continue;
    AppEntry a{app->spec,{},app->suspended,app->local,app->index,app->crons};
    if(app->canary){a.split=app->canary->spec.version;a.split_percent=app->split_percent;}
    for(auto& [host,index]:host_routes)if(index==app->index)a.hosts.push_back(host);
    std::sort(a.hosts.begin(),a.hosts.end());text+=entry_text(a,true);
  }
  if(!write_atomic(state_root+"/.sproutd/apps",text))fprintf(stderr,"state: cannot write %s/.sproutd/apps\n",state_root.c_str());
  // Design 048: the copies flag of each app's running version, in a file of its own (`ID VERSION 1` per line, only for versions whose deploy said yes). A generation
  // from before it refuses an unknown limits word in `apps` and would then drop every saved app; it never reads this file. No comment line: the reader is strict.
  std::string flags;
  for(auto& app:apps)if(!app->removed && !app->primary && app->spec.copies==1 && !app->spec.version.empty())flags+=app->spec.id+" "+app->spec.version+" 1\n";
  // The ports an app has open (the config alone decides for an app it names; this is for the others), in a file of its own for the same reason.
  std::string ports;
  for(auto& [id,port]:app_port_of)ports+=id+" "+std::to_string(port)+"\n";
  const std::string ports_file=state_root+"/.sproutd/ports";
  if(ports.empty())unlink(ports_file.c_str());
  else if(!write_atomic(ports_file,ports))fprintf(stderr,"state: cannot write %s\n",ports_file.c_str());
  const std::string flag_file=state_root+"/.sproutd/copies";
  if(flags.empty())unlink(flag_file.c_str());
  else if(!write_atomic(flag_file,flags))fprintf(stderr,"state: cannot write %s\n",flag_file.c_str());
}
static void save_applied_config(){
  std::string text="# the config sproutd last applied (at start or on SIGHUP)\n";
  for(auto& a:applied_config.apps)text+=entry_text(a,false);
  if(!write_atomic(state_root+"/.sproutd/config",text))fprintf(stderr,"state: cannot write %s/.sproutd/config\n",state_root.c_str());
}
// An app's hostnames become exactly `hosts`; one another app holds stays with it.
static void set_hosts(App* app,const std::vector<std::string>& hosts){
  for(auto it=host_routes.begin();it!=host_routes.end();)if(it->second==app->index)it=host_routes.erase(it);else ++it;
  for(auto& h:hosts)if(!host_routes.emplace(h,app->index).second)fprintf(stderr,"reload: host %s is taken; not routed to %s\n",h.c_str(),app->spec.id.c_str());
  state_dirty=true;
}
// B2 deploy, from the admin socket or a reload: a new worker for SPEC; `done` gets the reply
// line later; a refusal is returned at once instead. The old worker stays if the new one fails
// to load; a busy app swaps between requests.
static std::string deploy_app(const AppSpec& spec,std::function<void(const std::string&)> done,DeployKind kind){
  const std::string id=spec.id;
  if(deploying.count(id))return "error deploy in progress";
  App* app=find_app(id);
  if(!app && apps.size()>=(size_t)MAX_APPS)return "error app limit";
  int pair[2];if(socketpair(AF_UNIX,SOCK_STREAM|SOCK_CLOEXEC,0,pair))return "error socketpair";
  int log=-1,egress=open_egress(id,&log);if(egress<0){close(pair[0]);close(pair[1]);return "error socketpair";}
  long index=app?app->index:reserve_app();int mine=pair[0];
  deploying[id]++;
  control_channel.push({index,pair[1],{egress,log},encode(spec,index),[id,spec,mine,index,done,kind](pid_t pid){
    if(!--deploying[id])deploying.erase(id);
    App* app=find_app(id);
    if(pid>=0 && app)app->retire_copies();  // design 048: the copies are the old version's; they finish what they have and go
    if(pid<0){close(mine);done("error rejected; "+std::string(app?"previous worker retained":"app not added"));}
    else if(app && app->waking){close(mine);retire_async(pid);done("error busy");}
    else if(app && (!app->inflight.empty() || !app->streams.empty())){
      // Blue/green: swap once the old worker answers its in-flight request (at most DEPLOY_DRAIN seconds; App::check).
      app->drop_next("error superseded");
      app->next={pid,mine,spec,done};app->next.kind=kind;
      // A rollback does not wait: the version it replaces is failing.
      if(kind==DEPLOY_ROLLBACK){app->cut_for_swap("rolling back a version that failed");app->swap_to_next();app->pump();}
    }
    else if(app){adopt_app(app,pid,mine,spec,kind);done("ok replaced "+id);}
    else{add_app(index,spec,pid,mine);done("ok deployed "+id);}
  }});
  return "";
}
// P3 split (gradual deploy).
static uint64_t split_random(){
  static uint64_t x=0;if(!x && getrandom(&x,sizeof(x),0)!=(ssize_t)sizeof(x))x=(uint64_t)epoch_ms();
  x^=x<<13;x^=x>>7;x^=x<<17;return x;
}
// The app's canary leaves: no new requests go to it, and it stops after its last one.
static void end_split(App* app){
  if(!app->canary)return;
  app->canary->retired=true;app->canary=nullptr;app->split_percent=0;state_dirty=true;
}
// A canary for APP running stored version VID. `verify`: load it now and start the split only
// if it loads (then `done` gets the reply); otherwise it starts asleep (at boot).
static std::string start_canary(App* app,const std::string& vid,double percent,bool verify,std::function<void(const std::string&)> done){
  const std::string id=app->spec.id;
  const Version* v=nullptr;auto list=read_versions(id);for(auto& x:list)if(x.id==vid)v=&x;
  if(!v || access(version_module(id,vid).c_str(),R_OK))return "error unknown version "+vid;
  if(!daemon_abi.empty() && !v->abi.empty() && v->abi!=daemon_abi)return "error version "+vid+" is for abi "+v->abi+", this daemon runs "+daemon_abi;
  if(secrets_gone(*v))return "error version "+vid+" ran with secrets that are gone ("+v->secrets+"): deploy it again with the secrets it should have";
  if(apps.size()>=(size_t)MAX_APPS)return "error app limit";
  AppSpec spec=app->spec;spec.module=version_module(id,vid);spec.source=spec.module;spec.version=vid;spec.secrets=v->secrets;spec.tenant=app->index;spec.copies=0;  // design 048: a canary never has copies
  auto arm=[app,percent](App* c){end_split(app);app->retire_copies();c->primary=app;c->dead=c->removed=false;app->canary=c;app->split_percent=percent;state_dirty=true;};
  const long index=reserve_app();App* c=apps[(size_t)index].get();c->spec=spec;
  if(!verify){arm(c);c->asleep=true;return "";}
  int pair[2];if(socketpair(AF_UNIX,SOCK_STREAM|SOCK_CLOEXEC,0,pair))return "error socketpair";
  int log=-1,egress=open_egress(id,&log);if(egress<0){close(pair[0]);close(pair[1]);return "error socketpair";}
  const int mine=pair[0];deploying[id]++;
  control_channel.push({index,pair[1],{egress,log},encode(spec,index),[id,index,mine,arm,done,vid,percent](pid_t pid){
    if(!--deploying[id])deploying.erase(id);
    App* app=find_app(id);App* c=apps[(size_t)index].get();
    if(pid<0 || !app){close(mine);if(pid>=0)retire_async(pid);return done(pid<0?"error rejected; split not started":"error app removed");}
    arm(c);c->use(pid,mine);
    char p[32];snprintf(p,sizeof(p),"%g",percent);done("ok split "+id+" "+vid+" "+p);
  }});
  return "";
}
static std::string describe_apps(){
  std::string out;long n=0;
  for(auto& app:apps){
    if(app->removed || app->primary)continue;n++;
    out+="app "+app->spec.id+" "+(app->suspended?"suspended":app->dead?"dead":app->waking?"waking":app->restarting()?"restarting":app->asleep?"asleep":"pid:"+std::to_string(app->pid))+" "+app->spec.module;
    for(auto& [host,index]:host_routes)if(index==app->index)out+=" "+host;
    out+="\n";
  }
  return out+"ok "+std::to_string(n);
}
// B2 admin socket: one command per line, one reply line each ("ok ..." or "error ...").
//   list                         app ID STATE MODULE [HOST...] lines, then "ok N"
//   deploy ID MODULE [SECRETS] [abi=HEX]  add, or replace the module. The old worker stays if the
//                                new one fails to load; a busy app swaps between requests. `abi=` (8 to 64 hex) names the
//                                generation the module was built for: another one than this daemon's is only stored
//                                (`ok staged VID abi=X`), for the daemon that runs that ABI to activate at boot (plan 002)
//   abi                          `ok abi HEX8` or `ok abi unknown`: this daemon's generation
//   remove ID                    stop the worker, drop its hostnames; state is kept
//   purge ID                     delete a removed app's state directory and logs
//   data-exec ID DEADLINE-MS     start the host agent's data helper as the app's own uid (config `data-helper`),
//                                reply "ok data-exec" with one end of a socketpair attached (SCM_RIGHTS)
//   host ID HOSTNAME / unhost HOSTNAME
//   app-port ID PORT|-           the app's own listen port, beside its hostnames (a port from 1024 up that is not the main listener's, another app's or another
//                                program's; the same addresses as the main listener): `ok`, or `error WHY`. `-` closes it. Kept in STATE/.sproutd/ports
//   ports                        `port ID PORT open` / `port ID PORT refused WHY` per app that has or asked for one, then `ok N`
//   services ID [BINDING=APP,... | -]  the service bindings of ID (callee app ids on this host)
//   triggers ID                  {"crons":[...],"due":MS or null,"known":BOOL} (B22)
//   logs ID [LINES]              the log's last lines as a JSON array (B21)
//   deploy-status                [{"id","probation":BOOL,"rolledBackVersion","rolledBackAt":MS,"rolledBackReason"}] per app: the version on probation, and the
//                                daemon's last probation rollback (null fields when none; a deploy of another version clears it)
//   tail ID... | tail *          "ok tailing N", then JSON event lines until the client
//                                closes (keep the write side open): log, request, exception
// Paths must be absolute. Workers cannot reach this socket: seccomp denies AF_UNIX and
// Landlock denies the path. ponytail: no auth beyond file mode 0600 (same uid only).
static void adopt_app(App* app,pid_t pid,int socket,const AppSpec& spec,DeployKind kind);
static long reserve_app();
static App* add_app(long index,const AppSpec& spec,pid_t pid,int socket);
static void remove_app(App* app);
static std::string describe_apps();
struct App;
static std::string stats_json(const App& app);
static std::string stats_all(uint64_t since);
static std::vector<us_listen_socket_t*> listeners;
static std::vector<std::string> listener_hosts;  // host each listener was bound to, in step with `listeners`
static void start_drain();
// Restart without dropping a connection (docs/operations.md, 3): `handover [PORT]` passes the
// open listening sockets to the new daemon over this admin connection (SCM_RIGHTS), then drains.
static bool hand_over_listeners(int conn,long want_port);
struct AdminConn:Peer {
  bool closed=false,eof=false;int pending=0;
  static std::vector<std::unique_ptr<AdminConn>>& all(){static std::vector<std::unique_ptr<AdminConn>> v;return v;}
  void reply(const std::string& line){if(closed)return;output+=line+"\n";try{flush();}catch(const std::exception&){close_conn();}}
  // Never freed inside its own callback: collect() runs from the listener and from
  // fork-server replies, where no connection is on the stack.
  void close_conn(){if(!closed){closed=true;detach();}}
  static void collect(){auto& v=all();v.erase(std::remove_if(v.begin(),v.end(),[](auto& c){return c->closed && !c->pending;}),v.end());}
  void failure(const char*)override{close_conn();}
  void receive(std::string_view)override{}
  void ready()override{
    if(written<output.size()){try{flush();}catch(const std::exception&){close_conn();return;}}  // writable again
    char buffer[4096];
    for(;;){
      ssize_t n=recv(fd,buffer,sizeof(buffer),0);
      if(n<0 && errno==EINTR)continue;
      if(n<0 && (errno==EAGAIN || errno==EWOULDBLOCK))break;
      if(n<=0){eof=true;break;}
      input.append(buffer,(size_t)n);if(input.size()>65536){reply("error line too long");close_conn();return;}
    }
    run();
  }
  // One reply line with a file descriptor attached (SCM_RIGHTS), as handover does it. Anything unsent goes first.
  bool reply_with_fd(const std::string& line,int passed){
    if(closed)return false;
    if(written<output.size()){try{flush();}catch(const std::exception&){close_conn();return false;}if(written<output.size())return false;}
    alignas(struct cmsghdr) char control[CMSG_SPACE(sizeof(int))]{};
    iovec iov{(void*)line.data(),line.size()};msghdr message{};message.msg_iov=&iov;message.msg_iovlen=1;
    message.msg_control=control;message.msg_controllen=sizeof(control);
    cmsghdr* c=CMSG_FIRSTHDR(&message);c->cmsg_level=SOL_SOCKET;c->cmsg_type=SCM_RIGHTS;c->cmsg_len=CMSG_LEN(sizeof(int));memcpy(CMSG_DATA(c),&passed,sizeof(int));
    ssize_t sent;do sent=sendmsg(fd,&message,MSG_NOSIGNAL);while(sent<0 && errno==EINTR);
    return sent==(ssize_t)line.size();
  }
  // B21: `tail` turns the connection into an event stream. A slow reader loses events past
  // 1 MiB of backlog and is told how many with a "dropped" event.
  bool tailing=false,tail_all=false;std::vector<std::string> tail_ids;size_t dropped=0;
  bool watches(const std::string& id)const{return tailing && !closed && (tail_all || std::find(tail_ids.begin(),tail_ids.end(),id)!=tail_ids.end());}
  void event(const std::string& json){
    if(output.size()>(1u<<20)){dropped++;return;}
    if(dropped){std::string note="{\"type\":\"dropped\",\"count\":"+std::to_string(dropped)+"}";dropped=0;reply(note);}
    reply(json);
  }
  // Commands run in order: a deploy's reply comes before the next line is read, and a
  // client that half-closes still gets every reply.
  void run(){
    if(tailing){input.clear();if(eof)close_conn();return;}
    size_t end;
    while(!closed && !pending && !tailing && (end=input.find('\n'))!=std::string::npos){std::string line=input.substr(0,end);input.erase(0,end+1);command(line);}
    if(tailing){input.clear();if(eof)close_conn();return;}
    if(eof && !pending)close_conn();
  }
  void command(const std::string& line){
    std::vector<std::string> w;size_t at=0;
    while((at=line.find_first_not_of(" \t\r",at))!=std::string::npos){size_t e=line.find_first_of(" \t\r",at);w.push_back(line.substr(at,e-at));at=e;}
    if(w.empty())return;
    auto find=[](const std::string& id)->App*{auto it=app_ids.find(id);return it==app_ids.end()?nullptr:apps[(size_t)it->second].get();};
    if(w[0]=="rate" || w[0]=="suspend" || w[0]=="resume" || (w[0]=="limits" && w.size()>2) || (w[0]=="services" && w.size()>2) || (w[0]=="assets" && w.size()>2) || w[0]=="host" || w[0]=="unhost")state_dirty=true;  // D-4
    if(w[0]=="list" && w.size()==1){reply(describe_apps());return;}
    if(w[0]=="stats" && (w.size()==2 || w.size()==3)){
      if(w[1]=="*"){
        char* e=nullptr;unsigned long long since=w.size()==3?strtoull(w[2].c_str(),&e,10):0;
        if(w.size()==3 && (w[2].empty() || *e))return reply("error usage: stats ID | stats * [SINCE]");
        reply("ok "+stats_all(since));return;
      }
      if(w.size()!=2)return reply("error usage: stats ID | stats * [SINCE]");
      App* app=find(w[1]);if(!app)return reply("error unknown app");
      reply("ok {\"epoch\":\""+stats_epoch+"\",\"rev\":"+std::to_string(stats_rev)+",\"apps\":["+stats_json(*app)+"]}");return;
    }
    if(w[0]=="handover" && w.size()<=2){
      char* e=nullptr;long want=w.size()==2?strtol(w[1].c_str(),&e,10):0;
      if(w.size()==2 && (*e || want<0 || want>65535))return reply("error usage: handover [PORT]");
      if(draining || listeners.empty() || written<output.size())return reply("error not serving");
      if(hand_over_listeners(fd,want)){start_drain();return;}
      return reply("error port differs");
    }
    if(w[0]=="rate" && (w.size()==3 || w.size()==4)){
      App* app=find(w[1]);if(!app)return reply("error unknown app");
      if(!parse_rate(w,2,app->spec))return reply("error usage: rate ID N [BURST] (N 0 for no limit)");
      app->tokens=-1;reply("ok "+w[1]+" rate "+std::to_string((long)app->spec.rate)+" burst "+std::to_string((long)app->spec.burst));return;
    }
    if((w[0]=="suspend" || w[0]=="resume") && w.size()==2){
      App* app=find(w[1]);if(!app)return reply("error unknown app");
      app->suspended=w[0]=="suspend";
      // A suspended app's worker stops once its in-flight requests are answered.
      if(app->suspended && !app->busy() && !app->asleep)app->sleep();
      reply(std::string(app->suspended?"ok suspended ":"ok resumed ")+w[1]);return;
    }
    if(w[0]=="limits" && w.size()>=2){
      App* app=find(w[1]);if(!app)return reply("error unknown app");
      const bool limits_given=w.size()>2;
      if(w.size()>2 && !parse_limits(w,2,app->spec,true))return reply("error usage: limits ID [cpu-ms "+limit_range_text(LIMIT_CPU_MS)+"] [wall-ms "+limit_range_text(LIMIT_WALL_MS)+"] [memory-mb "+limit_range_text(LIMIT_MEMORY_MB)+"] [storage-mb 1-1048576] [do-idle-ms 0|100-600000] [objects 1-100000] [do-wait-ms 10-600000]");  // (the text a generation before copies printed; `copies 0` is the off switch, `copies 1` comes with a deploy: docs/operations.md, section 10)
      if(limits_given)app->sync_copy_limits();
      reply("ok "+w[1]+" "+describe_limits(app->spec));return;
    }
    // Design 048: `copies ID`: the app's copies as they are now, for tests and operators (pids of the extra copies, the host's budget and memory reading).
    if(w[0]=="copies" && w.size()==2){
      App* app=find(w[1]);if(!app)return reply("error unknown app");
      std::string pids;for(auto& c:app->copies)if(c->copy_running()){if(!pids.empty())pids+=",";pids+=std::to_string(c->pid);}
      char memory[32];snprintf(memory,sizeof(memory),"%.3f",copies_state->memory);
      char spawn_ms[96];snprintf(spawn_ms,sizeof(spawn_ms)," spawn-ms-last=%.1f spawn-ms-avg=%.1f spawn-ms-max=%.1f",app->cc.spawn_last*1e3,app->cc.spawned?app->cc.spawn_s*1e3/(double)app->cc.spawned:0.0,app->cc.spawn_max*1e3);
      reply("ok copies "+w[1]+" max="+std::to_string(copies_state->tune.app_max)+" host-max="+std::to_string(copies_state->tune.host_max)+" eligible="+(copies_eligible(app->spec)?"1":"0")+
        " running="+std::to_string(app->copies_running())+" starting="+std::to_string(app->copies_starting())+" host-live="+std::to_string(copies_state->host_live)+
        " peak="+std::to_string(app->cc.peak)+" spawned="+std::to_string(app->cc.spawned)+" retired="+std::to_string(app->cc.retired)+" crashed="+std::to_string(app->cc.crashed)+
        " refused-cap="+std::to_string(app->cc.refused_cap)+" refused-host="+std::to_string(app->cc.refused_host)+" refused-memory="+std::to_string(app->cc.refused_memory)+" refused-flat="+std::to_string(app->cc.refused_flat)+
        " memory="+memory+" thread-clock="+std::to_string(copies_state->clock_mode)+spawn_ms+" pids="+(pids.empty()?"-":pids));
      return;
    }
    // Plan 018: `objects ID` prints the Durable Object counters the app's worker last reported ("-" before the first report).
    if(w[0]=="objects" && w.size()==2){
      App* app=find(w[1]);if(!app)return reply("error unknown app");
      reply("ok "+w[1]+" "+(app->do_note.empty()?std::string("-"):app->do_note));return;
    }
    if(w[0]=="services" && (w.size()==2 || w.size()==3)){
      // Service bindings: services ID reports the app's map, services ID BINDING=APP[,...] replaces it
      // ("-" empties it). Callees are looked up when a call is made, so one need not exist yet.
      App* app=find(w[1]);if(!app)return reply("error unknown app");
      if(w.size()==3){
        std::map<std::string,std::string> map;
        if(!parse_services(w[2],map))return reply("error usage: services ID [BINDING=APP[,BINDING=APP...] | -] (at most "+std::to_string(MAX_SERVICES)+"; names of A-Za-z0-9_$, apps as ids)");
        if(map.count("") || std::any_of(map.begin(),map.end(),[&](auto& e){return e.second==w[1];}))return reply("error an app cannot bind to itself");
        app->spec.services=map;if(app->canary)app->canary->spec.services=map;
      }
      reply("ok "+w[1]+" services "+describe_services(app->spec.services));return;
    }
    if(w[0]=="assets" && (w.size()==2 || w.size()==3)){
      // assets ID reports the app's static assets, assets ID TOKEN (assetsrv::encode) sets them, assets ID - removes them. Open provider only.
      App* app=find(w[1]);if(!app)return reply("error unknown app");
      if(w.size()==3){
        if(!sandbox_open_selected)return reply("error assets need the open provider (sandbox open)");
        std::string text;
        if(w[2]!="-"){assetsrv::Conf parsed;std::string why;if(!assetsrv::decode(w[2],parsed,why))return reply("error usage: assets ID [dir=/abs,html=...,notfound=...,worker=0|1,first=... | -]: "+why);text=w[2];}
        app->spec.assets=text;if(app->canary)app->canary->spec.assets=text;
      }
      reply("ok "+w[1]+" assets "+(app->spec.assets.empty()?std::string("-"):app->spec.assets));return;
    }
    if(w[0]=="logs" && w.size()>=2 && w.size()<=9){
      App* app=find(w[1]);if(!app)return reply("error unknown app");
      // logs ID [N]: the last N lines (default 100) as a JSON array. logs ID [N] since MS [until MS] [skip K]: a time window of the stamped lines (logs step 2), N a page
      // (default and most 1000), an object with the cursor of the next older page when the window holds more.
      const char* usage="error usage: logs ID [1-1000] [since MS] [until MS] [skip K]";
      long n=-1;size_t at=2;
      if(w.size()>2 && w[2].find_first_not_of("0123456789")==std::string::npos){n=strtol(w[2].c_str(),nullptr,10);at=3;if(n<1 || n>1000)return reply(usage);}
      long long since=-2,until=LLONG_MAX;long long skip=0;
      for(;at<w.size();at+=2){
        if(at+1>=w.size() || w[at+1].empty() || w[at+1].size()>18 || w[at+1].find_first_not_of("0123456789")!=std::string::npos)return reply(usage);
        const long long v=strtoll(w[at+1].c_str(),nullptr,10);
        if(w[at]=="since")since=v;else if(w[at]=="until")until=v;else if(w[at]=="skip")skip=v;else return reply(usage);
      }
      if(since!=-2 || until!=LLONG_MAX || skip>0){reply(log_window_reply(app->spec.state,n<0?1000:(size_t)n,since==-2?-1:since,until,(size_t)skip));return;}
      if(n<0)n=100;
      std::string out="ok [";bool first=true;
      for(const auto& line:log_tail(app->spec.state,(size_t)n)){if(!first)out+=",";first=false;out+=json_string(line);}
      reply(out+"]");return;
    }
    if(w[0]=="tail" && w.size()>=2){
      // B21: tail ID... or tail *: log lines, request outcomes and worker exceptions as JSON
      // lines until the client closes (docs/operations.md).
      std::vector<std::string> ids;bool all_apps=false;
      for(size_t i=1;i<w.size();i++){if(w[i]=="*"){all_apps=true;continue;}if(!find(w[i]))return reply("error unknown app "+w[i]);ids.push_back(w[i]);}
      tailing=true;tail_all=all_apps;tail_ids=ids;
      size_t n=0;for(auto& app:apps)if(!app->removed && watches(app->spec.id)){app->tail_start();n++;}
      reply("ok tailing "+std::to_string(n));return;
    }
    if(w[0]=="triggers" && w.size()==2){
      // B22: the crons and the next due delivery sproutd knows for the app.
      App* app=find(w[1]);if(!app)return reply("error unknown app");
      std::string out="ok {\"crons\":[";bool first=true;
      for(const auto& c:app->crons){if(!first)out+=",";first=false;out+=json_string(c);}
      out+="],\"due\":"+(app->due_at<0?std::string("null"):std::to_string((long long)app->due_at))+",\"known\":"+(app->due_known?"true":"false")+"}";
      reply(out);return;
    }
    if(w[0]=="host" && w.size()==3){App* app=find(w[1]);if(!app)return reply("error unknown app");reply(host_routes.emplace(normalize_route_key(w[2]),app_ids[w[1]]).second?"ok":"error host taken");return;}
    if(w[0]=="app-port" && w.size()==3){
      // An app's own listen port: PORT to open it (the one it had is closed once the new one is open), - to close it. A refusal names why (and the other app, for a clash).
      App* app=find(w[1]);if(!app)return reply("error unknown app");
      char* e=nullptr;const long port=w[2]=="-"?0:strtol(w[2].c_str(),&e,10);
      if(w[2]!="-" && (w[2].empty() || *e || port<0))return reply("error usage: app-port ID PORT|-");
      const std::string why=set_app_port(app,port);reply(why.empty()?"ok":"error "+why);return;
    }
    if(w[0]=="ports" && w.size()==1){reply(describe_ports());return;}
    if(w[0]=="unhost" && w.size()==2){reply(host_routes.erase(normalize_route_key(w[1]))?"ok":"error unknown host");return;}
    if(w[0]=="purge" && w.size()==2){
      // Operator-only, like every admin command (the socket is 0600). Removed apps only: the
      // data of a deployed app stays put until it is removed.
      if(!valid_app_id(w[1]))return reply("error usage: purge ID");
      if(find(w[1]))return reply("error app deployed; remove it first");
      if(deploying.count(w[1]))return reply("error deploy in progress");
      if(state_root.empty())return reply("error no state directory");
      const std::string id=w[1];pending++;
      control_channel.push({PURGE_REQUEST,-1,-1,state_root+"/"+id,[this,id](pid_t result){
        pending--;reply(result==0?"ok purged "+id:"error purge failed for "+id);run();AdminConn::collect();
      }});
      return;
    }
    if(w[0]=="data-exec" && w.size()==3){
      // The host agent runs unprivileged and never opens a tenant's files. For one request it asks here for a short-lived
      // helper: the fork server forks it, switches it to the app's uid and gid, drops every capability, sets no_new_privs
      // and limits, and execs `data-helper`. The agent gets one end of the helper's socket with the reply.
      if(!valid_app_id(w[1]))return reply("error usage: data-exec ID DEADLINE-MS");
      char* e=nullptr;long deadline=strtol(w[2].c_str(),&e,10);
      if(*e || deadline<500 || deadline>30000)return reply("error usage: data-exec ID DEADLINE-MS (500-30000)");
      App* app=find(w[1]);if(!app)return reply("error unknown app");
      if(draining)return reply("error draining");
      if(data_helper.empty() || state_root.empty())return reply("error no data helper configured");
      int pair[2];if(socketpair(AF_UNIX,SOCK_STREAM|SOCK_CLOEXEC,0,pair))return reply("error data-exec failed");
      const long tenant=app->spec.tenant>=0?app->spec.tenant:app->index;
      std::string spec=data_helper;spec+='\0';spec+=state_root;spec+='\0';spec+=w[1];spec+='\0';spec+=std::to_string(tenant);spec+='\0';
      spec+=std::to_string(deadline);spec+='\0';spec+=app->spec.capture;spec+='\0';spec+=std::to_string(effective_storage(app->spec));spec+='\0';
      spec+=std::to_string(app->spec.memory);spec+='\0';spec+=std::to_string(app->index);spec+='\0';
      pending++;const int mine=pair[0];
      control_channel.push({DATA_REQUEST,pair[1],-1,spec,[this,mine](pid_t result){
        pending--;
        if(result==DATA_BUSY)reply("error busy");  // the fork server's cap of live helpers (8, 2 per app)
        else if(result<=0 || closed || !reply_with_fd("ok data-exec\n",mine))reply("error data-exec failed");
        close(mine);run();AdminConn::collect();
      }});
      return;
    }
    if(w[0]=="remove" && w.size()==2){App* app=find(w[1]);if(!app)return reply("error unknown app");if(deploying.count(w[1]))return reply("error deploy in progress");end_split(app);remove_app(app);reply("ok removed "+w[1]);return;}
    if(w[0]=="split" && (w.size()==3 || w.size()==4)){
      // P3 gradual deploy: split ID VID PERCENT (0-100; 100 makes VID the active version), split ID off.
      App* app=find(w[1]);if(!app)return reply("error unknown app");
      if(w.size()==3){if(w[2]!="off")return reply("error usage: split ID VID PERCENT | split ID off");end_split(app);return reply("ok split "+w[1]+" off");}
      char* e;const double percent=strtod(w[3].c_str(),&e);
      if(*e || !(percent>=0) || percent>100)return reply("error usage: split ID VID PERCENT (0-100)");
      if(deploying.count(w[1]))return reply("error deploy in progress");
      if(percent==0){end_split(app);return reply("ok split "+w[1]+" off");}
      if(percent==100)return command("rollback "+w[1]+" "+w[2]);
      if(app->split_refused())return reply("error app owns storage; split needs routing (storage stage 2)");
      if(w[2]==app->spec.version)return reply("error "+w[2]+" is the active version");
      if(app->canary && app->canary->spec.version==w[2]){app->split_percent=percent;state_dirty=true;return reply("ok split "+w[1]+" "+w[2]+" "+w[3]);}
      const std::string refused=start_canary(app,w[2],percent,true,[this](const std::string& line){pending--;reply(line);run();AdminConn::collect();});
      if(refused.empty())pending++;else reply(refused);
      return;
    }
    if(w[0]=="deploy-status" && w.size()==1){
      // sproutd serve: where each app stands after a deploy. `probation` is true while the daemon still judges the version that serves (its first requests); `rolledBack*` is the
      // last probation rollback (see App::Rolled), null when there is none or a deploy of another version has replaced it.
      std::string out="ok [";bool first=true;
      for(auto& app:apps){
        if(app->removed || app->primary)continue;
        if(!first)out+=",";first=false;
        out+="{\"id\":"+json_string(app->spec.id)+",\"probation\":"+(app->watch.on?"true":"false")+",\"rolledBackVersion\":"+(app->rolled.at?json_string(app->rolled.version):std::string("null"))+",\"rolledBackAt\":"+(app->rolled.at?std::to_string(app->rolled.at):std::string("null"))+",\"rolledBackReason\":"+(app->rolled.at?json_string(app->rolled.why):std::string("null"))+"}";
      }
      reply(out+"]");return;
    }
    if(w[0]=="versions" && w.size()==2){
      // P3: the stored versions, newest first.
      App* app=find(w[1]);if(!app)return reply("error unknown app");
      auto list=read_versions(w[1]);std::string out="ok [";bool first=true;
      for(auto it=list.rbegin();it!=list.rend();++it){
        if(!first)out+=",";first=false;
        const bool active=it->id==app->spec.version && it->secrets==app->spec.secrets;
        const bool canary=app->canary && it->id==app->canary->spec.version && it->secrets==app->canary->spec.secrets;
        char percent[32];snprintf(percent,sizeof(percent),"%g",active?100-app->split_percent:canary?app->split_percent:0.0);
        out+="{\"id\":\""+it->id+"\",\"uploadedAt\":"+std::to_string(it->uploaded)+",\"secrets\":"+(it->secrets.empty()?std::string("null"):json_string(it->secrets))+",\"abi\":"+(it->abi.empty()?std::string("null"):"\""+it->abi+"\"")+",\"active\":"+(active?"true":"false")+",\"percent\":"+percent+",\"rolledBackAt\":"+(it->bad?std::to_string(it->bad):std::string("null"))+"}";
      }
      reply(out+"]");return;
    }
    if(w[0]=="rollback" && (w.size()==2 || w.size()==3)){
      // P3: back to a stored version (default: the one uploaded before the active one) through
      // the blue/green deploy path, keeping the app's limits.
      App* app=find(w[1]);if(!app)return reply("error unknown app");
      if(deploying.count(w[1]))return reply("error deploy in progress");
      auto list=read_versions(w[1]);const Version* target=nullptr;
      // A version built for another ABI than this daemon's cannot load here (plan 002): never the default, refused when named.
      auto loads_here=[](const Version& v){return daemon_abi.empty() || v.abi.empty() || v.abi==daemon_abi;};
      if(w.size()==3){
        for(auto& v:list)if(v.id==w[2])target=&v;if(!target)return reply("error unknown version "+w[2]);
        if(!loads_here(*target))return reply("error version "+target->id+" is for abi "+target->abi+", this daemon runs "+daemon_abi);
      }
      else if(!(target=rollback_target(app,list)))return reply("error no earlier version");
      if(access(version_module(w[1],target->id).c_str(),R_OK))return reply("error version "+target->id+" is no longer stored");
      // A secrets file that is gone (the control adapter wipes the files of replaced versions, so a deleted secret is not kept on disk) is not "no secrets": the fork server
      // refuses a spawn whose secrets path is missing, so the app would be down. Refused up front, so a rollback never takes down a serving app.
      if(secrets_gone(*target))return reply("error version "+target->id+" ran with secrets that are gone ("+target->secrets+"): deploy it again with the secrets it should have");
      AppSpec spec=app->spec;spec.module=version_module(w[1],target->id);spec.source=spec.module;spec.version=target->id;spec.secrets=target->secrets;spec.copies=0;  // design 048: a rollback is a deploy that did not say yes
      const std::string id=w[1],vid=target->id;
      end_split(app);
      const std::string refused=deploy_app(spec,[this,id,vid](const std::string& line){pending--;reply(line.compare(0,3,"ok ")?line:"ok rolled back "+id+" to "+vid);run();AdminConn::collect();});
      if(refused.empty()){pending++;drop_version_caches_later(id);}else reply(refused);  // the version rolled away from leaves the cache after the drain
      return;
    }
    // Design 041: `ok isolation full`, or `ok isolation uids missing=cgroup,disk-quota`; `unknown` for a mode with no per-app workers. A daemon from before it answers an error.
    if(w[0]=="isolation" && w.size()==1){reply("ok isolation "+(isolation_report.empty()?std::string("unknown"):isolation_report));return;}
    if(w[0]=="abi" && w.size()==1){reply("ok abi "+(daemon_abi.empty()?std::string("unknown"):daemon_abi));return;}
    if(w[0]=="deploy" && w.size()>=3 && w.size()<=6){
      const std::string id=w[1];
      std::string secrets,abi;int copies=-1;bool usage=!valid_app_id(id) || w[2][0]!='/';
      for(size_t i=3;i<w.size() && !usage;i++){
        if(!w[i].compare(0,4,"abi=")){usage=!abi.empty() || (abi=abi_normalize(w[i].substr(4))).empty();}
        else if(!w[i].compare(0,7,"copies=")){usage=copies>=0 || (w[i]!="copies=0" && w[i]!="copies=1");if(!usage)copies=w[i]=="copies=1";}  // design 048: this version may have copies
        else if(w[i][0]=='/' && secrets.empty())secrets=w[i];
        else usage=true;
      }
      if(usage)return reply("error usage: deploy ID /MODULE [/SECRETS] [abi=HEX]");  // (the text a generation before copies printed: copies=0|1 is documented in docs/operations.md, section 10)
      App* app=find(id);
      if(!abi.empty() && !daemon_abi.empty() && abi!=daemon_abi){
        // Plan 002: a module for the next generation is stored next to the live one, no worker starts for it. The daemon that
        // runs that ABI activates it at boot (docs/operations.md, "Generation swap").
        if(!app)return reply("error unknown app "+id+": deploy it for this generation first");
        if(versions_keep<=0)return reply("error cannot stage: versions-keep is 0");
        if(deploying.count(id))return reply("error deploy in progress");
        std::string error;const std::string vid=store_version(id,w[2],secrets,abi,in_use(app),error);
        if(vid.empty())return reply("error "+error);
        return reply("ok staged "+vid+" abi="+abi);
      }
      AppSpec spec{id,w[2],state_root+"/"+id,secrets};
      spec.copies=copies==1?1:0;  // design 048: a deploy says yes or it is no; the flag of the version before is never inherited
      if(app){spec.cpu=app->spec.cpu;spec.wall=app->spec.wall;spec.memory=app->spec.memory;spec.rate=app->spec.rate;spec.burst=app->spec.burst;spec.storage=app->spec.storage;spec.do_idle=app->spec.do_idle;spec.do_max=app->spec.do_max;spec.do_wait=app->spec.do_wait;spec.capture=app->spec.capture;spec.services=app->spec.services;spec.assets=app->spec.assets;}  // a redeploy keeps the app's limits, capture, services and assets
      else if(auto c=configured_capture.find(id);c!=configured_capture.end())spec.capture=c->second;
      else if(!capture_default.empty())spec.capture="scope:"+capture_default;
      if(deploying.count(id))return reply("error deploy in progress");
      std::string error;if(!stage_version(spec,in_use(app),error,abi))return reply("error "+error);
      if(app)end_split(app);
      const std::string refused=deploy_app(spec,[this](const std::string& line){pending--;reply(line);run();AdminConn::collect();},DEPLOY_WATCHED);
      if(refused.empty())pending++;else reply(refused);
      return;
    }
    reply("error unknown command");
  }
};
static bool tail_watching(long index){
  auto& conns=AdminConn::all();if(conns.empty())return false;
  const std::string& id=apps[(size_t)index]->spec.id;
  for(auto& c:conns)if(c->watches(id))return true;
  return false;
}
static void tail_emit(long index,const std::string& json){
  const std::string& id=apps[(size_t)index]->spec.id;
  for(auto& c:AdminConn::all())if(c->watches(id))c->event(json);
}
// Counts the request (always), then reports it to whoever tails the app or to the request log (only for a request that was traced when it arrived).
static void request_done(Request& req,int status,const char* outcome){
  const long index=req.app;req.app=-1;
  if(index<0 || (size_t)index>=apps.size())return;
  App* app=apps[(size_t)index].get();
  const double elapsed=now(CLOCK_MONOTONIC)-req.started;
  // `x-sb-cpu-ms` is only trusted where the runtime stamps it; a reply that skips the runtime's stamp (a Set-Cookie reply, a body that is not a string, an old compat date)
  // carries the app's own header through. Whatever arrived is held to what one request can have used: no more than its wall time, and under an absolute ceiling (the
  // longest cpu-ms limit, 600 s), so a hostile value can neither distort the histogram nor overflow the conversion to microseconds below.
  if(req.cpu>=0)req.cpu=std::min({req.cpu,std::max(elapsed,0.0)*1000.0,600000.0});
  {
    App* s=app->primary?app->primary:app;  // a canary's traffic is its app's
    const uint64_t us=elapsed>0?(uint64_t)(elapsed*1e6):0;
    if(req.trigger){
      const bool scheduled=!strcmp(req.event,"scheduled");
      s->stats.c.trigger(scheduled,status>=200 && status<300);
      appstats::Event e;e.at_ms=(long long)epoch_ms();e.status=status;e.ms=elapsed*1000;e.outcome=outcome;e.message=req.detail;
      auto& r=s->stats.ring();appstats::Rings::push(r.trig,r.trig_seq,std::move(e));
    }else{
      s->stats.c.request(status,outcome,us,req.cpu>=0?(long long)(req.cpu*1000+0.5):-1);
      // The runtime's untyped 500 is an uncaught exception; the app's own log has its text.
      if(!strcmp(outcome,"exception") && status==500){
        appstats::Event e;e.at_ms=(long long)epoch_ms();e.status=status;e.ms=elapsed*1000;e.outcome=outcome;e.message="uncaught exception (the sprout's own log has the message)";
        auto& r=s->stats.ring();appstats::Rings::push(r.exc,r.exc_seq,std::move(e));
      }
    }
    s->touch();
  }
  if(!req.traced)return;
  char ms[32];snprintf(ms,sizeof(ms),"%.1f",elapsed*1000);
  char cpu[32]="";if(req.cpu>=0)snprintf(cpu,sizeof(cpu),"%.3f",req.cpu);
  if(tail_watching(index)){
    app->pump_tail();  // the request's console lines first, as far as they are written
    tail_emit(index,event_head("request",app->spec.id)+",\"event\":\""+req.event+"\",\"method\":"+json_string(req.method)+",\"url\":"+json_string(req.url)+
      ",\"status\":"+std::to_string(status)+",\"outcome\":\""+outcome+"\",\"ms\":"+ms+(cpu[0]?",\"cpu\":"+std::string(cpu):std::string())+
      (req.trigger?",\"detail\":"+json_string(req.detail):std::string())+",\"version\":"+json_string(app->spec.version)+"}");
  }
  // After the milliseconds, optional fields a reader takes or skips: cpu=MS (the runtime's measure; absent when it stamped none), event=fetch|scheduled|trigger and, for a
  // trigger, detail="..." (a cron run's expression; `due` for a queue or alarm delivery).
  if(request_log)app_log(app->spec.state,"request "+req.method+" "+req.url+" "+std::to_string(status)+" "+outcome+" "+ms+"ms"+(cpu[0]?std::string(" cpu=")+cpu:std::string())+
    " event="+req.event+(req.trigger?" detail="+json_string(req.detail):std::string()));
}
// `stats ID`, `stats * [SINCE]` (docs/telemetry.md): the counters, cumulative since the daemon started, with an epoch that changes on every start.
static const char* state_name(const App& app){
  return app.suspended?"suspended":app.dead?"dead":app.waking?"waking":app.restarting()?"restarting":app.asleep?"asleep":"awake";
}
static std::string stats_json(const App& app){
  std::string o="{\"id\":"+json_string(app.spec.id)+",\"inst\":"+std::to_string(app.index)+",\"state\":\""+state_name(app)+"\",\"c\":"+appstats::counters_json(app.stats.c);
  o+=",\"mem\":"+std::to_string(app.stats.mem_cur)+",\"pk\":"+std::to_string(app.stats.mem_peak)+",\"lim\":"+std::to_string((unsigned long long)app.spec.memory);
  o+=",\"next\":"+std::to_string(app.due_at<0?0ll:(long long)app.due_at);
  // Design 048: only on a host with the copies knob on, so a host without it prints what it always printed.
  if(copies_state->tune.app_max>1)o+=",\"copies\":{\"on\":"+std::string(copies_eligible(app.spec)?"true":"false")+",\"max\":"+std::to_string(copies_state->tune.app_max)+",\"now\":"+std::to_string(app.copies_running())+",\"peak\":"+std::to_string(app.cc.peak)+
    ",\"spawned\":"+std::to_string(app.cc.spawned)+",\"retired\":"+std::to_string(app.cc.retired)+",\"crashed\":"+std::to_string(app.cc.crashed)+
    ",\"refused\":{\"cap\":"+std::to_string(app.cc.refused_cap)+",\"host\":"+std::to_string(app.cc.refused_host)+",\"memory\":"+std::to_string(app.cc.refused_memory)+",\"crashing\":"+std::to_string(app.cc.refused_crash)+"}}";
  {auto m=egress_meters.find(app.spec.id);if(m!=egress_meters.end())o+=",\"egress\":"+m->second->json();}  // A3: connections opened, refused, rate limited, busy, failed; no bytes (docs/operations.md)
  if(app.stats.rings){
    auto esc=[](const std::string& t){return json_string(t);};
    o+=",\"ev\":{\"exc\":"+appstats::events_json(app.stats.rings->exc,esc)+",\"trig\":"+appstats::events_json(app.stats.rings->trig,esc)+"}";
  }
  return o+"}";
}
static std::string stats_all(uint64_t since){
  std::string o="{\"epoch\":\""+stats_epoch+"\",\"rev\":"+std::to_string(stats_rev)+",\"apps\":[";bool first=true;
  for(auto& app:apps){
    if(app->removed || app->primary || app->spec.id.empty())continue;
    if(app->stats.rev==0 || app->stats.rev<=since)continue;  // untouched, or not moved since the caller last read
    if(!first)o+=',';first=false;o+=stats_json(*app);
  }
  return o+"]}";
}
struct AdminListener:Peer {
  void receive(std::string_view)override{}
  void failure(const char* error)override{fprintf(stderr,"admin: %s\n",error);}
  void ready()override{
    AdminConn::collect();
    for(;;){
      int c=accept4(fd,nullptr,nullptr,SOCK_CLOEXEC);
      if(c<0){if(errno==EINTR)continue;return;}
      auto conn=std::make_unique<AdminConn>();conn->attach(c);AdminConn::all().push_back(std::move(conn));
    }
  }
};
static AdminListener admin_listener;
// D-4: SIGHUP applies the config's changes since the last one applied (docs/operations.md).
// Apps the config doesn't name are the admin socket's and stay as they are.
static void reload_config(){
  Config c;
  if(!parse_config(config_path,c,false)){fprintf(stderr,"reload: %s is invalid; nothing changed\n",config_path.c_str());return;}
  const Config& b=boot_config;
  if(c.runtime!=b.runtime || c.state!=b.state || c.port!=b.port || c.cgroup!=b.cgroup || c.app_cpu_max!=b.app_cpu_max || c.uids!=b.uids || c.admin!=b.admin || c.lazy!=b.lazy || c.abi!=b.abi || c.assets_views!=b.assets_views || c.egress_deny!=b.egress_deny || c.trusted_proxies!=b.trusted_proxies || c.sandbox_open!=b.sandbox_open || c.listen!=b.listen || c.rlimit_cpu!=b.rlimit_cpu || c.rlimit_data!=b.rlimit_data)
    fprintf(stderr,"reload: runtime, state, port, listen, sandbox, rlimit-cpu, rlimit-data, cgroup, app-cpu-max, uids, admin, boot, abi, assets-views, egress-deny and trusted-proxies change only with a restart; kept as they were\n");
  apply_settings(c);
  if(!egress_allow.empty())setenv("SB_EGRESS_ALLOW",egress_allow.c_str(),1);else unsetenv("SB_EGRESS_ALLOW");
  size_t changed=0;
  for(auto& n:c.apps){
    const AppEntry* o=applied_config.find(n.spec.id);
    if(o && same_entry(*o,n))continue;
    changed++;
    const std::string id=n.spec.id;AppSpec spec=n.spec;spec.state=state_root+"/"+id;
    if(!spec.capture.empty())configured_capture[id]=spec.capture;else configured_capture.erase(id);
    App* app=find_app(id);
    if(app && app->spec.source==spec.module && app->spec.secrets==spec.secrets && app->spec.capture==spec.capture){
      // Limits apply from the next request (memory and storage from the next worker).
      app->spec.cpu=spec.cpu;app->spec.wall=spec.wall;app->spec.memory=spec.memory;app->spec.storage=spec.storage;app->spec.do_idle=spec.do_idle;app->spec.do_max=spec.do_max;app->spec.do_wait=spec.do_wait;app->spec.rate=spec.rate;app->spec.burst=spec.burst;app->spec.services=spec.services;app->spec.assets=spec.assets;app->tokens=-1;app->sync_copy_limits();
      set_hosts(app,n.hosts);continue;
    }
    {std::string error;if(!stage_version(spec,in_use(app),error)){fprintf(stderr,"reload: %s: %s\n",id.c_str(),error.c_str());continue;}}
    const std::vector<std::string> hosts=n.hosts;
    const std::string refused=deploy_app(spec,[id,hosts,port=n.port](const std::string& line){
      fprintf(stderr,"reload: %s: %s\n",id.c_str(),line.c_str());
      if(!line.compare(0,3,"ok "))if(App* a=find_app(id)){set_hosts(a,hosts);apply_app_port(id,port);}
    },DEPLOY_WATCHED);
    if(!refused.empty())fprintf(stderr,"reload: %s: %s\n",id.c_str(),refused.c_str());
  }
  for(auto& o:applied_config.apps)if(!c.find(o.spec.id)){
    changed++;
    if(App* app=find_app(o.spec.id);app && !deploying.count(o.spec.id))remove_app(app);
  }
  // Storage S12: the apps the config does not name were given their capture by the default that is gone now (see load_config): each gets a new worker without it
  // (the same module and version, the app's limits, hosts and secrets as they are), and the saved file is rewritten without the line. Collected first: deploy_app leaves `apps` alone for an
  // app that exists, but nothing here relies on it.
  if(capture_default.empty()){
    std::vector<AppSpec> off;
    for(auto& a:apps)if(!a->removed && !a->primary && !a->spec.id.empty() && is_scope(a->spec.capture) && !c.find(a->spec.id) && !deploying.count(a->spec.id)){off.push_back(a->spec);off.back().capture.clear();}
    for(auto& spec:off){
      changed++;const std::string id=spec.id;
      if(App* app=find_app(id))end_split(app);
      const std::string refused=deploy_app(spec,[id](const std::string& line){fprintf(stderr,"reload: %s: capture off: %s\n",id.c_str(),line.c_str());});
      if(!refused.empty())fprintf(stderr,"reload: %s: capture off: %s\n",id.c_str(),refused.c_str());
    }
  }
  // Each app's own port, for an app whose `app-port` line changed (or that asked for one and was refused: it is tried again). What an app gave up or moves is released first, then
  // the asks are claimed in id order, so a port can pass from one app to another in one reload. An app that is only now being deployed claims in its deploy's callback above.
  // The others are as they were: a port the admin verb gave an app stays until its config line changes, as the other admin changes do.
  {
    std::map<std::string,long> asks;
    for(auto& n:c.apps){const AppEntry* o=applied_config.find(n.spec.id);if(!o || o->port!=n.port || app_port_refused.count(n.spec.id))asks[n.spec.id]=n.port;}
    for(auto& [id,port]:asks){
      auto have=app_port_of.find(id);
      if(have!=app_port_of.end() && have->second!=port)close_app_port(id);
      if(port==0)app_port_refused.erase(id);
    }
    for(auto& [id,port]:asks)if(port>0)apply_app_port(id,port);
  }
  applied_config=c;save_applied_config();state_dirty=true;
  fprintf(stderr,"reload: %zu apps changed\n",changed);
}
// D-4: the first SIGTERM drains: listeners and the admin socket close at once, no trigger
// starts, and the daemon exits once nothing is queued, in flight, streaming or running in
// the background, or after drain-ms. A second SIGTERM exits at once.
static double drain_deadline=0;
// `serve CONFIG --handover-required` (plan 002b): the swap's new daemon starts only by taking a running daemon's sockets; otherwise it exits 3.
static bool handover_required=false;
static volatile sig_atomic_t term_requests=0,reload_requests=0,drain_now=0,drain_begun=0;
static double term_at=0;
// The first SIGTERM starts the drain (after shutdown-delay-ms, if set); a second one during that delay starts it at once, a second one during the drain exits at once.
// SIGUSR1 starts the drain at once, with no delay (sproutd serve sends it for its own SIGINT). With no delay set, a second SIGTERM exits at once as it always did.
// A drain that `handover` started (drain_begun, no SIGTERM yet) is not a second SIGTERM: the first SIGTERM after a handover does nothing, as it always did, so the old daemon finishes what it holds.
static void on_term(int){if(term_requests && (drain_begun || shutdown_delay<=0))shutdown_host(SIGTERM);if(term_requests)drain_now=1;term_requests=1;}
static void on_usr1(int){term_requests=1;drain_now=1;}
static void on_hup(int){reload_requests=1;}
static void start_drain(){
  if(state_dirty){save_state();state_dirty=false;}
  draining=true;drain_begun=1;drain_deadline=now(CLOCK_MONOTONIC)+drain_after;
  for(auto& app:apps)app->retire_copies();  // design 048: only the new daemon scales, so a handover never doubles an app's copies
  for(auto* l:listeners)us_listen_socket_close(0,l);
  listeners.clear();listener_hosts.clear();admin_listener.detach();
  for(auto& [port,sockets]:app_listeners)for(auto* s:sockets)us_listen_socket_close(0,s);
  app_listeners.clear();port_routes.clear();
  fprintf(stderr,"draining, at most %.0f s\n",drain_after);
}
static bool drained(){
  for(auto& app:apps)if(!app->removed && (app->busy() || !app->streams.empty() || (app->background && app->pid>0 && !app->asleep)))return false;
  return Retiring::all().empty();
}
static bool hand_over_listeners(int conn,long want_port){
  if(listeners.empty() || listeners.size()!=listener_hosts.size() || listeners.size()>4)return false;
  long port=us_socket_local_port(0,(us_socket_t*)listeners[0]);
  if(want_port && want_port!=port)return false;
  std::string line="ok handover "+std::to_string(port);
  int fds[4];size_t n=listeners.size();
  for(size_t i=0;i<n;i++){fds[i]=us_poll_fd((us_poll_t*)listeners[i]);line+=" "+listener_hosts[i];}
  line+="\n";
  alignas(struct cmsghdr) char control[CMSG_SPACE(sizeof(int)*4)]{};
  iovec iov{(void*)line.data(),line.size()};msghdr message{};message.msg_iov=&iov;message.msg_iovlen=1;
  message.msg_control=control;message.msg_controllen=CMSG_SPACE(sizeof(int)*n);
  cmsghdr* c=CMSG_FIRSTHDR(&message);c->cmsg_level=SOL_SOCKET;c->cmsg_type=SCM_RIGHTS;c->cmsg_len=CMSG_LEN(sizeof(int)*n);memcpy(CMSG_DATA(c),fds,sizeof(int)*n);
  ssize_t sent;do sent=sendmsg(conn,&message,MSG_NOSIGNAL);while(sent<0 && errno==EINTR);
  if(sent!=(ssize_t)line.size()){fprintf(stderr,"handover: send failed\n");return false;}
  fprintf(stderr,"handover: %zu listeners passed on port %ld\n",n,port);
  // Plan 002b: the daemon that took the sockets is the unit's main process from here on, whether or not it says so itself (an older one does not).
  // Said now, before this daemon starts draining, so systemd never sees its main process exit with nobody named in its place.
  ucred peer{};socklen_t peer_size=sizeof(peer);
  if(!notify_path.empty() && !getsockopt(conn,SOL_SOCKET,SO_PEERCRED,&peer,&peer_size) && peer.pid>0)sd_notify("MAINPID="+std::to_string(peer.pid)+"\n");
  return true;
}
// The other half, run by a starting daemon before it takes the admin path: ask the daemon
// that holds it for its listening sockets. They are bound by uSockets through
// sb_inherited_listen_fd (patched into bsd_create_listen_socket by the host build), so the
// connections already queued on them are accepted here, none reset. No old daemon, or one
// without `handover`, leaves everything as it was: a fresh socket on the port (SO_REUSEPORT).
struct Inherited {std::string host;long port;int fd;};
static std::vector<Inherited> inherited_listeners;
extern "C" int sb_inherited_listen_fd(const char* host,int port) __attribute__((used));
extern "C" int sb_inherited_listen_fd(const char* host,int port){
  for(size_t i=0;i<inherited_listeners.size();i++)if(inherited_listeners[i].host==(host?host:"") && (port==0 || inherited_listeners[i].port==port)){int fd=inherited_listeners[i].fd;inherited_listeners.erase(inherited_listeners.begin()+(long)i);return fd;}
  return -1;
}
static long take_over_listeners(const std::string& path,long want_port){
  sockaddr_un address{};address.sun_family=AF_UNIX;
  if(path.empty() || path.size()>=sizeof(address.sun_path))return -1;
  memcpy(address.sun_path,path.c_str(),path.size()+1);
  int fd=socket(AF_UNIX,SOCK_STREAM|SOCK_CLOEXEC,0);if(fd<0)return -1;
  struct timeval timeout{2,0};setsockopt(fd,SOL_SOCKET,SO_RCVTIMEO,&timeout,sizeof(timeout));setsockopt(fd,SOL_SOCKET,SO_SNDTIMEO,&timeout,sizeof(timeout));
  if(connect(fd,(sockaddr*)&address,sizeof(address))){close(fd);return -1;}
  std::string request="handover "+std::to_string(want_port)+"\n";
  if(send(fd,request.data(),request.size(),MSG_NOSIGNAL)!=(ssize_t)request.size()){close(fd);return -1;}
  char text[512];alignas(struct cmsghdr) char control[CMSG_SPACE(sizeof(int)*4)]{};
  iovec iov{text,sizeof(text)-1};msghdr message{};message.msg_iov=&iov;message.msg_iovlen=1;message.msg_control=control;message.msg_controllen=sizeof(control);
  ssize_t got;do got=recvmsg(fd,&message,MSG_CMSG_CLOEXEC);while(got<0 && errno==EINTR);
  close(fd);
  std::vector<int> fds;
  for(cmsghdr* c=CMSG_FIRSTHDR(&message);c;c=CMSG_NXTHDR(&message,c))if(c->cmsg_level==SOL_SOCKET && c->cmsg_type==SCM_RIGHTS){
    size_t count=(c->cmsg_len-CMSG_LEN(0))/sizeof(int);for(size_t i=0;i<count;i++){int f;memcpy(&f,CMSG_DATA(c)+i*sizeof(int),sizeof(int));fds.push_back(f);}
  }
  if(got<=0 || (message.msg_flags&(MSG_TRUNC|MSG_CTRUNC))){for(int f:fds)close(f);return -1;}
  text[got]=0;std::string reply(text,(size_t)got);
  std::vector<std::string> w;size_t at=0;
  while((at=reply.find_first_not_of(" \n",at))!=std::string::npos){size_t e=reply.find_first_of(" \n",at);w.push_back(reply.substr(at,e-at));at=e;}
  char* e=nullptr;long port=w.size()>=3?strtol(w[2].c_str(),&e,10):0;
  if(w.size()!=2+1+fds.size() || w[0]!="ok" || w[1]!="handover" || port<=0 || fds.empty()){for(int f:fds)close(f);return -1;}
  for(size_t i=0;i<fds.size();i++)inherited_listeners.push_back({w[3+i],port,fds[i]});
  fprintf(stderr,"handover: took %zu listeners on port %ld from the running daemon\n",fds.size(),port);
  return port;
}
static bool open_admin(const std::string& path){
  sockaddr_un address{};address.sun_family=AF_UNIX;
  if(path.size()>=sizeof(address.sun_path)){fprintf(stderr,"admin: path too long\n");return false;}
  memcpy(address.sun_path,path.c_str(),path.size()+1);
  int fd=socket(AF_UNIX,SOCK_STREAM|SOCK_CLOEXEC,0);if(fd<0)return false;
  struct stat st;if(!lstat(path.c_str(),&st) && S_ISSOCK(st.st_mode))unlink(path.c_str());  // stale socket from a previous run
  mode_t old=umask(0177);bool ok=!bind(fd,(sockaddr*)&address,sizeof(address));umask(old);
  if(!ok || listen(fd,16)){fprintf(stderr,"admin: cannot listen on %s\n",path.c_str());close(fd);return false;}
  admin_listener.attach(fd);return true;
}
// Storage S12: the worker's exit status when capture was asked for and the runtime has no baseline pass, so the fork server's log says why (126 is every other refusal).
static constexpr int EXIT_NO_BASELINE=123;
static int worker(const char* module,int ready=-1,pid_t parent=0){
  if(prctl(PR_SET_PDEATHSIG,SIGTERM) || parent_guard::gone(parent,getppid()))return 125;
  void* handle=dlopen(module,RTLD_NOW|RTLD_LOCAL);if(!handle){fprintf(stderr,"module: %s\n",dlerror());return 126;}
  auto get=(const SproutModuleV1*(*)(void))dlsym(handle,"sprout_module_v1");
  if(!get){fprintf(stderr,"missing module ABI\n");return 126;}Worker w;w.api=get();
  if(w.api->version!=1 || w.api->size!=sizeof(*w.api)){fprintf(stderr,"module ABI mismatch\n");return 126;}
  // Storage S12: capture with the baseline pass asked for (SB_LTX_BASELINE, set for a scope under the owner lock) is refused for a runtime that cannot run it:
  // without the pass and its marker a reseed keeps every file it would have removed, and capture would ship a database a deposed leader made as new history.
  if(getenv("SB_LTX_BASELINE") && !dlsym(handle,"sb_baseline_v1") && !dlsym(RTLD_DEFAULT,"sb_baseline_v1")){fprintf(stderr,"capture is on but this runtime has no baseline pass (sb_baseline_v1): refused\n");return EXIT_NO_BASELINE;}
  w.commit_seq=(volatile uint64_t*)dlsym(handle,"sb_commit_seq");if(!w.commit_seq)w.commit_seq=(volatile uint64_t*)dlsym(RTLD_DEFAULT,"sb_commit_seq");
  w.commit_hold=(volatile uint64_t*)dlsym(handle,"sb_commit_hold");if(!w.commit_hold)w.commit_hold=(volatile uint64_t*)dlsym(RTLD_DEFAULT,"sb_commit_hold");
  w.commit_confirmed=(volatile uint64_t*)dlsym(handle,"sb_commit_confirmed");if(!w.commit_confirmed)w.commit_confirmed=(volatile uint64_t*)dlsym(RTLD_DEFAULT,"sb_commit_confirmed");
  w.sweep_due=(const volatile long long*)dlsym(handle,"sb_do_sweep_due_ns");if(!w.sweep_due)w.sweep_due=(const volatile long long*)dlsym(RTLD_DEFAULT,"sb_do_sweep_due_ns");
  SproutHostV1 host{1,sizeof(host),&w,Worker::start,Worker::clear,Worker::stream_write,Worker::stream_end,Worker::note,Worker::body_credit,Worker::ws_send,Worker::ws_ack};if(w.api->init(&host)){fprintf(stderr,"module init failed\n");return 126;}
  // B19: what the runtime does goes with the ready byte (bit 0), so the frontend knows before
  // any request reaches this worker.
  const uint32_t features=w.api->features?w.api->features()&3u:0;
  if(ready>=0){char ok=(char)(1|features<<1);if(write(ready,&ok,1)!=1)return 126;close(ready);}
  w.attach(3);for(auto& frame:w.early)w.send_frame(frame);w.early.clear();w.report();
  IoWatch io;io.worker=&w;int io_fd=w.api->io_fd();if(io_fd>=0)io.attach(io_fd);
  // Study 113: uWS arms a 1 s timer on every loop to keep its HTTP Date header fresh. A worker writes no HTTP (the frontend does), so the
  // timer only woke it: disarmed (a zero expiry disarms the timerfd).
  us_loop_t* loop=(us_loop_t*)uWS::Loop::get();
  us_timer_set(((uWS::LoopData*)us_loop_ext(loop))->dateTimer,[](us_timer_t*){},0,0);
  w.quiet=us_create_timer(loop,0,sizeof(Worker*));auto* pointer=&w;memcpy(us_timer_ext(w.quiet),&pointer,sizeof(pointer));
  w.active_at=now(CLOCK_MONOTONIC);us_timer_set(w.quiet,Worker::quiet_tick,Worker::QUIET_FAST_MS,Worker::QUIET_FAST_MS);
  uWS::Loop::get()->run();return 0;
}
// Admin `data-exec`: the host agent's data helper. The agent is unprivileged and
// never opens a tenant's files; this fork server is the one process that may act as another uid, so it starts a short-lived
// helper that runs AS THE APP'S UID AND GID with every capability dropped, no_new_privs, and limits on address space, CPU,
// open files, core and file size. The helper confines itself further (Landlock to STATE/ID, seccomp) before it reads its
// request from fd 3. It is started by a supervisor, a child of this process that first becomes the app's uid itself (so it may
// signal its child: kill needs the same uid, and this process has no CAP_KILL) and drops every capability; it waits for the helper
// and kills it at the deadline, so a statement SQLite cannot interrupt (integrity_check) is still bounded; whatever the helper
// had not committed rolls back with the process.
// Live supervisors: at most DATA_MAX_TOTAL on the host and DATA_MAX_PER_APP per app slot (its uid); above that data-exec answers busy and
// the agent's route answers 503 busy with retry-after. The cgroup the supervisor was started in is the provider's to remember and remove (spawn_fork).
struct DataSupervisor{pid_t pid;long tenant;};
static std::vector<DataSupervisor> data_supervisors;
static constexpr size_t DATA_MAX_TOTAL=8,DATA_MAX_PER_APP=2;
static constexpr rlim_t DATA_HELPER_ADDRESS_SPACE=1ull<<30;
// The helper's own watchdog and hard stop (adapter helper.rs) end it by the deadline plus 1.5 s; the supervisor kills it a little later.
static constexpr long DATA_KILL_GRACE_MS=2000;
static void run_data_helper(int socket,const std::vector<std::string>& f){
  const std::string& helper=f[0];const std::string& root=f[1];const std::string& id=f[2];
  const long tenant=strtol(f[3].c_str(),nullptr,10),deadline=strtol(f[4].c_str(),nullptr,10);
  const long long storage=strtoll(f[6].c_str(),nullptr,10);
  const std::string state=root+"/"+id;
  signal(SIGTERM,SIG_DFL);signal(SIGINT,SIG_DFL);signal(SIGCHLD,SIG_DFL);
  // The socket becomes fd 3 and nothing else stays open (the control socket among it): move it above 3 first, it may itself be 3.
  int from=fcntl(socket,F_DUPFD,6);if(from<0 || dup2(from,3)<0)_exit(125);
  if(!close_worker_fds(4))_exit(125);
  int null=open("/dev/null",O_RDWR);if(null<0 || dup2(null,0)<0 || dup2(null,1)<0)_exit(125);if(null>2)close(null);
  // Under host memory pressure the kernel picks a tenant's process before the daemon's. Before the uid switch: afterwards the process is
  // not dumpable and its /proc files are not its own to open. The helper inherits the score.
  int adj=open("/proc/self/oom_score_adj",O_WRONLY|O_CLOEXEC);if(adj<0 || write(adj,"1000",4)!=4)_exit(125);close(adj);
  // The supervisor becomes the app's uid and gid itself, and drops every capability, before it forks the helper: a process may signal
  // another only as the same uid (or with CAP_KILL, which this one does not have), so that is what lets it kill the helper at the
  // deadline. This is also where a tree left by an earlier uid is re-owned (the provider's child_identity).
  SproutSandboxChild identity{};identity.version=SPROUT_SANDBOX_VERSION;identity.size=sizeof(identity);identity.kind=SPROUT_SANDBOX_DATA_SUPERVISOR;
  identity.index=-1;identity.tenant=tenant;identity.ship=-1;identity.id=id.c_str();identity.state=state.c_str();identity.assets_view=-1;
  if(sandbox()->child_identity(&identity))_exit(125);
  if(prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0))_exit(125);
  pid_t child=fork();
  if(child<0)_exit(125);
  if(!child){
    clear_worker_environment();
    // A scope ("scope:d1,store") reaches the helper as SB_LTX_SCOPE, so the agent refuses remote writes to every captured kind of file.
    if(!f[5].empty() && (is_scope(f[5])?setenv("SB_LTX_SCOPE",scope_kinds(f[5].substr(6)).c_str(),1):setenv("SB_LTX_DATABASE",f[5].c_str(),1)))_exit(125);
    if(storage>0 && setenv("SB_STORAGE_MAX_BYTES",std::to_string(storage).c_str(),1))_exit(125);
    const rlim_t file_size=(rlim_t)(storage>0?storage:(10ll<<30))+(128ull<<20);
    struct {int resource;rlim_t value;} limits[]={{RLIMIT_AS,DATA_HELPER_ADDRESS_SPACE},{RLIMIT_CPU,(rlim_t)(deadline/1000+2)},{RLIMIT_CORE,0},{RLIMIT_NOFILE,64},{RLIMIT_FSIZE,file_size}};
    for(auto& l:limits){rlimit r{l.value,l.value};if(setrlimit(l.resource,&r))_exit(125);}
    char* argv[]={(char*)helper.c_str(),(char*)"data-helper",(char*)root.c_str(),(char*)id.c_str(),nullptr};
    execv(helper.c_str(),argv);
    fprintf(stderr,"data helper %s: cannot run %s: %s\n",id.c_str(),helper.c_str(),strerror(errno));
    _exit(125);
  }
  close(3);
  // Wait for the helper and kill it at the deadline, plus DATA_KILL_GRACE_MS for it to end by itself first (its own watchdog does, a
  // statement SQLite cannot interrupt included; a write that has begun its COMMIT is given that long to finish and answer). A supervisor
  // orphaned by a daemon crash still does this: a parent-death signal cannot reach a process of another uid, so the bound is the
  // deadline, not the daemon. From here the supervisor can do nothing else (restrict_supervisor); the pidfd is opened first.
  const long wait_ms=deadline+DATA_KILL_GRACE_MS;
  int pidfd=(int)syscall(SYS_pidfd_open,child,0);
  identity.child=child;
  if(sandbox()->child_restrict(&identity)){kill(child,SIGKILL);while(waitpid(child,nullptr,0)<0 && errno==EINTR){}_exit(125);}
  if(pidfd>=0){
    pollfd event{pidfd,POLLIN,0};int rc;
    do{rc=::poll(&event,1,(int)wait_ms);}while(rc<0 && errno==EINTR);
    if(rc<=0)kill(child,SIGKILL);
    close(pidfd);
  }else{
    for(long waited=0;waited<wait_ms && waitpid(child,nullptr,WNOHANG)==0;waited+=20)usleep(20000);
    kill(child,SIGKILL);
  }
  while(waitpid(child,nullptr,0)<0 && errno==EINTR){}
  _exit(0);
}
// Reap every child of the fork server that has exited (called every pass of its loop, which also wakes once a second), then signal again
// the workers asked to die that are still running. The children are the workers (`children`), the workers whose exit wait ended (`dying`)
// and the data supervisors; nothing else here forks, and nothing waits on one of them while this runs (a spawn's or a retire's own wait,
// end_worker, is for a pid that is in none of the lists). Study 113: one waitpid(-1, WNOHANG) loop, not a waitpid(pid) per child, which the
// kernel answers by walking the whole child list, so every pass was O(children^2). Each pid leaves its list as it is reaped, so it is
// never signalled after (the kernel may reuse it); a pid still in `dying` is at worst a zombie, which keeps its identity until reaped.
// A cgroup made for a supervisor (no worker running) or left behind by a retired worker is removed by the provider (worker_reaped) once
// nothing is in it.
static void reap_exited(){
  for(;;){
    const pid_t pid=waitpid(-1,nullptr,WNOHANG);
    if(pid<0 && errno==EINTR)continue;
    if(pid<=0)break;
    if(auto it=std::find(children.begin(),children.end(),pid);it!=children.end()){children.erase(it);reaped(pid);continue;}
    if(auto it=std::find(dying.begin(),dying.end(),pid);it!=dying.end()){dying.erase(it);reaped(pid);continue;}
    auto it=std::find_if(data_supervisors.begin(),data_supervisors.end(),[pid](const DataSupervisor& s){return s.pid==pid;});
    if(it!=data_supervisors.end()){data_supervisors.erase(it);sandbox()->worker_reaped(SPROUT_SANDBOX_DATA_SUPERVISOR,pid);}
  }
  for(pid_t pid:dying)kill_worker(pid);
}
// The fork server never creates an event loop or loads tenant modules. Deploys
// request a fresh child over a private FD-passing socket, even after HTTP starts.
// S9: what the spawn left on the stack below the loop (the provider's hooks build paths in buffers on it) is what a worker forked next inherits. Written over
// with zeros once a spawn is done: a frame of its own, so that the zeros cover the dead frames below the caller's.
__attribute__((noinline)) static void scrub_dead_stack(){volatile char pad[96*1024];explicit_bzero(const_cast<char*>(pad),sizeof(pad));}
static void dynamic_fork_server(int control,const std::string& module,pid_t parent){
  if(prctl(PR_SET_PDEATHSIG,SIGTERM) || parent_guard::gone(parent,getppid()))_exit(125);
  const pid_t fork_server_pid=getpid();  // what each worker compares its own parent with (src/parent-guard.h)
  // Only the frontend needs the raised limit; workers get a fixed one they cannot raise.
  rlimit files{1024,1024};if(setrlimit(RLIMIT_NOFILE,&files))_exit(125);
  signal(SIGTERM,shutdown_host);signal(SIGINT,shutdown_host);
  // The state root every path from the frontend is checked against: the daemon's STATE, or (the benchmark layout, no config) the working directory.
  {char cwd[4096];if(!fork_root.open(!state_root.empty()?state_root:getcwd(cwd,sizeof(cwd))?std::string(cwd):std::string()))_exit(125);}
  struct sigaction child_signal{};child_signal.sa_handler=[](int){};sigemptyset(&child_signal.sa_mask);sigaction(SIGCHLD,&child_signal,nullptr);
  for(;;){
    reap_exited();
    long index=-1;static char payload[MAX_SPEC];char ancillary[CMSG_SPACE(3*sizeof(int))]={};iovec io[2]={{&index,sizeof(index)},{payload,sizeof(payload)}};
    msghdr message{};message.msg_iov=io;message.msg_iovlen=2;message.msg_control=ancillary;message.msg_controllen=sizeof(ancillary);
    // A SIGCHLD that lands between the reap above and this wait must not leave a zombie until the next control message: with children or
    // supervisors to watch, wait for the socket at most a second, then go round (and reap) again.
    if(!children.empty() || !data_supervisors.empty() || !dying.empty()){pollfd ready{control,POLLIN,0};int rc=::poll(&ready,1,1000);if(rc<=0)continue;}
    ssize_t received=recvmsg(control,&message,MSG_CMSG_CLOEXEC);
    if(received<0 && errno==EINTR)continue;
    if(received<(ssize_t)sizeof(index) || (message.msg_flags&(MSG_TRUNC|MSG_CTRUNC)))shutdown_host(SIGTERM);
    if(index==PURGE_REQUEST){
      // payload: the state directory, NUL-terminated. purge_tree checks it is STATE/ID itself.
      std::string path(payload,strnlen(payload,(size_t)received-sizeof(index)));
      pid_t ok=path.size()>1 && path[0]=='/' && state_ok(path,"purge") && !sandbox()->purge(path.c_str())?0:-1;
      // S9: the path names an app (STATE/ID): it does not stay in the buffer or the string every later worker is forked with.
      explicit_bzero(payload,std::min(sizeof(payload),(size_t)received-sizeof(index)));if(!path.empty())explicit_bzero(&path[0],path.size());
      if(send(control,&ok,sizeof(ok),MSG_NOSIGNAL)!=sizeof(ok))shutdown_host(SIGTERM);continue;
    }
    if(index==DATA_REQUEST){
      // helper NUL state root NUL app id NUL tenant NUL deadline-ms NUL capture NUL storage NUL, and one descriptor: the helper's
      // socket. The frontend is the only peer; the fields are checked all the same.
      auto* c=CMSG_FIRSTHDR(&message);
      if(!c || c->cmsg_level!=SOL_SOCKET || c->cmsg_type!=SCM_RIGHTS || c->cmsg_len!=CMSG_LEN(sizeof(int)))shutdown_host(SIGTERM);
      int socket;memcpy(&socket,CMSG_DATA(c),sizeof(socket));
      std::vector<std::string> fields;size_t length=(size_t)received-sizeof(index);
      for(size_t at=0;at<length;){size_t end=at;while(end<length && payload[end])end++;if(end==length)break;fields.emplace_back(payload+at,end-at);at=end+1;}
      pid_t result=-1;
      // fields: helper, state root, app id, tenant, deadline-ms, capture, storage, memory, app index.
      // The state is ROOT/ID of the fork server's own root, and tenant and slot are real slots (the uid is BASE+tenant).
      long tenant=-1,memory=0,slot=-1;
      if(fields.size()==9 && fork_guard::number(fields[3],tenant) && fork_guard::number(fields[7],memory) && fork_guard::number(fields[8],slot) && !fields[0].empty() && fields[0][0]=='/' && valid_app_id(fields[2]) && fork_guard::slot_ok(tenant,MAX_APPS) && fork_guard::slot_ok(slot,MAX_APPS) && state_ok(fields[1]+"/"+fields[2],"data helper state")){
        reap_exited();
        size_t mine=0;for(auto& d:data_supervisors)if(d.tenant==tenant)mine++;
        if(data_supervisors.size()>=DATA_MAX_TOTAL || mine>=DATA_MAX_PER_APP)result=DATA_BUSY;
        else{
          // Into the app's cgroup, as a worker is (the provider's spawn_fork): the supervisor and its helper count against the app's memory and pids limits.
          SproutSandboxSpawn spawn{};spawn.version=SPROUT_SANDBOX_VERSION;spawn.size=sizeof(spawn);spawn.kind=SPROUT_SANDBOX_DATA_SUPERVISOR;
          spawn.index=slot;spawn.memory=memory;spawn.nested_cpu=-1;
          pid_t supervisor=sandbox()->spawn_fork(&spawn);
          if(!supervisor)run_data_helper(socket,fields);
          if(supervisor>0){data_supervisors.push_back({supervisor,tenant});result=supervisor;}
        }
      }
      close(socket);
      // S9: the request names an app and its state directory; wipe it as a spawn's fields are wiped below.
      for(auto& x:fields)if(!x.empty())explicit_bzero(&x[0],x.size());explicit_bzero(payload,std::min(sizeof(payload),(size_t)received-sizeof(index)));
      if(send(control,&result,sizeof(result),MSG_NOSIGNAL)!=sizeof(result))shutdown_host(SIGTERM);continue;
    }
    if(index<0){
      // Only this parent may retire/reap its workers. Never signal a PID after
      // reaping it: the kernel may already have reused that identity.
      pid_t requested=(pid_t)(-index-1);auto it=std::find(children.begin(),children.end(),requested);
      if(it!=children.end()){children.erase(it);end_worker(requested);}
      pid_t ack=0;if(send(control,&ack,sizeof(ack),MSG_NOSIGNAL)!=sizeof(ack))shutdown_host(SIGTERM);continue;
    }
    auto* c=CMSG_FIRSTHDR(&message);
    if(!c || c->cmsg_level!=SOL_SOCKET || c->cmsg_type!=SCM_RIGHTS || (c->cmsg_len!=CMSG_LEN(2*sizeof(int)) && c->cmsg_len!=CMSG_LEN(3*sizeof(int))) || index<0)shutdown_host(SIGTERM);
    // requests, egress and, in serve mode, the write end of the worker's log pipe (S7; -1 without: the worker opens the log file itself)
    int fds[3]={-1,-1,-1};memcpy(fds,CMSG_DATA(c),c->cmsg_len-CMSG_LEN(0));int socket=fds[0],egress=fds[1],log=fds[2];
    // module NUL state NUL secrets NUL memory NUL storage NUL capture NUL tenant NUL do-idle NUL objects NUL do-wait NUL owner NUL ship-gid NUL trigger-token NUL edge-token NUL layout NUL; the frontend is the only peer.
    std::vector<std::string> fields;size_t length=(size_t)received-sizeof(index);
    for(size_t at=0;at<length;){size_t end=at;while(end<length && payload[end])end++;if(end==length)break;fields.emplace_back(payload+at,end-at);at=end+1;}
    // The spawn's tokens are in this buffer and these strings; wipe them on every way out of this iteration, so no later worker (forked from this
    // process) finds the pair of an app that is not its own in the static payload or in freed heap (A12). Only the bytes the message wrote are
    // wiped: writing the rest of the buffer would make every worker (which shares these pages copy-on-write) own two more dirty pages, about 8 KiB each.
    // The frontend's reply is the proof that they are gone, so every reply below is sent after now(): a wipe left to the end of the iteration would
    // run after the reply (and after the reaping loop), and a reader that scans this process on the reply (test/fork-server-test.cpp) would race it.
    struct Wipe{std::vector<std::string>& f;size_t used;void now(){for(auto& x:f)if(!x.empty())explicit_bzero(&x[0],x.size());explicit_bzero(payload,used);}~Wipe(){now();}} wipe{fields,std::min(sizeof(payload),(size_t)received-sizeof(index))};
    if(fields.size()!=17 || fields[0].empty() || fields[0][0]!='/' || fields[1].empty() || fields[1][0]!='/')shutdown_host(SIGTERM);
    // A spawn acts on its state as the app's uid (chown, mkdir, a log beside it), on its module as a Landlock read grant, and runs as
    // uid BASE+index: refuse, as for a failed fork, what is not STATE/ID of this root, not a regular file, or not a slot.
    const bool shape=fork_guard::slot_ok(index,MAX_APPS) && fork_guard::regular_file(fields[0],false) && fork_guard::regular_file(fields[2],true);
    if(!shape)fprintf(stderr,"fork server: refused spawn of slot %ld: the slot is out of range, or the module or secrets is not a regular file\n",index);
    if(!shape || !state_ok(fields[1],"spawn")){
      wipe.now();close(socket);close(egress);if(log>=0)close(log);pid_t refused=-1;
      if(send(control,&refused,sizeof(refused),MSG_NOSIGNAL)!=sizeof(refused))shutdown_host(SIGTERM);continue;
    }
    AppSpec spec{"",fields[0],fields[1],fields[2]};
    // S9: the spec holds copies of the module, state and secrets paths (and the capture scope): wipe them in this process once the worker has its own (the fork),
    // so a worker forked later does not find the ids of the apps spawned before it in freed heap. The child never runs this.
    auto wipe_spec=[&spec]{for(std::string* x:{&spec.id,&spec.module,&spec.state,&spec.secrets,&spec.capture,&spec.source,&spec.version})if(!x->empty())explicit_bzero(&(*x)[0],x->size());};
    {char* e;spec.memory=strtol(fields[3].c_str(),&e,10);if(*e || spec.memory<LIMIT_MEMORY_MIN || spec.memory>LIMIT_MEMORY_MAX)shutdown_host(SIGTERM);}
    {char* e;spec.storage=strtol(fields[4].c_str(),&e,10);if(*e || spec.storage<0 || spec.storage>(LIMIT_STORAGE_MB_MAX<<20))shutdown_host(SIGTERM);}
    spec.capture=fields[5];
    {char* e;spec.do_idle=strtol(fields[7].c_str(),&e,10);if(*e || spec.do_idle<-1 || spec.do_idle>600000)shutdown_host(SIGTERM);}
    {char* e;spec.do_max=strtol(fields[8].c_str(),&e,10);if(*e || spec.do_max<0 || spec.do_max>100000)shutdown_host(SIGTERM);}
    {char* e;spec.do_wait=strtol(fields[9].c_str(),&e,10);if(*e || spec.do_wait<0 || spec.do_wait>600000)shutdown_host(SIGTERM);}
    // module NUL ... capture NUL tenant NUL: the slot whose uid and token the worker takes (a canary's app).
    long tenant=index;{char* e;long t=strtol(fields[6].c_str(),&e,10);if(*e || t>=MAX_APPS)shutdown_host(SIGTERM);if(t>=0)tenant=t;}
    // Storage S1: "" (no owner lock), "1" or "deny"; and the ship group's gid or "".
    const std::string owner=fields[10];if(owner!="" && owner!="1" && owner!="deny")shutdown_host(SIGTERM);
    long ship=-1;if(!fields[11].empty()){char* e;ship=strtol(fields[11].c_str(),&e,10);if(*e || ship<0 || ship>INT32_MAX)shutdown_host(SIGTERM);}
    if(is_scope(spec.capture) && !scope_ok(spec.capture.substr(6)))shutdown_host(SIGTERM);
    // A12: this app's own trigger and edge tokens (32 hex digits each) or none; the child puts them in its environment, nothing else holds them.
    auto token_ok=[](const std::string& t){if(t.empty())return true;if(t.size()!=32)return false;for(char c:t)if(!((c>='0' && c<='9') || (c>='a' && c<='f')))return false;return true;};
    if(!token_ok(fields[12]) || !token_ok(fields[13]) || fields[12].empty()!=fields[13].empty())shutdown_host(SIGTERM);
    // Design 048: "" flat, or the app group's cpu percent, with "c" after it for an extra copy.
    long nested=-1;bool extra=false;
    {std::string layout=fields[14];if(!layout.empty()){if(layout.back()=='c'){extra=true;layout.pop_back();}char* e;nested=strtol(layout.c_str(),&e,10);if(layout.empty() || *e || nested<0 || nested>100000000)shutdown_host(SIGTERM);}}
    // Storage S12: "" or "EPOCH,SINCE,SPREAD" (three numbers, written by encode() from the config's capture-baseline line).
    {const std::string& b=fields[15];if(!b.empty()){int commas=0;for(char c:b){if(c==',')commas++;else if(c<'0' || c>'9')shutdown_host(SIGTERM);}if(commas!=2 || b.size()>40 || b.front()==',' || b.back()==',' || b.find(",,")!=std::string::npos)shutdown_host(SIGTERM);}}
    // Storage S12c: the app's cpu-ms (10 to 600000), which the baseline pass budgets itself against (SB_CPU_LIMIT_MS below).
    {char* e;const long v=strtol(fields[16].c_str(),&e,10);if(fields[16].empty() || *e || v<10 || v>600000)shutdown_host(SIGTERM);spec.cpu=v/1000.0;}
    int ready[2];if(pipe2(ready,O_CLOEXEC))shutdown_host(SIGTERM);
    // The provider's spawn_fork forks in place of fork(): into the worker's cgroup when there is one, and records it in the parent. A worker is a fork
    // of this process and is never exec'd.
    SproutSandboxSpawn spawn{};spawn.version=SPROUT_SANDBOX_VERSION;spawn.size=sizeof(spawn);spawn.kind=SPROUT_SANDBOX_WORKER;
    spawn.index=index;spawn.memory=spec.memory;spawn.nested_cpu=nested;spawn.extra_copy=extra?1:0;
    pid_t pid=sandbox()->spawn_fork(&spawn);
    if(pid<0){
      // Fail closed for this app only, like a rejected module.
      wipe.now();wipe_spec();scrub_dead_stack();fprintf(stderr,"app %ld: %s unavailable\n",index,cgroup_on?"cgroup":"fork");
      close(socket);close(egress);if(log>=0)close(log);close(ready[0]);close(ready[1]);
      if(send(control,&pid,sizeof(pid),MSG_NOSIGNAL)!=sizeof(pid))shutdown_host(SIGTERM);continue;
    }
    if(!pid){
      // Requests on 3, the ready pipe on 4, egress on 5. Move the sources above 5
      // first: a received FD may itself be 3, 4 or 5.
      close(ready[0]);int from[3]={fcntl(socket,F_DUPFD,6),fcntl(ready[1],F_DUPFD,6),fcntl(egress,F_DUPFD,6)};
      // S7: the log pipe becomes stdout and stderr; the worker holds no descriptor on the log file (the frontend appends to it and rotates it).
      const bool piped=log>=0;
      if(piped){int moved=fcntl(log,F_DUPFD,6);if(moved<0 || dup2(moved,1)<0 || dup2(moved,2)<0)_exit(125);}
      for(int i=0;i<3;i++)if(from[i]<0 || dup2(from[i],3+i)<0)_exit(125);
      if(!close_worker_fds(6))_exit(125);
      int null=open("/dev/null",O_RDONLY);if(null<0 || dup2(null,0)<0)_exit(125);if(null>4)close(null);
      // B21: stdout and stderr go to this app's log, opened before the uid switch and
      // Landlock (0600, daemon-owned): the worker appends to its own log and no other.
      if(!piped){
        int file=open(log_path(spec.state).c_str(),O_WRONLY|O_APPEND|O_CREAT|O_CLOEXEC,0600);
        if(file<0 || dup2(file,1)<0 || dup2(file,2)<0)_exit(125);if(file>2)close(file);
      }
      clear_worker_environment();
      const std::string& state=spec.state;const std::string& slot=spec.module;
      if(mkdir(state.c_str(),0700) && errno!=EEXIST)_exit(125);
      // The provider's child hooks run here, in order, between the fork and the first line of tenant code (src/sandbox-provider.h): child_prepare now
      // (Cloud assets: the app's view, opened as the host user), child_spool and child_identity below, after the environment and the secrets, then
      // child_restrict last. Any failure fails this spawn like any boundary.
      const bool scoped=is_scope(spec.capture),spool_on=scoped && owner!="deny";
      const std::string spool=state+".ltx";
      SproutSandboxChild boundary{};boundary.version=SPROUT_SANDBOX_VERSION;boundary.size=sizeof(boundary);boundary.kind=SPROUT_SANDBOX_WORKER;
      boundary.index=index;boundary.tenant=tenant;boundary.ship=ship;boundary.state=state.c_str();boundary.module=module.c_str();boundary.slot_module=slot.c_str();
      boundary.spool_on=spool_on?1:0;boundary.spool=spool.c_str();boundary.assets_view=-1;
      if(sandbox()->child_prepare(&boundary))_exit(125);
      if(setenv("SB_EGRESS_FD","5",1) || setenv("SB_DATA_DIR",state.c_str(),1) || setenv("SB_TENANT_TOKEN",("tenant-"+std::to_string(tenant)).c_str(),1) || setenv("SB_APP_MODULE",slot.c_str(),1) || setenv("SB_MEMORY_LIMIT",std::to_string(spec.memory).c_str(),1))_exit(125);  // the app's memory.max for the collector (plan 001); the bridge hands 75% of it to the collector (porf_gc_set_limit)
      // B22: the runtime accepts x-sb-trigger only with this token; only the frontend sends it.
      if(!fields[12].empty() && setenv("SB_BROKER_TOKEN",fields[12].c_str(),1))_exit(125);
      // Service bindings: the runtime takes x-sb-binding-call as vouched only with this token, which only the frontend sends.
      if(!fields[13].empty() && setenv("SB_EDGE_TOKEN",fields[13].c_str(),1))_exit(125);
      // The runtime believes x-sb-http-protocol and the TLS headers (request.cf) only from a peer in this list.
      if(!own_state->trusted_text.empty() && setenv("SB_TRUSTED_PROXIES",own_state->trusted_text.c_str(),1))_exit(125);
      if(spec.storage>0 && setenv("SB_STORAGE_MAX_BYTES",std::to_string(spec.storage).c_str(),1))_exit(125);
      if(boundary.assets_view>=0 && setenv("SB_ASSETS_DIR",boundary.assets_dir,1))_exit(125);
      // Plan 018: the Durable Object settings the operator chose (`limits ID do-idle-ms|objects|do-wait-ms N`); unset keeps the runtime's defaults.
      if((spec.do_idle>=0 && setenv("SB_DO_IDLE_MS",std::to_string(spec.do_idle).c_str(),1)) || (spec.do_max>0 && setenv("SB_DO_MAX",std::to_string(spec.do_max).c_str(),1)) || (spec.do_wait>0 && setenv("SB_DO_WAIT_MS",std::to_string(spec.do_wait).c_str(),1)))_exit(125);
      // Storage S1: a scope captures every file of its kinds into the spool beside the state (a canary never owns storage, so it has none).
      if(!spec.capture.empty() && (setenv("SB_LTX_ENABLE","1",1) || (scoped?setenv("SB_LTX_SCOPE",scope_kinds(spec.capture.substr(6)).c_str(),1):setenv("SB_LTX_DATABASE",spec.capture.c_str(),1))))_exit(125);
      // Storage S1b: the `group` flag of a scope turns on group commit for this app (a WAL sync owed until one flush, SB_LTX_GROUP).
      if(scoped && scope_group(spec.capture.substr(6)) && setenv("SB_LTX_GROUP","1",1))_exit(125);
      // Storage S3: the `gate` flag makes the runtime count commits (SB_LTX_GATE) for an app on compatibility date 2026-11-20 or later.
      if(scoped && scope_flag(spec.capture.substr(6),"gate") && setenv("SB_LTX_GATE","1",1))_exit(125);
      // Storage S12: the baseline pass (every existing database snapshotted before the first captured open; then the marker, see Worker::baseline_note).
      // It runs under the owner lock, so only with it: a scope without the lock never gets a marker, and cloud's reseed then removes no live file of that app.
      if(scoped && owner=="1" && setenv("SB_LTX_BASELINE","1",1))_exit(125);
      // Storage S12: the capture epoch the marker names, and the pacing of the first pass (see capture_baseline_text).
      if(scoped && owner=="1"){
        std::string epoch="0",since="0",spread="0";
        if(!fields[15].empty()){const size_t a=fields[15].find(','),b=fields[15].find(',',a+1);epoch=fields[15].substr(0,a);since=fields[15].substr(a+1,b-a-1);spread=fields[15].substr(b+1);}
        if(setenv("SB_LTX_EPOCH",epoch.c_str(),1) || setenv("SB_LTX_BASELINE_AT",since.c_str(),1) || setenv("SB_LTX_BASELINE_SPREAD",spread.c_str(),1))_exit(125);
        // S12c: the pass runs inside a request, and this worker is killed when it spends the request CPU limit unanswered. The runtime
        // budgets the pass as a share of the app's cpu-ms (the spawn's last field: as of this spawn; a later `limits` reaches the pass with the next worker).
        if(setenv("SB_CPU_LIMIT_MS",std::to_string((long)(spec.cpu*1000+0.5)).c_str(),1))_exit(125);
      }
      if(spool_on && setenv("SB_LTX_ROOT",(state+".ltx").c_str(),1))_exit(125);
      if(!owner.empty() && (setenv("SB_OWNER_LOCK",owner.c_str(),1) || setenv("SB_OWNER_WAIT_MS","25000",1)))_exit(125);
      if(spool_on && sandbox()->child_spool(&boundary))_exit(125);
      if(!spec.secrets.empty() && !load_secrets(spec.secrets)){fprintf(stderr,"app %ld: bad secrets file\n",index);_exit(125);}
      // Under host memory pressure the kernel must pick a tenant, never the frontend or fork
      // server whose death takes every app with it. Raising one's own score needs no privilege.
      int adj=open("/proc/self/oom_score_adj",O_WRONLY|O_CLOEXEC);if(adj<0 || write(adj,"1000",4)!=4)_exit(125);close(adj);
      if(sandbox()->child_identity(&boundary))_exit(125);
      if(sandbox()->child_restrict(&boundary)){fprintf(stderr,"app %ld: OS boundary unavailable\n",index);_exit(125);}
      children.clear();_exit(worker(module.c_str(),4,fork_server_pid));
    }
    wipe.now();wipe_spec();scrub_dead_stack();  // the parent needs none of the tokens from here: the worker took its own copy in its fork
    close(socket);close(egress);if(log>=0)close(log);close(ready[1]);
    pollfd event{ready[0],POLLIN,0};char ok=0;
    const int wait=wait_ready(event,pid);
    bool loaded=wait>0 && read(ready[0],&ok,1)==1 && (ok&1);close(ready[0]);
    if(loaded)children.push_back(pid);else{int status=0;const bool gone=end_worker(pid,&status);fprintf(stderr,"app %ld initialization failed: status=%d wait=%d%s%s\n",index,gone?status:-1,wait,gone?"":" (worker still running)",gone && WIFEXITED(status) && WEXITSTATUS(status)==EXIT_NO_BASELINE?": capture is on for this app but its runtime has no baseline pass (storage S12, sb_baseline_v1): refused, the generation is below the capture floor":"");pid=-1;}
    uint32_t spawned[2]={(uint32_t)pid,loaded?(uint32_t)((unsigned char)ok>>1):0u};
    if(send(control,spawned,sizeof(spawned),MSG_NOSIGNAL)!=sizeof(spawned))shutdown_host(SIGTERM);
    reap_exited();
  }
}
// value >= 0 spawns app VALUE on SOCKET with EGRESS; value < 0 retires PID -value-1 (no sockets).
static bool send_control(int control,long value,int socket,int egress,const std::string& spec,int log){
  if(spec.size()>MAX_SPEC)return false;
  char ancillary[CMSG_SPACE(3*sizeof(int))]={};iovec io[2]={{&value,sizeof(value)},{(void*)spec.data(),spec.size()}};
  msghdr message{};message.msg_iov=io;message.msg_iovlen=spec.empty()?1:2;
  if(socket>=0){
    // A spawn passes two descriptors (requests, egress) and, in serve mode, a third: the write end of the worker's log pipe (S7); a data helper one (its socket).
    const size_t count=egress>=0?(log>=0?3:2):1;int fds[3]={socket,egress,log};
    message.msg_control=ancillary;message.msg_controllen=CMSG_SPACE(count*sizeof(int));
    auto* c=CMSG_FIRSTHDR(&message);c->cmsg_level=SOL_SOCKET;c->cmsg_type=SCM_RIGHTS;c->cmsg_len=CMSG_LEN(count*sizeof(int));memcpy(CMSG_DATA(c),fds,count*sizeof(int));
  }
  ssize_t n;do{n=sendmsg(control,&message,MSG_NOSIGNAL);}while(n<0 && errno==EINTR);
  return n==(ssize_t)(sizeof(value)+spec.size());
}
// Boot only, before the event loop: spawn and wait for the reply.
static pid_t dynamic_spawn(int control,long index,int socket,int egress,const std::string& spec,int log=-1){
  if(!send_control(control,index,socket,egress,spec,log))return -1;
  uint32_t message[2]={0,0};ssize_t received;do{received=recv(control,message,sizeof(message),0);}while(received<0 && errno==EINTR);
  pid_t pid;memcpy(&pid,message,sizeof(pid));spawn_features=message[1];
  return received==4 || received==8?pid:-1;
}
// Static assets (src/assets-serve.h): answer from the app's directory when the plan says so; false leaves the request to the worker. The file is opened under
// the directory without following a link, read in pieces as the socket takes them (the uWebSockets file-streaming pattern: the frontend owns the socket and
// its write queue, so sendfile(2) on the descriptor would step around both), and never wakes the app.
// Files held open for a slow client: a cap, so a crowd of them cannot use up the frontend's descriptors (the listeners, the workers' sockets and the admin socket need some too).
static int asset_files_open=0;static constexpr int MAX_ASSET_FILES=256;
struct AssetFile{int fd=-1;uint64_t first=0,length=0;bool aborted=false;~AssetFile(){if(fd>=0){close(fd);asset_files_open--;}}};
static void asset_pump(uWS::HttpResponse<false>* res,const std::shared_ptr<AssetFile>& file,bool& stalled){
  static constexpr size_t PIECE=256*1024;
  stalled=false;
  std::string piece;
  while(!file->aborted){
    const uintmax_t at=res->getWriteOffset();
    if(at>=file->length){res->end();return;}
    piece.resize((size_t)std::min<uintmax_t>(PIECE,file->length-at));
    const ssize_t got=pread(file->fd,piece.data(),piece.size(),(off_t)(file->first+at));
    if(got<=0){res->close();return;}  // the file shrank under us: the declared length cannot be met
    piece.resize((size_t)got);
    bool ok=false,done=false;
    res->cork([&](){auto r=res->tryEnd(piece,(uintmax_t)file->length);ok=r.first;done=r.second;});
    if(done)return;
    if(!ok){stalled=true;return;}
  }
}
static bool serve_asset(App* app,uWS::HttpResponse<false>* res,uWS::HttpRequest* req){
  if(app->assets_text!=app->spec.assets){
    app->assets_text=app->spec.assets;std::string why;
    if(!assetsrv::decode(app->assets_text,app->assets_conf,why)){app->assets_conf=assetsrv::Conf();app->assets_text.clear();return false;}
  }
  const assetsrv::Conf& conf=app->assets_conf;
  std::string target(req->getFullUrl()),query;
  if(const size_t q=target.find('?');q!=std::string::npos){query=target.substr(q+1);target.resize(q);}
  std::string method(req->getMethod());for(char& c:method)c=(char)toupper((unsigned char)c);
  const bool navigation=req->getHeader("sec-fetch-mode")=="navigate";
  const assetsrv::Plan plan=assetsrv::decide(conf,method,target,query,navigation,[&](const std::string& rel){return assetsrv::is_file_beneath(conf.dir,rel);});
  const bool head=method=="HEAD";
  switch(plan.kind){
    case assetsrv::Kind::Worker:return false;
    case assetsrv::Kind::NotFound:res->writeStatus("404 Not Found")->writeHeader("Content-Type","text/plain; charset=utf-8");if(head)res->endWithoutBody(10);else res->end("Not Found\n");return true;
    case assetsrv::Kind::MethodNotAllowed:res->writeStatus("405 Method Not Allowed")->writeHeader("Allow","GET, HEAD")->writeHeader("Content-Type","text/plain; charset=utf-8")->end("Method Not Allowed\n");return true;
    case assetsrv::Kind::Redirect:res->writeStatus("307 Temporary Redirect")->writeHeader("Location",plan.location)->writeHeader("Cache-Control","no-store")->end();return true;
    case assetsrv::Kind::File:break;
  }
  if(asset_files_open>=MAX_ASSET_FILES){res->writeStatus("503 Service Unavailable")->writeHeader("Retry-After","1")->end("too many files are being sent; retry");return true;}
  struct stat st;
  auto file=std::make_shared<AssetFile>();
  file->fd=assetsrv::open_beneath(conf.dir,plan.rel,st);
  if(file->fd>=0)asset_files_open++;
  if(file->fd<0){  // it went away between the plan and now
    if(conf.worker)return false;
    res->writeStatus("404 Not Found")->writeHeader("Content-Type","text/plain; charset=utf-8")->end("Not Found\n");return true;
  }
  const std::string etag=assetsrv::etag_of(st),type=assetsrv::content_type(plan.rel);
  const uint64_t size=(uint64_t)st.st_size;
  file->first=0;file->length=size;
  int status=plan.status;std::string_view reason=status==404?"404 Not Found":"200 OK";
  std::string range_header;
  if(status==200){
    if(auto inm=req->getHeader("if-none-match");!inm.empty() && assetsrv::none_match(std::string(inm),etag)){
      res->writeStatus("304 Not Modified")->writeHeader("ETag",etag)->writeHeader("Cache-Control","public, max-age=0, must-revalidate")->end();return true;
    }
    const std::string range(req->getHeader("range")),if_range(req->getHeader("if-range"));
    if(!range.empty() && (if_range.empty() || if_range==etag)){
      uint64_t a=0,b=0;
      const int r=assetsrv::parse_range(range,size,a,b);
      if(r==2){res->writeStatus("416 Range Not Satisfiable")->writeHeader("Content-Range","bytes */"+std::to_string(size))->writeHeader("ETag",etag)->end();return true;}
      if(r==1){status=206;reason="206 Partial Content";file->first=a;file->length=b-a+1;range_header="bytes "+std::to_string(a)+"-"+std::to_string(b)+"/"+std::to_string(size);}
    }
  }
  auto headers=[&](){
    res->writeStatus(reason)->writeHeader("Content-Type",type)->writeHeader("ETag",etag)->writeHeader("Cache-Control","public, max-age=0, must-revalidate")->writeHeader("Accept-Ranges","bytes");
    if(status==206)res->writeHeader("Content-Range",range_header);
  };
  if(head){res->cork([&](){headers();res->endWithoutBody(file->length);});return true;}
  if(file->length==0){res->cork([&](){headers();res->end();});return true;}
  res->onAborted([file](){file->aborted=true;});
  bool stalled=false;
  res->cork([&](){headers();});
  asset_pump(res,file,stalled);
  if(stalled)res->onWritable([file,res](uintmax_t){bool again=false;asset_pump(res,file,again);return !again;});
  return true;
}
int main(int argc,char** argv){
  signal(SIGPIPE,SIG_IGN);
  // Run as `sproutd` (a link to this executable): the open front door, src/sproutd-serve.h. It runs this same file as `native-host serve` for its daemon.
  {const char* name=argc>0 && argv[0]?strrchr(argv[0],'/'):nullptr;name=name?name+1:(argc>0?argv[0]:"");if(!strcmp(name,"sproutd"))return sproutd_cli::sproutd_main(argc,argv);}
  if(argc==3 && !strcmp(argv[1],"--worker"))return worker(argv[2]);
  // Plan 002: `native-host stage STATE ID MODULE ABI [SECRETS|-]` stores MODULE as a version of app ID tagged for ABI in STATE's
  // version store without a running daemon: it is how a daemon from before tags (which has no `deploy ... abi=`) gets its
  // next generation's modules staged. SECRETS defaults to the app's current secrets file (`-`: none).
  if(argc>=6 && argc<=7 && !strcmp(argv[1],"stage")){
    state_root=argv[2];const std::string id=argv[3],module=argv[4],abi=abi_normalize(argv[5]);
    if(!valid_app_id(id) || module.empty() || module[0]!='/' || abi.empty() || state_root.empty() || state_root[0]!='/'){fprintf(stderr,"usage: native-host stage /STATE ID /MODULE ABI [/SECRETS|-]\n");return 2;}
    std::string secrets;bool known=false;
    {Config saved;if(parse_config(state_root+"/.sproutd/apps",saved,true))if(const AppEntry* a=saved.find(id)){known=true;secrets=a->spec.secrets;}}
    if(!known){fprintf(stderr,"stage: %s is not an app of %s\n",id.c_str(),state_root.c_str());return 1;}
    if(argc==7)secrets=!strcmp(argv[6],"-")?"":argv[6];
    versions_keep=1000;  // the running daemon prunes at its next deploy; nothing here knows what is in use
    std::string error;const std::string vid=store_version(id,module,secrets,abi,{},error);
    if(vid.empty()){fprintf(stderr,"stage: %s\n",error.c_str());return 1;}
    printf("ok staged %s abi=%s\n",vid.c_str(),abi.c_str());return 0;
  }
  bool want_cgroup=false;const char* routes=nullptr;
  // `serve CONFIG [--handover-required] [--notify=PATH]`: the flags are plan 002b's (a swap's new daemon; systemd's notification socket, which
  // the first pass adds itself before the re-exec below, because that one runs with an empty environment).
  // `--isolation=full` is the isolation pin (src/isolation.h) as the first pass hands it to the re-exec'd one: SPROUTD_ISOLATION in the unit's environment,
  // which the empty environment of the second pass cannot read. Only the first pass adds it, so no unit or operator writes this flag.
  bool serve=argc>=3 && argc<=6 && !strcmp(argv[1],"serve");
  isolation::Pin flag_pin=isolation::Pin::Any;
  for(int i=3;serve && i<argc;i++){
    if(!strcmp(argv[i],"--handover-required"))handover_required=true;
    else if(!strncmp(argv[i],"--notify=",9) && argv[i][9])notify_path=argv[i]+9;
    else if(!strncmp(argv[i],"--isolation=",12) && isolation::parse_pin(argv[i]+12,flag_pin)){}
    else serve=false;
  }
  Config config;
  // S9: the second pass (the one that forks the fork server) reads the settings only; the app table is read after the fork server exists (load_config_apps below), so no worker
  // is ever forked from a process whose memory holds it. The first pass reads everything, to refuse a bad config before it execs.
  const bool settings_first=serve && final_pass();
  if(serve){if(!(settings_first?load_config_settings(argv[2],config,true):load_config(argv[2],config)))return 2;want_cgroup=config.cgroup;app_cpu_percent=config.app_cpu_max>=0?config.app_cpu_max:config.cgroup?DEFAULT_APP_CPU_PERCENT:0;}
  // What the provider is told of the config (src/sandbox-provider.h). The first call is its early check (both passes): today `disk-quota required`.
  // uid_base and the other values are final once the flags below are read, so the second call, in host_start, builds the config again.
  auto sandbox_config=[&](){
    SproutSandboxConfig c{};c.version=SPROUT_SANDBOX_VERSION;c.size=sizeof(c);c.host=sandbox_host();
    c.serve=serve?1:0;c.dynamic_template=0;c.final_pass=final_pass()?1:0;c.want_cgroup=want_cgroup?1:0;c.disk_quota=serve?config.disk_quota:0;
    c.uid_base=uid_base;c.ship_gid=ship_gid;c.app_cpu_percent=app_cpu_percent;c.max_apps=MAX_APPS;
    c.state_root=serve?config.state.c_str():"";c.assets_views=assets_views.c_str();
    c.rlimit_cpu_s=serve?config.rlimit_cpu:-1;c.rlimit_data_mb=serve?config.rlimit_data:-1;return c;
  };
  {const SproutSandboxConfig c=sandbox_config();if(const int refused=sandbox()->host_check(&c))return refused;}
  for(int i=5;!serve && i<argc;i++){
    char* rest;
    if(!strcmp(argv[i],"--cgroup"))want_cgroup=true;
    else if(!strncmp(argv[i],"--reap-ms=",10) && (reap_after=strtol(argv[i]+10,&rest,10)/1000.0)>0 && !*rest){}
    else if(!strncmp(argv[i],"--routes=",9))routes=argv[i]+9;
    else if(!strncmp(argv[i],"--uid-base=",11) && (uid_base=strtol(argv[i]+11,&rest,10))>0 && !*rest){}
    else if(!strncmp(argv[i],"--egress-allow=",15))egress_allow=argv[i]+15;
    else argc=0;
  }
  if(!serve && argc<5){fprintf(stderr,"usage: native-host serve CONFIG\n       native-host COUNT PORT MODULE_A MODULE_B [--cgroup] [--reap-ms=N] [--routes=FILE] [--uid-base=N] [--egress-allow=LIST]\n");return 2;}
  char* end;long count=serve?(long)app_specs.size():strtol(argv[1],&end,10);if((!serve && *end) || count<(serve?0:1) || count>MAX_APPS)return 2;
  const std::string runtime=serve?config.runtime:argv[3],mode=serve?"--dynamic-template":argv[4];
  // The frontend holds one socket per app; the default soft limit (1024) is below that.
  rlimit files{};if(getrlimit(RLIMIT_NOFILE,&files) || files.rlim_max<(rlim_t)count+64)return 2;  // (the second pass of serve checks again once the app table is read)
  files.rlim_cur=files.rlim_max;if(setrlimit(RLIMIT_NOFILE,&files))return 2;
  long port=serve?config.port:strtol(argv[2],&end,10);if((!serve && *end) || port<0 || port>65535)return 2;
  if(routes && !load_routes(routes,count)){fprintf(stderr,"bad routes file\n");return 2;}
  const bool dynamic_template=mode=="--dynamic-template";
  const bool fork_template=dynamic_template || mode=="--fork-template";
  const bool pack_exec=mode=="--pack-exec";
  const std::string template_module=dynamic_template?runtime+"/module-a.so":runtime;
  if(dynamic_template && !serve){
    // Benchmark layout: DIRECTORY/slot-N.so and secrets-N.env, state in ./native-state-N.
    char cwd[4096];if(!getcwd(cwd,sizeof(cwd)))return 125;
    for(long i=0;i<count;i++){
      std::string n=std::to_string(i);app_ids.emplace(n,i);
      app_specs.push_back({n,runtime+"/slot-"+n+".so",std::string(cwd)+"/native-state-"+n,runtime+"/secrets-"+n+".env"});
    }
  }
  uint32_t pack_apps=0;
  if(fork_template || pack_exec){
    // No app credentials, event loop, threads or storage handles in the template.
    const bool clean=environ && environ[0] && !strcmp(environ[0],"SB_TEMPLATE_CLEAN=1") && !environ[1];
    if(!clean){
      // A fresh exec also removes original environment bytes in user-mode emulators.
      char marker[]="SB_TEMPLATE_CLEAN=1";char* empty_env[]={marker,NULL};
      // The notification socket crosses the re-exec on the command line (it is a path, not a credential).
      std::string notify_flag,isolation_flag;std::vector<char*> next(argv,argv+argc);
      if(serve && notify_path.empty()){const char* env=getenv("NOTIFY_SOCKET");if(env && *env){notify_flag=std::string("--notify=")+env;next.push_back(notify_flag.data());}}
      // The isolation pin crosses the re-exec the same way. A value that is not `full` or `any` refuses the start: a typo must not read as no pin.
      if(serve && flag_pin==isolation::Pin::Any){
        const char* env=getenv("SPROUTD_ISOLATION");isolation::Pin pin;
        if(env && *env){
          if(!isolation::parse_pin(env,pin)){fprintf(stderr,"isolation: SPROUTD_ISOLATION must be full or any\n");return 2;}
          if(pin==isolation::Pin::Full){isolation_flag="--isolation=full";next.push_back(isolation_flag.data());}
        }
      }
      next.push_back(nullptr);
      execve("/proc/self/exe",next.data(),empty_env);return 126;
    }
    own_state->final_pass_seen=true;
    clear_worker_environment();
    auto count_entries=[](const char* path){int n=0;DIR* d=opendir(path);if(!d)return -1;while(auto* e=readdir(d))if(strcmp(e->d_name,".") && strcmp(e->d_name,".."))n++;closedir(d);return n;};
    if(count_entries("/proc/self/task")!=1)return 125;
    void* handle=dlopen(template_module.c_str(),RTLD_NOW|(dynamic_template?RTLD_GLOBAL:RTLD_LOCAL));
    if(!handle){fprintf(stderr,"template module: %s\n",dlerror());return 126;}
    auto get=(const SproutTemplateV1*(*)(void))dlsym(handle,"sprout_template_v1");
    const auto* api=get?get():nullptr;
    if(!api || api->version!=1 || api->size!=sizeof(*api) || !api->app_count || api->app_count>50)return 126;
    pack_apps=api->app_count;
    const int before=count_entries("/proc/self/fd");
    if(fork_template && (api->prepare() || count_entries("/proc/self/fd")!=before || count_entries("/proc/self/task")!=1)){
      fprintf(stderr,"template preparation violated clean boundary\n");return 126;
    }
  }
  int fork_control=-1;
  if(uid_base>=0 && (!dynamic_template || uid_base+MAX_APPS>INT32_MAX)){fprintf(stderr,"uids need --dynamic-template and a base below %ld\n",(long)(INT32_MAX-MAX_APPS));return 2;}
  if(reap_after>0 && !dynamic_template){fprintf(stderr,"--reap-ms needs --dynamic-template\n");return 2;}
  // The provider's host_start (src/sandbox-provider.h): it makes what workers are placed in (the delegated cgroup) and probes the facts, in the second
  // pass, while the daemon still holds its capabilities and before the fork server is forked (so the fork server and the frontend inherit what it kept).
  SproutSandboxFacts provided{};provided.version=SPROUT_SANDBOX_VERSION;provided.size=sizeof(provided);
  {SproutSandboxConfig c=sandbox_config();c.dynamic_template=dynamic_template?1:0;if(const int refused=sandbox()->host_start(&c,&provided))return refused;}
  cgroup_on=provided.cgroup!=0;
  // Design 041: the isolation pin. The facts are the provider's, never the config's; `isolation full` (or SPROUTD_ISOLATION=full) makes a host that
  // lacks any of them refuse to start, as `disk-quota required` does. A host with no provider that gives them can never reach `full`.
  const bool pinned=config.isolation==isolation::Pin::Full || flag_pin==isolation::Pin::Full;
  if(dynamic_template){
    isolation::Facts facts;
    facts.landlock_abi=provided.landlock_abi;facts.seccomp=provided.seccomp!=0;facts.cgroup=provided.cgroup!=0;facts.uid=provided.uid!=0;facts.quota=provided.quota!=0;facts.unconfined=provided.unconfined!=0;
    isolation_report=isolation::describe(facts);isolation_level=isolation::level(facts);
    if(!isolation::meets(facts,pinned?isolation::Pin::Full:isolation::Pin::Any)){
      fprintf(stderr,"isolation: pinned to full (isolation full, or SPROUTD_ISOLATION=full), and this host gives %s; refusing to start. Needs: uids with CAP_SETUID, CAP_SETGID and CAP_CHOWN, Landlock ABI 4 or more, seccomp, cgroup on in a delegated cgroup v2 scope, and disk quotas enforced on the state filesystem; see docs/operations.md, Isolation\n",isolation_report.c_str());
      return 2;
    }
    if(!startup_quiet)fprintf(stderr,"isolation: %s%s\n",isolation_report.c_str(),pinned?" (pinned to full)":"");
  }else if(pinned){fprintf(stderr,"isolation: pinned to full, and this mode starts no per-app workers; refusing to start\n");return 2;}
  {char e[40];snprintf(e,sizeof(e),"%llx-%x",(unsigned long long)epoch_ms(),(unsigned)getpid());stats_epoch=e;}
  stats_rev=(uint64_t)epoch_ms()*1000;  // revisions never go back across a restart, so a caller's `stats * SINCE` from the old daemon cannot hide the new one's apps
  if(dynamic_template){
    slot_tokens_on=true;if(!randomness_works())return 125;  // each slot makes its own pair at first use, in the frontend after the fork server exists, never here
    int pair[2];if(socketpair(AF_UNIX,SOCK_SEQPACKET|SOCK_CLOEXEC,0,pair))return 125;
    const pid_t frontend_pid=getpid();  // the fork server compares its parent with this, not with init (src/parent-guard.h)
    pid_t pid=fork();if(pid<0)return 125;
    if(!pid){close(pair[0]);dynamic_fork_server(pair[1],template_module,frontend_pid);_exit(125);}
    close(pair[1]);fork_control=pair[0];children.push_back(pid);
    // Only the fork server needs the uid capabilities; the frontend parses HTTP.
    if(!drop_capabilities()){fprintf(stderr,"cannot drop capabilities\n");shutdown_host(SIGTERM);}
  }
  if(settings_first){
    // S9: the app table, now that the fork server (and with it every future worker) is a process that never read it.
    if(!load_config_apps(argv[2],config,true)){for(pid_t pid:children)kill(pid,SIGTERM);return 2;}
    count=(long)app_specs.size();
    if(count>MAX_APPS || files.rlim_max<(rlim_t)count+64){fprintf(stderr,"config: too many apps for this host's open-file limit\n");for(pid_t pid:children)kill(pid,SIGTERM);return 2;}
  }
  signal(SIGTERM,shutdown_host);signal(SIGINT,shutdown_host);
  // D-4: serve drains on SIGTERM and re-reads its config on SIGHUP (from the timer below).
  if(serve){signal(SIGTERM,on_term);signal(SIGHUP,on_hup);signal(SIGUSR1,on_usr1);}
  std::vector<int> app_sockets;
  std::vector<pid_t> dynamic_pids;
  for(long i=0;i<count;i++){
    std::string module=(fork_template || pack_exec)?template_module:mode=="--directory"?runtime+"/"+std::to_string(i)+"/module.so":argv[3+i%2];
    int pair[2];if(socketpair(AF_UNIX,SOCK_STREAM|SOCK_CLOEXEC,0,pair))return 1;
    // D-4: a free slot (an app removed before the restart) and, with `boot lazy`, every app
    // start without a worker.
    if(serve && (app_specs[(size_t)i].id.empty() || boot_lazy)){close(pair[0]);close(pair[1]);app_sockets.push_back(-1);dynamic_pids.push_back(-1);continue;}
    if(dynamic_template){
      int log=-1,egress=open_egress(app_specs[(size_t)i].id,&log);if(egress<0)shutdown_host(SIGTERM);
      pid_t pid=dynamic_spawn(fork_control,i,pair[1],egress,encode(app_specs[(size_t)i],i),log);close(pair[1]);close(egress);if(log>=0)close(log);
      if(pid<0){close(pair[0]);shutdown_host(SIGTERM);}app_sockets.push_back(pair[0]);dynamic_pids.push_back(pid);continue;
    }
    const pid_t parent_pid=getpid();
    pid_t pid=fork();if(pid<0)return 1;
    if(!pid){
      close(pair[0]);if(dup2(pair[1],3)<0)_exit(125);if(pair[1]!=3)close(pair[1]);fcntl(3,F_SETFD,0);
      if(!close_worker_fds(4))_exit(125);
      char cwd[4096];if(!getcwd(cwd,sizeof(cwd)))_exit(125);
      std::string state=std::string(cwd)+"/native-state-"+std::to_string(i);
      if(mkdir(state.c_str(),0700) && errno!=EEXIST)_exit(125);
      std::string data="SB_DATA_DIR="+state;
      std::string selected="SB_APP_INDEX="+std::to_string(pack_apps?i%pack_apps:0);
      std::string token="SB_TENANT_TOKEN=tenant-"+std::to_string(i);
      char egress[]="SB_EGRESS_ALLOW=127.0.0.1";char* env[]={egress,data.data(),selected.data(),token.data(),NULL};
      int null=open("/dev/null",O_RDONLY);if(null<0 || dup2(null,0)<0)_exit(125);if(null>3)close(null);
      if(fork_template){
        clear_worker_environment();
        if(setenv("SB_EGRESS_ALLOW","127.0.0.1",1) || setenv("SB_DATA_DIR",state.c_str(),1) || setenv("SB_APP_INDEX",std::to_string(i%pack_apps).c_str(),1) || setenv("SB_TENANT_TOKEN",("tenant-"+std::to_string(i)).c_str(),1))_exit(125);
        if(dynamic_template && setenv("SB_APP_MODULE",(runtime+"/slot-"+std::to_string(i)+".so").c_str(),1))_exit(125);
        children.clear();_exit(worker(module.c_str(),-1,parent_pid));
      }
      char* args[]={argv[0],(char*)"--worker",module.data(),NULL};execve("/proc/self/exe",args,env);_exit(126);
    }
    children.push_back(pid);close(pair[1]);app_sockets.push_back(pair[0]);
  }
  // Fork every child before the frontend creates any event-loop resources.
  for(size_t i=0;i<app_sockets.size();i++){
    auto app=std::make_unique<App>();app->index=(long)i;if(dynamic_template)app->spec=app_specs[i];
    if(serve && app_specs[i].id.empty())app->dead=app->removed=true;
    else if(serve && dynamic_pids[i]<0)app->asleep=true;
    else if(dynamic_template)app->use(dynamic_pids[i],app_sockets[i]);else app->attach(app_sockets[i]);
    if(serve && !app->removed){
      // What the last run knew: suspension, crons, and (lazy) that queued work may be due.
      const AppEntry& e=boot_entries[i];app->suspended=e.suspended;app->crons=e.crons;app->local=e.local;
      if(app->asleep && app->local)app->due_by(epoch_ms());
    }
    apps.push_back(std::move(app));
  }
  if(dynamic_template){control_channel.attach(fork_control);restartable=true;}
  if(serve){
    for(auto& app:apps)if(app->suspended && !app->asleep)app->sleep();
    // P3: a split from before the restart; its canary starts asleep, on its first request.
    for(size_t i=0;i<boot_entries.size() && i<apps.size();i++){
      const AppEntry& e=boot_entries[i];App* app=apps[i].get();
      if(e.split.empty() || app->removed || access(version_module(app->spec.id,e.split).c_str(),R_OK))continue;
      if(app->split_refused()){fprintf(stderr,"app %s: dropped its saved split: the app owns storage and split needs routing (storage stage 2)\n",app->spec.id.c_str());state_dirty=true;continue;}
      start_canary(app,e.split,e.split_percent,false,nullptr);
    }
    save_applied_config();state_dirty=true;
  }
  egress_loop=true;for(auto& [fd,id]:boot_egress)attach_egress(fd,id);boot_egress.clear();
  log_loop=true;for(auto& [fd,state]:boot_logs)attach_log(fd,state);boot_logs.clear();
  // Workers never see this environment; the frontend's policy check reads it.
  if(!egress_allow.empty())setenv("SB_EGRESS_ALLOW",egress_allow.c_str(),1);else unsetenv("SB_EGRESS_ALLOW");
  // Before open_admin takes the path from the running daemon: its listening sockets, if it has them.
  if(serve && !admin_path.empty()){
    long taken=take_over_listeners(admin_path,port);
    if(taken>0){
      port=taken;took_listeners=true;
      // Plan 002b: the running daemon (this one's parent in the unit's cgroup, or the unit's earlier main process) is draining and this one holds its
      // sockets: say so to systemd at once, so that the old daemon's exit is not the unit's.
      sd_notify("MAINPID="+std::to_string(getpid())+"\n");
    }else if(handover_required){
      // A swap's new daemon must not bind a socket of its own beside a daemon it failed to take over from (two daemons would share the port).
      fprintf(stderr,"handover: required, and the running daemon did not pass its sockets; not starting\n");
      for(pid_t pid:children)kill(pid,SIGTERM);
      _exit(3);
    }
  }
  if(!admin_path.empty() && !open_admin(admin_path))return 125;
  auto* deadline=us_create_timer((us_loop_t*)uWS::Loop::get(),0,sizeof(void*));auto* list=&apps;memcpy(us_timer_ext(deadline),&list,sizeof(list));
  // B22: crons run at each UTC minute the timer sees; one it missed (the daemon was down
  // or stalled) is not replayed, as on workerd.
  static long cron_minute=(long)(epoch_ms()/60000);
  us_timer_set(deadline,[](us_timer_t* timer){
    std::vector<std::unique_ptr<App>>* list;memcpy(&list,us_timer_ext(timer),sizeof(list));
    if(long minute=(long)(epoch_ms()/60000);restartable && !draining && minute!=cron_minute){cron_minute=minute;for(auto& app:*list)app->run_crons(minute);}
    StoreGate::get().tick();
    if(copies_state->tune.app_max>1 && host_memory_tick() && copies_state->memory>=copies_state->tune.memory_shed)shed_one_copy(*list);
    for(auto& app:*list)app->check();
    {  // Plan 019: at most 32 cgroup reads per tick, from where the last tick stopped, so a host full of awake apps spreads the cost instead of spiking it.
      static size_t from=0;int budget=32;const size_t n=list->size();size_t i=0;
      for(;cgroup_on && i<n && budget>0;i++){App* a=(*list)[(from+i)%n].get();if(a->sample_due()){a->sample();budget--;}}
      if(n)from=(from+i)%n;
    }
    Retiring::check(App::BACKGROUND_GRACE);Egress::collect();LogPipe::tick();
    if(!service_tickets.empty()){const double t=now(CLOCK_MONOTONIC);for(auto it=service_tickets.begin();it!=service_tickets.end();)it=it->second.expires<t?service_tickets.erase(it):std::next(it);}
    if(reload_requests){reload_requests=0;if(!draining)reload_config();}
    if(term_requests && !draining){
      // The delay: /ready is 503 already (term_requests), the listeners stay open.
      if(term_at==0){term_at=now(CLOCK_MONOTONIC);if(shutdown_delay>0)fprintf(stderr,"stopping: serving %.1f s more before the drain (a second SIGTERM drains at once)\n",shutdown_delay);}
      if(drain_now || now(CLOCK_MONOTONIC)>=term_at+shutdown_delay){sd_notify("STOPPING=1\nSTATUS=draining\n");start_drain();}
    }
    if(draining && (drained() || now(CLOCK_MONOTONIC)>drain_deadline))shutdown_host(SIGTERM);
    // A3: an app's egress counters moved on a connect thread: the app's `stats` revision moves too, so `stats * SINCE` reports it.
    if(egresslimit::dirty.exchange(false))for(auto& [id,m]:egress_meters)if(m->changed.exchange(false)){auto it=app_ids.find(id);if(it!=app_ids.end())apps[(size_t)it->second]->touch();}
    if(state_dirty){state_dirty=false;save_state();}
  },100,100);
  uWS::App frontend;frontend_app=&frontend;
  // Every HTTP request, and (B19) every WebSocket upgrade, which reaches the app as a request
  // too: ws_context is the uWS context to upgrade into once the app answers 101.
  // SERVICE_ONLY: the request came in on the service context (S3), a connection the host made for a worker's service call: no host routing, a valid ticket on every request.
  auto http=[&](uWS::HttpResponse<false>* res,uWS::HttpRequest* req,us_socket_context_t* ws_context,bool service_only){
    std::string path(req->getFullUrl());size_t slash=path.find('/',1);std::string id=path.substr(1,slash==std::string::npos?path.size()-1:slash-1);
    if(!service_only && dynamic_template && !serve && path=="/__spike/redeploy/0" && req->getMethod()=="post"){
      auto busy=[](App* app){return app->busy();};
      if(busy(apps[0].get())){res->writeStatus("409 Conflict")->end("app busy");return;}
      int pair[2];if(socketpair(AF_UNIX,SOCK_STREAM|SOCK_CLOEXEC,0,pair)){res->writeStatus("503 Service Unavailable")->end();return;}
      auto aborted=std::make_shared<bool>(false);res->onAborted([aborted](){*aborted=true;});
      App* app=apps[0].get();int mine=pair[0];
      int egress=open_egress(app->spec.id);if(egress<0){close(pair[0]);close(pair[1]);res->writeStatus("503 Service Unavailable")->end();return;}
      control_channel.push({0,pair[1],egress,encode(app->spec,0),[app,mine,res,aborted,busy](pid_t pid){
        if(pid<0){close(mine);if(!*aborted)res->writeStatus("422 Unprocessable Entity")->end("app rejected; previous worker retained");return;}
        // Traffic may have arrived while the new worker loaded; keep the old one then.
        if(busy(app)){close(mine);retire_async(pid);if(!*aborted)res->writeStatus("409 Conflict")->end("app busy");return;}
        app->adopt(pid,mine);if(!*aborted)res->end("replaced");
      }});
      return;
    }
    // S3: a request on the service context goes to its ticket's callee and nowhere else. A ticket is good once; a request without one, or with one that is unknown, spent
    // or expired, is refused and the connection closed, never routed by its Host. The public listener never honours a ticket (the edge does not send one): a request that
    // carries the header is refused there, and no ticket is spent by it.
    ServiceCall call;bool service=false;std::string service_url;
    if(!service_only && !req->getHeader("x-sb-svc-ticket").empty()){res->writeStatus("403 Forbidden")->end("service call refused: unknown or expired ticket");return;}
    if(service_only){
      auto given=req->getHeader("x-sb-svc-ticket");
      auto found=given.empty()?service_tickets.end():service_tickets.find(std::string(given));
      const bool good=found!=service_tickets.end() && found->second.expires>=now(CLOCK_MONOTONIC);
      if(good)call=found->second;
      if(found!=service_tickets.end())service_tickets.erase(found);
      if(!good){res->writeStatus("403 Forbidden")->end("service call refused: unknown or expired ticket",true);return;}
      service=true;
      // The URL the caller passed, which the callee sees as its request's URL; the caller chooses it, as in Workers.
      std::string u(req->getHeader("x-sb-url"));bool clean=u.size()<=8192 && (!u.compare(0,7,"http://") || !u.compare(0,8,"https://"));
      for(unsigned char c:u)if(c<=32 || c>=127)clean=false;
      if(clean)service_url=u;
    }
    std::string host_header(req->getHeader("host"));
    if(service){
      // The Host the caller's HTTP client wrote names no app; the callee sees its caller's URL host.
      size_t from=service_url.find("://");from=from==std::string::npos?0:from+3;
      host_header=service_url.empty()?"localhost":service_url.substr(from,service_url.find_first_of("/?#",from)-from);
    }
    std::string hostname=host_header.substr(0,host_header[0]=='['?host_header.find(']')+1:host_header.find(':'));
    std::transform(hostname.begin(),hostname.end(),hostname.begin(),[](unsigned char c){return (char)tolower(c);});
    // An app's own port (src/app-ports.h): the connection's local port first, then the hostname. A port that is neither the main listener's nor an app's is a keep-alive connection
    // that outlived a closed app port: it is answered and closed, never routed by its Host. Nothing is read on a daemon that has opened no app port.
    long port_index=-1;
    if(!service && app_ports_seen){
      const long local=us_socket_local_port(0,(us_socket_t*)res);
      auto hit=port_routes.find(local);
      if(hit!=port_routes.end())port_index=hit->second;
      else if(local>0 && local!=main_listen_port){res->writeStatus("404 Not Found")->end("app not found",true);return;}
    }
    auto route=(service || port_index>=0)?host_routes.end():find_route(host_routes,hostname,path);long index;std::string rest;  // longest route-key prefix, then the bare host; the app gets the full URL
    if(service){
      auto named=app_ids.find(call.callee);
      if(named==app_ids.end() || apps[(size_t)named->second]->removed){res->writeStatus("502 Bad Gateway")->end("service callee is not deployed");return;}
      index=named->second;rest=path;
    }
    else if(port_index>=0){index=port_index;rest=path;}
    else if(route!=host_routes.end()){index=route->second;rest=path;}
    else if(ready_path && path=="/ready" && (req->getMethod()=="get" || req->getMethod()=="head")){
      // Load balancer probes carry an IP or no app's name as Host: this answers there, never for a host an app owns.
      const bool up=!term_requests && !draining;
      res->writeStatus(up?"200 OK":"503 Service Unavailable")->writeHeader("Content-Type","text/plain")->writeHeader("Cache-Control","no-store");
      if(req->getMethod()=="head")res->endWithoutBody(up?3:9,!up);else res->end(up?"ok\n":"draining\n",!up);
      return;
    }
    else{
      auto named=dynamic_template?app_ids.find(id):app_ids.end();char* tail;
      if(dynamic_template){if(!path_routing || named==app_ids.end()){res->writeStatus("404 Not Found")->end("app not found");return;}index=named->second;}
      else{index=strtol(id.c_str(),&tail,10);if(id.empty() || *tail || index<0 || index>=count){res->writeStatus("404 Not Found")->end("app not found");return;}}
      rest=slash==std::string::npos?"/":path.substr(slash);
    }
    // Static assets: the open daemon has no edge, so the frontend answers from the app's directory before the worker sees the request.
    if(!service && !ws_context && sandbox_open_selected){auto* target=apps[(size_t)index].get();if(!target->removed && !target->spec.assets.empty() && serve_asset(target,res,req))return;}
    auto pending=std::make_shared<Request>();pending->response=res;
    if(ws_context){pending->upgrade=true;pending->ws_key=std::string(req->getHeader("sec-websocket-key"));pending->ws_context=ws_context;}
    // A peer named by `trusted-proxies` (the Cloud edge on this host) vouches for the client's own connection: a TLS version header means the URL was https, as on Cloudflare.
    bool tls=false;
    if(!service && !own_state->trusted.empty() && !req->getHeader("x-sb-tls-version").empty()){auto peer=res->getRemoteAddress();tls=egresslimit::in_nets(own_state->trusted,(const unsigned char*)peer.data(),(int)peer.size());}
    std::string method(req->getMethod()),url=std::string(tls?"https://":"http://")+host_header+rest;
    std::transform(method.begin(),method.end(),method.begin(),[](unsigned char c){return (char)toupper(c);});
    std::vector<std::pair<std::string,std::string>> headers;
    // x-sb-trigger and x-sb-token come only from the frontend's own triggers (B22), and the headers of
    // a service call (x-sb-binding-call, x-sb-edge-token, x-sb-url, x-sb-rpc) only from a ticket's request.
    auto own=[](std::string_view key){return key=="x-sb-remote-addr" || key=="x-sb-trigger" || key=="x-sb-token" || key=="x-sb-binding-call" || key=="x-sb-edge-token" || key=="x-sb-url" || key=="x-sb-rpc" || key=="x-sb-svc-ticket";};
    if(service){
      // Whatever else the caller marked x-sb-* is its own business: none of it travels (it could pass for the proxy's).
      for(auto [key,value]:*req)if(key!="host" && key.compare(0,5,"x-sb-"))headers.emplace_back(key,value);
      headers.emplace_back("host",host_header);
      if(!service_url.empty())headers.emplace_back("x-sb-url",service_url);
      if(auto rpc=req->getHeader("x-sb-rpc");!rpc.empty() && rpc.size()<=256)headers.emplace_back("x-sb-rpc",std::string(rpc));
      headers.emplace_back("x-sb-binding-call","1");headers.emplace_back("x-sb-edge-token",slot_tokens(index).edge);  // the callee's own: only that app's worker holds it
    }else{
      for(auto [key,value]:*req)if(!own(key))headers.emplace_back(key,value);
      headers.emplace_back("x-sb-remote-addr",res->getRemoteAddressAsText());
    }
    if(headers.size()>128){res->writeStatus("431 Request Header Fields Too Large")->end();return;}
    auto body=std::make_shared<std::string>();auto* app=apps[(size_t)index].get();
    // P3 split: Cloudflare-Workers-Version-Key pins a client to one side; otherwise at random.
    if(app->canary){
      std::string key(req->getHeader("cloudflare-workers-version-key"));uint64_t h;
      if(key.empty())h=split_random();else{h=1469598103934665603ull;for(unsigned char c:key){h^=c;h*=1099511628211ull;}}
      if((double)(h%10000)<app->split_percent*100){app=app->canary;index=app->index;}
    }
    pending->head=method=="HEAD";
    pending->app=index;pending->started=now(CLOCK_MONOTONIC);
    if(want_events(index)){pending->traced=true;pending->method=method;pending->url=url;}
    auto length=req->getHeader("content-length");
    const bool has_body=!((length.empty() || length=="0") && req->getHeader("transfer-encoding").empty());
    pending->retriable=copies_state->tune.app_max>1 && !ws_context && appcopies::retriable(method,has_body);  // design 048: run again once if its copy crashed
    auto head=[pending,method,url,headers](std::string_view content,bool streamed){
      field(pending->packet,view(method));field(pending->packet,view(url));field(pending->packet,{content.data(),content.size()});number(pending->packet,(uint32_t)headers.size());
      for(auto& h:headers){field(pending->packet,view(h.first));field(pending->packet,view(h.second));}
      number(pending->packet,streamed?1:0);
    };
    // B19: an app whose runtime streams request bodies (from compatibility date 2026-10-27)
    // gets the request as soon as its headers are in, and the body as it arrives.
    // An R2 transfer ticket's body (/__sb/r2/transfer/BUCKET/TOKEN) is streamed to a runtime that serves it, whatever the
    // app's compatibility date: up to BODY_STREAM_MAX of an upload goes into the object a window at a time.
    const bool transfer=!rest.compare(0,18,"/__sb/r2/transfer/") && (app->features&SPROUT_FEATURE_R2_TRANSFER);
    if(has_body && ((app->features&SPROUT_FEATURE_REQUEST_BODIES) || transfer)){
      char* end=nullptr;const unsigned long long declared=length.empty()?0:strtoull(std::string(length).c_str(),&end,10);
      if(declared>BODY_STREAM_MAX){if(pending->app>=0)request_done(*pending,413,"unavailable");res->writeStatus("413 Payload Too Large")->end("request body too large");return;}
      pending->body_hold.take(app->incoming);pending->streamed=true;
      // The worker that has the request (a copy, design 048) is told; `app` keeps the count of bodies still arriving.
      res->onAborted([pending,app](){
        App* worker=pending->holder?pending->holder:app;
        if(pending->app>=0)request_done(*pending,0,"canceled");
        pending->aborted=true;worker->fail_body(pending);
        release_body(*pending);
        if(pending->stream)worker->abort_stream(pending->stream);
      });
      head({},true);app->submit(pending);
      if(!pending->queued){pending->discard=true;release_body(*pending);}  // refused at once (rate limit, queue full, restarting): answered already
      res->onData([pending,app](std::string_view chunk,bool last){
        if(pending->body_done)return;  // the rest of a body the response already finished, or after the client left: nothing reads it
        if(last)release_body(*pending);
        (pending->holder?pending->holder:app)->body_data(pending,chunk,last);
      });
      return;
    }
    pending->body_hold.take(app->incoming);
    res->onAborted([pending,app](){if(pending->app>=0)request_done(*pending,0,"canceled");pending->aborted=true;release_body(*pending);if(pending->stream)(pending->holder?pending->holder:app)->abort_stream(pending->stream);});
    auto data=[pending,body,head,app](std::string_view chunk,bool last){
      if(pending->aborted)return;
      if(body->size()+chunk.size()>1024*1024){pending->aborted=true;release_body(*pending);pending->response->writeStatus("413 Payload Too Large")->end();return;}
      body->append(chunk);
      if(last){release_body(*pending);head(*body,false);app->submit(pending);}
    };
    if(!has_body)data({},true);
    else res->onData(data);
  };
  // B19: WebSockets. maxBackpressure 0: uWS must never drop a message on its own (a slow
  // client is cut off in App::receive instead); no compression (built without zlib).
  frontend.ws<WsData>("/*",{
    .maxPayloadLength=(unsigned)WS_MAX_MESSAGE,.idleTimeout=120,.maxBackpressure=0,
    .upgrade=[&](auto* res,auto* req,auto* context){http(res,req,context,false);},
    .open=[](WebSocket* ws){auto* d=ws->getUserData();if(d->app)d->app->sockets[d->id]=ws;},
    .message=[](WebSocket* ws,std::string_view message,uWS::OpCode op){auto* d=ws->getUserData();if(d->app)d->app->ws_message(ws,message,op);},
    .close=[](WebSocket* ws,int code,std::string_view reason){auto* d=ws->getUserData();if(d->app)d->app->ws_closed(ws,code,reason);},
  });
  // `listen ADDRESS` binds that address (and loopback beside it: the host's own checks use it); without it, 127.0.0.1 and ::1 as ever.
  const std::string first_address=listen_address.empty()?"127.0.0.1":listen_address;
  // S3: the second HTTP context. It is never bound to a port: the only connections it ever has are the socket pairs a worker's service call was given (Egress::service_ask).
  uWS::App service_frontend;
  service_frontend.any("/*",[&](auto* res,auto* req){http(res,req,nullptr,true);});
  own_state->adopt_service=[&service_frontend](int fd){service_frontend.adoptSocket(fd);return true;};
  // A second daemon on this port must not start beside the first: uSockets binds an explicit port with SO_REUSEPORT, so without this
  // check the kernel would split new connections between the two and a leftover serve would keep answering with its old build. The
  // restart handover is the one meant overlap: inherited listeners skip the probe (src/listen-probe.h).
  if(port>0 && inherited_listeners.empty()){
    for(const std::string& address:listen_addresses(true))if(listenprobe::probe(address,port)==listenprobe::PortState::Taken){
      fprintf(stderr,"frontend: %s:%ld is already in use (another sproutd serve, or another program, holds the port); not starting: stop it, or give this one another port with --listen\n",address.c_str(),port);
      for(pid_t pid:children)kill(pid,SIGTERM);
      _exit(3);
    }
  }
  frontend.any("/*",[&](auto* res,auto* req){http(res,req,nullptr,false);}).listen(first_address,(int)port,[&](auto* socket){
    if(!socket){fprintf(stderr,"frontend bind failed (%s:%ld)\n",first_address.c_str(),port);shutdown_host(SIGTERM);}
    listeners.push_back((us_listen_socket_t*)socket);listener_hosts.push_back(first_address);
    int bound=us_socket_local_port(0,(us_socket_t*)socket);main_listen_port=bound;
    if(listen_address.empty()){
      // Same port on ::1 for localhost names; IPv6 may be off, which is not fatal.
      frontend.listen("::1",bound,[](auto* v6){if(!v6)fprintf(stderr,"frontend: no ::1 listener\n");else{listeners.push_back((us_listen_socket_t*)v6);listener_hosts.push_back("::1");}});
    }else if(first_address!="127.0.0.1" && first_address!="0.0.0.0"){
      const bool dual=first_address=="::";  // a dual-stack wildcard may already hold 127.0.0.1: then the second bind fails, which is fine
      frontend.listen("127.0.0.1",bound,[dual](auto* v4){if(v4){listeners.push_back((us_listen_socket_t*)v4);listener_hosts.push_back("127.0.0.1");}else if(!dual){fprintf(stderr,"frontend: no 127.0.0.1 listener\n");shutdown_host(SIGTERM);}});
    }
    // Each app's own port, in id order, now that the main port is known (a clash with it is refused). One that cannot be had does not stop the daemon.
    for(auto& [id,app_port]:boot_ports)apply_app_port(id,app_port);
    if(serve && !daemon_abi.empty() && !write_atomic(state_root+"/.sproutd/abi",daemon_abi+"\n"))fprintf(stderr,"abi: cannot record %s in %s/.sproutd/abi\n",daemon_abi.c_str(),state_root.c_str());
    if(serve)sd_notify("READY=1\nMAINPID="+std::to_string(getpid())+"\nSTATUS=serving "+std::to_string(count)+" apps on port "+std::to_string(bound)+(daemon_abi.empty()?"":", abi "+daemon_abi)+"\n");
    printf("{\"port\":%d,\"apps\":%ld,\"backend\":\"native-host-process-abi\",\"sandbox\":%s,\"reapMs\":%.0f%s%s,\"listen\":\"%s\"}\n",bound,count,dynamic_template?(sandbox_open_selected?"\"rlimit\"":cgroup_on?"\"landlock+cgroup\"":"\"landlock\""):"false",reap_after*1000,daemon_abi.empty()?"":(",\"abi\":\""+daemon_abi+"\"").c_str(),isolation_level.empty()?"":(",\"isolation\":\""+isolation_level+"\"").c_str(),listen_address.empty()?"127.0.0.1,::1":listen_address.c_str());fflush(stdout);
  }).run();
  shutdown_host(SIGTERM);return 0;
}
