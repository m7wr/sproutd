// sproutd worker bridge on Porffor alpha 21 (src/a21/, built by build/a21/build-native-host.ts). The
// alpha 19 bridge (src/native-host-bridge.c) drove the native-fetch renderer's C entry points,
// which alpha 20 removed; this one drives the dispatch shim (build/a21/prelude-dispatch.js) through
// rooted function values and porf_call_dynamic, and defines over alpha 21's layouts the helpers the
// prelude's inline C still calls by their alpha 19 names (build/a21/prelude-preamble.js declares them).
// The host-facing half (SproutModuleV1, streams, request bodies, WebSockets, notes) is the alpha 19
// bridge's, unchanged.
#include "native-host-abi.h"
#include "porf.h"
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <signal.h>
#include <unistd.h>
// The quiet collection (full GC; free pages and the heap tail go back to the OS) runs only
// once the worker has had no request, timer or I/O for SB_QUIET_IDLE_MS (#32). Run on every
// 500 ms tick, it fired between requests under steady load, so each request faulted back in
// the pages the previous tick returned (about 7 faults and 10% req/s at the density gate).
#ifndef SB_QUIET_IDLE_MS
#define SB_QUIET_IDLE_MS 2000
#endif
// Collecting after every reply costs a whole-heap pass per request (41% of a 20-row D1 feed's worker CPU),
// while the standalone binary collects every 8th reply and once quiet for about 50 ms (sproutboat-packages #193).
// The same here: after SB_GC_EVERY replies, and otherwise once the worker has been quiet for SB_GC_QUIET_MS (the
// 500 ms tick below checks). The full pass that returns pages to the OS still waits for SB_QUIET_IDLE_MS.
// The alpha 19 bridge also collected when the allocation debt passed SB_GC_DEBT; alpha 21 has no such counter, so
// nothing here bounds the heap between those points. Alpha 21's collector paces itself by allocation (a nursery
// of up to 32 MiB, and twice what is live while requests keep their data) and knows nothing of the app's memory
// limit: a burst of 1 MiB request bodies at the default 32 MiB gets the worker OOM-killed (test/memory-burst-smoke.ts,
// plan 001). Collecting from this bridge does not fix that, because the garbage appears inside one JS turn, between
// the points where the bridge runs, so the limit goes to the collector instead: init() below hands it
// 75% of SB_MEMORY_LIMIT (porf_gc_set_limit), and the nursery and budget stay under what that leaves above what is live. A full
// collection from this bridge when the heap nears the limit (heap extent over 50% or 88% of it, at most every 100 ms, after each reply,
// body chunk and stream write) was measured on top of that and left out: oom_kill 0 with and without it, the same peaks, 40 to 50% lower
// req/s on the memory-burst smoke.
// 32, not 8: at 3,000 req/s offered the challenge app is served 2,997 against 2,684
// at 8, with the same 8 requests in flight (so what an async app can observe is unchanged: when a collection runs is
// not visible to JS), because each pass scans the whole heap.
#ifndef SB_GC_EVERY
#define SB_GC_EVERY 32
#endif
#ifndef SB_GC_QUIET_MS
#define SB_GC_QUIET_MS 50
#endif
static int garbage;  // replies since the last collection
// Work since the last quiet collection: a reply, a timer, finished I/O (the quiet collection is
// not repeated for a worker that stayed idle).
static int since_quiet;
static struct timespec last_activity;
static int quiet_for(long long ms) {
  struct timespec now;clock_gettime(CLOCK_MONOTONIC,&now);
  return (now.tv_sec-last_activity.tv_sec)*1000000000LL+now.tv_nsec-last_activity.tv_nsec>=ms*1000000LL;
}
#ifdef SPROUT_COMPACT_IDLE
static int dirty=1;
static void activity(void) { clock_gettime(CLOCK_MONOTONIC,&last_activity);dirty=1; }
static int quiet_due(void) { return dirty && quiet_for(500); }
#else
static void activity(void) { clock_gettime(CLOCK_MONOTONIC,&last_activity); }
static int quiet_due(void) { return quiet_for(SB_QUIET_IDLE_MS); }
#endif
// The generated entry points (porf_main.c of the app module, the prelude unit of the shared runtime).
extern void p_main__main(void);
extern void sb_data_init(void);
extern jsval sb_dispatch_fn, sb_fire_timer_fn, sb_drain_fn;
extern int sb_async_enable(void);
extern void sb_async_drain(void);
extern void porf_gc_quiet(void);
// Every entry from the host anchors the conservative stack scan at its own frame (the collector
// scans from the current stack pointer up to porf_c_stack_top); nested entries keep the outer one.
#define SB_ENTER volatile int sb_anchor=0;void* sb_prev_top=porf_c_stack_top;if(!sb_prev_top)porf_c_stack_top=(void*)&sb_anchor;
#define SB_LEAVE porf_c_stack_top=sb_prev_top;
static void drain(void) { jsbits none[1]={0}; (void)porf_call_dynamic(sb_drain_fn,JV_UNDEFINED,JV_UNDEFINED,0,none); }
static void fire_js(uint32_t id) { jsbits argv[1]={porf_pack(porf_box_num((f64)id))}; (void)porf_call_dynamic(sb_fire_timer_fn,JV_UNDEFINED,JV_UNDEFINED,1,argv); }
// --- compat: the prelude's inline C over alpha 21's layouts (the alpha 19 render.js definitions, re-homed) ---
u32 porf_native_fetch_alloc(u32 bytes, u32 type) { return porf_alloc(bytes, type); }
u32 porf_native_fetch_alloc_bytestring(const char* input, size_t len) { return (u32)porf_jv_val(porf_bstr_of(input, (u32)len)); }
int porf_native_fetch_read_raw_bytes(jsval value, const char** out_buf, size_t* out_len) {
  if (value.type != 195) return -1;
  const u32 ptr = (u32)value.val;
  *out_buf = (const char*)(MEM + ptr + 4);
  *out_len = (size_t)*(u32*)(MEM + ptr);
  return 0;
}
int porf_native_fetch_read_value(jsval value, const char** out_buf, size_t* out_len, char** out_owned) {
  if (!out_buf || !out_len || !out_owned) return -1;
  *out_buf = NULL; *out_len = 0; *out_owned = NULL;
  if (value.type == 195) {
    // units are Latin-1 code points, not UTF-8 bytes: encode them (sproutboat #172)
    const u32 ptr = (u32)value.val;
    const size_t len = (size_t)*(u32*)(MEM + ptr);
    const unsigned char* units = (const unsigned char*)(MEM + ptr + 4);
    char* utf8 = (char*)malloc(len * 2 + 1);
    if (!utf8) return -1;
    size_t n = 0;
    for (size_t i = 0; i < len; i++) {
      unsigned char c = units[i];
      if (c < 0x80) utf8[n++] = (char)c;
      else { utf8[n++] = (char)(0xc0 | (c >> 6)); utf8[n++] = (char)(0x80 | (c & 0x3f)); }
    }
    *out_buf = utf8; *out_len = n; *out_owned = utf8;
    return 0;
  }
  if (value.type == 67) {
    const u32 ptr = (u32)value.val;
    const size_t len = (size_t)*(u32*)(MEM + ptr);
    const u16* chars = (const u16*)(MEM + ptr + 4);
    char* utf8 = (char*)malloc(len * 3 + 1);
    if (!utf8) return -1;
    size_t n = 0;
    for (size_t i = 0; i < len; i++) {
      u32 c = chars[i];
      if (c >= 0xd800 && c < 0xdc00 && i + 1 < len && (chars[i + 1] & 0xfc00) == 0xdc00) { c = 0x10000 + ((c - 0xd800) << 10) + (chars[i + 1] - 0xdc00); i++; }
      else if (c >= 0xd800 && c < 0xe000) c = 0xfffd;
      if (c < 0x80) utf8[n++] = (char)c;
      else if (c < 0x800) { utf8[n++] = (char)(0xc0 | (c >> 6)); utf8[n++] = (char)(0x80 | (c & 0x3f)); }
      else if (c < 0x10000) { utf8[n++] = (char)(0xe0 | (c >> 12)); utf8[n++] = (char)(0x80 | ((c >> 6) & 0x3f)); utf8[n++] = (char)(0x80 | (c & 0x3f)); }
      else { utf8[n++] = (char)(0xf0 | (c >> 18)); utf8[n++] = (char)(0x80 | ((c >> 12) & 0x3f)); utf8[n++] = (char)(0x80 | ((c >> 6) & 0x3f)); utf8[n++] = (char)(0x80 | (c & 0x3f)); }
    }
    *out_buf = utf8; *out_len = n; *out_owned = utf8;
    return 0;
  }
  if (value.type == 1) {
    char* text = (char*)malloc(32);
    if (!text) return -1;
    int n = snprintf(text, 32, "%.17g", value.val);
    *out_buf = text; *out_len = n > 0 ? (size_t)n : 0; *out_owned = text;
    return 0;
  }
  return -1;
}
// A Latin-1 narrowing (one byte per code unit) of a string or bytestring, malloc'd.
static char* narrow(jsval value, size_t* len) {
  const u32 ptr = (u32)value.val;
  const u32 n = *(u32*)(MEM + ptr);
  char* out = (char*)malloc(n + 1);
  if (!out) abort();
  if (value.type == 195) memcpy(out, MEM + ptr + 4, n);
  else for (u32 i = 0; i < n; i++) out[i] = (char)(((const u16*)(MEM + ptr + 4))[i] & 0xff);
  *len = n;
  return out;
}
// Per-request CPU (porf_cpu_begin, read_ms, end): the toolchain's cpu stamp pass defines them in the runtime unit.
static SproutHostV1 host;
// Requests dispatched and not yet answered: several run at once when they wait on
// I/O (B18). The async fd wakes the host when an outbound request finishes.
static int inflight, async_fd=-1;
typedef struct { SproutReply reply; void* context; uint32_t body; } Pending;
static void body_replied(uint32_t id);
static jsval bytes(SproutBytes input) { return porf_bstr_of(input.data,(u32)input.length); }
static int equal(SproutBytes a,const char* b) { return a.length==strlen(b) && !memcmp(a.data,b,a.length); }
// The shim's response parts (build/a21/prelude-dispatch.js __sbComplete): status, a name\0value\0 head
// and a body that is a string to send as UTF-8 (kind 0), a Latin-1 string whose characters are the
// bytes (kind 1, x-sb-raw-body) or a Uint8Array (kind 2). Reply borrows data only until it returns.
static void finish(Pending* p, int status, const char* head, size_t head_len, const char* body_data, size_t body_len) {
  size_t n=0;
  for(size_t i=0;i<head_len;i++)if(!head[i])n++;
  n/=2;
  if(n>1024)abort();
  SproutHeader* headers=calloc(n?n:1,sizeof(*headers));
  if(!headers)abort();
  size_t used=0,at=0;
  while(at<head_len && used<n) {
    const char* name=head+at; size_t nl=strlen(name); at+=nl+1;
    const char* value=head+at; size_t vl=strlen(value); at+=vl+1;
    headers[used].name=(SproutBytes){name,nl};headers[used].value=(SproutBytes){value,vl};used++;
  }
  p->reply(p->context,status,headers,used,(SproutBytes){body_data,body_len});
  free(headers);
  if(p->body)body_replied(p->body);
  free(p);inflight--;
  // Design 02: a worker serving several requests at once does not collect after every reply (each pass
  // scans the whole heap while the others are still running). Neither does one serving them in turn:
  // see SB_GC_EVERY. The tick (quiet) collects what is left once the worker goes quiet.
  if(++garbage>=SB_GC_EVERY){garbage=0;porf_gc_collect(1);}
  since_quiet=1;activity();
}
void sb_response_complete_js(f64 pending,f64 status,jsval head,jsval body,f64 kind) {
  SB_ENTER
  Pending* p=(Pending*)(uintptr_t)pending;
  size_t head_len=0,body_len=0;
  char* head_text=narrow(head,&head_len);
  char* owned=NULL;const char* body_data=NULL;
  const int k=(int)kind;
  if(k==2){
    // a Uint8Array (alpha 22 layout: [length, dataPtr, byteOffset, fixedLength]; dataPtr is the buffer
    // object + 4 + byteOffset, and the buffer object is [byteLength, flags, bytes]). The length is the
    // view's own: the buffer's second word is its flags (0x7fffffff), which this read used to take for
    // the length, so every Uint8Array or ArrayBuffer body was sent as 2 GiB. A length-tracking view
    // stores -1 for its length: the bytes then run to the end of the buffer.
    const u32 view=(u32)body.val;const u32 data=*(u32*)(MEM+view+4),offset=*(u32*)(MEM+view+8);
    u32 length=*(u32*)(MEM+view);
    if(length==0xffffffffu)length=*(u32*)(MEM+(data-4-offset))-offset;
    body_data=(const char*)(MEM+data+4);body_len=(size_t)length;
  } else if(k==1){owned=narrow(body,&body_len);body_data=owned;}
  else{if(porf_native_fetch_read_value(body,&body_data,&body_len,&owned)!=0){body_data="";body_len=0;}}
  finish(p,(int)status,head_text,head_len,body_data,body_len);
  free(owned);free(head_text);
  SB_LEAVE
}
// B19: these override the runtime's weak fallbacks (-Bsymbolic binds the prelude's calls
// here), so a ReadableStream body streams through the worker instead of being buffered.
static uint32_t stream_next;
int sb_stream_supported(void) { return host.stream_write && host.stream_end; }
unsigned int sb_stream_open(void) { if(!++stream_next)stream_next=1;return stream_next; }
// Flow control of a streamed response: the frontend credits the bytes the client's connection has taken (a
// body frame of kind 4 for the stream), and the prelude's pump reads no more of its source while more than
// its window is unacknowledged (sb_stream_pending), parking a timer (sb_stream_wait) that a credit, or the
// client going away (kind 5), fires. A client slower than the app is waited for, not buffered for and not cut off.
typedef struct Flow { uint32_t id,waiter; size_t unacked; struct Flow* next; } Flow;
static Flow* flows;
static Flow* flow_find(uint32_t id,int make) {
  for(Flow* f=flows;f;f=f->next)if(f->id==id)return f;
  if(!make)return NULL;
  Flow* f=calloc(1,sizeof(*f));if(!f)abort();f->id=id;f->next=flows;flows=f;return f;
}
static void flow_forget(uint32_t id) {
  for(Flow** at=&flows;*at;at=&(*at)->next)if((*at)->id==id){Flow* f=*at;*at=f->next;free(f);return;}
}
int sb_stream_write(unsigned int id,const char* data,size_t length) {
  int result=host.stream_write(host.context,id,(SproutBytes){data,length});
  if(result==0)flow_find(id,1)->unacked+=length;
  activity();return result;
}
void sb_stream_end(unsigned int id) { flow_forget(id);host.stream_end(host.context,id);activity(); }
size_t sb_stream_pending(unsigned int id) { Flow* f=flow_find(id,0);return f?f->unacked:0; }
void sb_stream_wait(unsigned int id,unsigned int timer) { Flow* f=flow_find(id,1);f->waiter=timer; }
// A timer the prelude parked (setTimeout with the longest delay) to be woken by the host:
// clear the host's timer and run its callback now.
static void wake_timer(uint32_t timer) {
  host.timer_clear(host.context,timer);fire_js(timer);activity();
}
// The prelude's inline C fires and clears its parked timers by these alpha 19 names.
void porf_native_fetch_fire_timer(uint32_t id) { SB_ENTER fire_js(id); SB_LEAVE }
void porf_native_fetch_timer_clear(uint32_t id) { host.timer_clear(host.context,id); }
// The preamble's timers (build/a21/prelude-preamble.js) ask the host for their wakeups.
void sb_timer_start(uint32_t id,int delay,int repeat) { host.timer_start(host.context,id,delay,repeat); }
void sb_timer_clear(uint32_t id) { host.timer_clear(host.context,id); }
// B19: streamed request bodies. These override the runtime's weak sb_reqbody_* fallbacks
// (the toolchain's request-streaming.ts defines the same hooks for the standalone server, and
// the prelude drives them the same way from compatibility date 2026-10-27). The frontend
// sends a body in frames after its request; each waits here until request.body reads it.
// What the app takes is credited back, so at most the frontend's window (1 MiB) waits here.
// A body the app closed (or answered without reading) is forgotten at once: the frontend sends nothing more for it once it has the
// closed credit (a frame already on its way finds no body and is dropped), so one kept until its end frame was kept for the worker's
// life. A read still parked on it (the prelude's pull, waiting on a host timer) is woken from the host loop: its timer is re-armed to
// fire in 1 ms, never fired here, since a close comes from inside JavaScript (a pipe that cancels the body). Before 2026-12-07 a body
// canceled with a read parked was forgotten without waking it, and that timer (a timerfd) and its closure stayed for the worker's life,
// one per request: a streaming-JSON worker died at its 1,024 descriptors.
typedef struct Body { uint32_t id,waiter; char* buf; size_t len,off,cap; int ended,failed,read; struct Body* next; } Body;
static Body* bodies;
static uint32_t body_current;
static int bodies_on;
static Body* body_find(uint32_t id) { for(Body* b=bodies;b;b=b->next)if(b->id==id)return b;return NULL; }
static void body_forget(uint32_t id) {
  for(Body** at=&bodies;*at;at=&(*at)->next)if((*at)->id==id){
    Body* b=*at;*at=b->next;
    if(b->waiter)host.timer_start(host.context,b->waiter,1,0);
    free(b->buf);free(b);return;
  }
}
// The app reads no more of body ID: the frontend is told (it discards the rest) and the body is forgotten.
static void body_close(uint32_t id) { host.body_credit(host.context,id,0,1);body_forget(id); }
static void body_drop(Body* b) { free(b->buf);b->buf=NULL;b->len=b->off=b->cap=0; }
static void body_wake(Body* b) { if(b->waiter){uint32_t t=b->waiter;b->waiter=0;wake_timer(t);} }
int sb_reqbody_enable(void) { bodies_on=host.body_credit!=NULL;return bodies_on; }
unsigned int sb_reqbody_take_current(void) { uint32_t id=body_current;body_current=0;return id; }
long long sb_reqbody_poll(unsigned int id) {
  Body* b=body_find(id);if(!b)return -2;
  b->read=1;
  if(b->len>b->off)return (long long)(b->len-b->off);
  if(b->failed)return -2;
  return b->ended?-1:0;
}
size_t sb_reqbody_take(unsigned int id,char* out,size_t cap) {
  Body* b=body_find(id);if(!b)return 0;
  size_t n=b->len-b->off;if(n>cap)n=cap;
  memcpy(out,b->buf+b->off,n);b->off+=n;
  if(b->off==b->len)b->off=b->len=0;
  if(n)host.body_credit(host.context,id,n,0);
  return n;
}
void sb_reqbody_wait(unsigned int id,unsigned int timer) { Body* b=body_find(id);if(b)b->waiter=timer; }
void sb_reqbody_close(unsigned int id) { if(body_find(id))body_close(id); }
// The handler has answered: a body nothing has read never will be (as the standalone shim does).
static void body_replied(uint32_t id) {
  Body* b=body_find(id);if(!b || b->read)return;
  body_close(id);
}
static void wake_timer(uint32_t timer);
// Kind 4 (the stream's bytes the client took, 4 bytes little-endian) and 5 (the client went away): wake the pump
// once what is unacknowledged is back under half its window, or at once when the client is gone.
static void stream_event(uint32_t id,int kind,SproutBytes data) {
  Flow* f=flow_find(id,0);if(!f)return;
  if(kind==5)f->unacked=0;
  else{uint32_t n=0;if(data.length>=4)memcpy(&n,data.data,4);f->unacked=n>=f->unacked?0:f->unacked-n;}
  if(f->waiter && f->unacked<=(512u<<10)){uint32_t t=f->waiter;f->waiter=0;wake_timer(t);}
}
static void body_event(uint32_t id,int kind,SproutBytes data) {
  SB_ENTER
  if(kind==4 || kind==5){stream_event(id,kind,data);SB_LEAVE return;}  if(kind==3){
    if(!body_find(id)){Body* b=calloc(1,sizeof(*b));if(!b)abort();b->id=id;b->next=bodies;bodies=b;}
    body_current=id;SB_LEAVE return;
  }
  Body* b=body_find(id);if(!b){SB_LEAVE return;}
  if(kind==0 && !b->failed && data.length){
    if(b->len+data.length>b->cap){
      if(b->off){memmove(b->buf,b->buf+b->off,b->len-b->off);b->len-=b->off;b->off=0;}
      if(b->len+data.length>b->cap){size_t cap=b->cap?b->cap:65536;while(cap<b->len+data.length)cap*=2;char* grown=realloc(b->buf,cap);if(!grown)abort();b->buf=grown;b->cap=cap;}
    }
    memcpy(b->buf+b->len,data.data,data.length);b->len+=data.length;
  }
  else if(kind==1)b->ended=1;
  else if(kind==2){b->failed=1;body_drop(b);}
  body_wake(b);
  SB_LEAVE
}
// B19: WebSockets. The prelude's sb_ws_hook (set at init) opens a socket for the client end
// of a 101 response and sends on it; what the client sends waits here as events, which the
// prelude polls and takes after the host fires its parked timer.
typedef struct WsEvent { int kind; uint32_t code; char* data; size_t length; struct WsEvent* next; } WsEvent;
// Hibernation (compatibility date 2026-11-01): a hibernatable socket outlives the worker. A
// restarted worker is told which ones are still open (WS kind 7), each starting unclaimed;
// the prelude claims one by restoring its Durable Object ('l'), or is woken for it ('R' parks
// the timer, 'N' takes the next id with events) when the first event arrives for an unclaimed
// one.
typedef struct Ws { uint32_t id,waiter; WsEvent *head,*tail; struct Ws* next; int claimed,queued; } Ws;
static uint32_t restore_timer;
// Plan 018, Durable Object eviction. The prelude parks its sweep timer here with a deadline (op 'D': id is the delay in ms, cap the JS
// timer id); the quiet tick fires it once the deadline has passed, before the quiet collection, so what an eviction frees goes back
// to the OS in the same quiet period. The host does not count it as work, so an app whose objects are all evicted is still reaped.
// The deadline is exported (sb_do_sweep_due_ns, CLOCK_MONOTONIC ns, 0 when no sweep is parked) and every change to it is followed by a
// host.timer_clear call (the parked timer's id), so the host reads it there and arms one alarm for the deadline: a worker that
// hosts objects can then slow its quiet tick like any other and still evict on time. A host that does not read it keeps the fast tick.
static uint32_t sweep_timer;
long long sb_do_sweep_due_ns;
static uint32_t* restore_ids;static size_t restore_n,restore_cap;
static Ws* sockets;
static uint32_t ws_next;
extern long long (*sb_ws_hook)(int, unsigned int, const char*, size_t, char*, size_t);
static Ws* ws_find(uint32_t id) { for(Ws* w=sockets;w;w=w->next)if(w->id==id)return w;return NULL; }
static void ws_forget(uint32_t id) {
  for(Ws** at=&sockets;*at;at=&(*at)->next)if((*at)->id==id){
    Ws* w=*at;*at=w->next;
    while(w->head){WsEvent* e=w->head;w->head=e->next;free(e->data);free(e);}
    free(w);return;
  }
}
static uint32_t ws_random(void) {
  static uint64_t state;
  if(!state){struct timespec t;clock_gettime(CLOCK_REALTIME,&t);state=((uint64_t)t.tv_nsec<<20)^(uint64_t)t.tv_sec^((uint64_t)getpid()<<32)^0x9E3779B97F4A7C15ull;}
  state^=state<<13;state^=state>>7;state^=state<<17;
  return (uint32_t)(state>>16)&0x7fffffffu;
}
static long long ws_hook(int op,unsigned int id,const char* data,size_t length,char* out,size_t cap) {
  if(op=='o'){
    if(!host.ws_send)return 0;
    // Random ids: a worker restarted for a hibernated socket must not hand out one that
    // socket (or any other the frontend still holds) has.
    do{ws_next=ws_random();}while(!ws_next || ws_find(ws_next));
    Ws* w=calloc(1,sizeof(*w));if(!w)abort();w->id=ws_next;w->claimed=1;w->next=sockets;sockets=w;return w->id;
  }
  if(op=='H')return host.ws_send?1:0;
  // 'U': this host takes hibernatable sockets back (op 'g'), so an object holding only such sockets may be evicted.
  if(op=='U')return host.ws_send?1:0;
  if(op=='D'){struct timespec t;clock_gettime(CLOCK_MONOTONIC,&t);sb_do_sweep_due_ns=t.tv_sec*1000000000LL+t.tv_nsec+(long long)id*1000000LL;sweep_timer=(uint32_t)cap;host.timer_clear(host.context,sweep_timer);return 0;}
  // A parked timer waits for the host and is not work: it is dropped from the host's timers (the
  // JS timer stays, and wake_timer fires it), so an idle app with only parked sockets is idle.
  if(op=='R'){restore_timer=(uint32_t)cap;host.timer_clear(host.context,restore_timer);return 0;}
  if(op=='N'){
    if(!restore_n)return 0;
    uint32_t next=restore_ids[0];memmove(restore_ids,restore_ids+1,(--restore_n)*sizeof(*restore_ids));
    Ws* q=ws_find(next);if(!q)return 0;
    q->queued=0;q->claimed=1;return next;
  }
  Ws* w=ws_find(id);
  switch(op){
    // 'h': this socket is hibernatable. 'a': its auto-response (request NUL response; empty clears).
    // 'l': 1 when the frontend still holds the socket (and the prelude now owns it).
    case 'h': return w?host.ws_send(host.context,id,4,0,(SproutBytes){NULL,0}):-1;
    case 'a': return w?host.ws_send(host.context,id,6,0,(SproutBytes){data,length}):-1;
    case 'l': if(!w)return 0;w->claimed=1;return 1;
    // 'g' (give back): the prelude evicted the object that held this socket. It is unclaimed again and its queued events are kept; with
    // events waiting it goes on the restore list at once and the restore loop is woken by the host (never from inside this call: the
    // eviction that called it is one synchronous turn, and the loop constructs objects).
    case 'g': {
      if(!w)return 0;
      w->claimed=0;w->waiter=0;
      if(w->head && !w->queued){
        if(restore_n==restore_cap){restore_cap=restore_cap?restore_cap*2:16;restore_ids=realloc(restore_ids,restore_cap*sizeof(*restore_ids));if(!restore_ids)abort();}
        restore_ids[restore_n++]=id;w->queued=1;
      }
      if(restore_n && restore_timer){uint32_t t=restore_timer;restore_timer=0;host.timer_start(host.context,t,1,0);}
      return 1;
    }
    case 't': case 'b': return w?host.ws_send(host.context,id,op=='t'?0:1,0,(SproutBytes){data,length}):-1;
    case 'c': return w?host.ws_send(host.context,id,2,(uint32_t)cap,(SproutBytes){data,length}):-1;
    case 'p':
      if(!out || !cap)return -1;out[0]=0;
      if(w && w->head)snprintf(out,cap,"%d %zu %u",w->head->kind,w->head->length,w->head->code);
      return 0;
    case 'i': {
      if(!w || !w->head)return -1;
      WsEvent* e=w->head;w->head=e->next;if(!w->head)w->tail=NULL;
      size_t n=e->length<cap?e->length:cap;if(n)memcpy(out,e->data,n);
      free(e->data);free(e);return (long long)n;
    }
    case 'k': if(w && host.ws_ack)host.ws_ack(host.context,id,cap);return 0;
    case 'w': if(w)w->waiter=(uint32_t)cap;return 0;
    case 'z': if(w){w->waiter=(uint32_t)cap;host.timer_clear(host.context,w->waiter);}return 0;  // 'w', work-free
    case 'r': ws_forget(id);return 0;
  }
  return -1;
}
static void ws_event_(uint32_t id,int kind,uint32_t code,SproutBytes data);
static void ws_event(uint32_t id,int kind,uint32_t code,SproutBytes data) {
  // Anchored: a message can wake the prelude's parked timer and run JS (a 3 MiB message collects).
  SB_ENTER
  ws_event_(id,kind,code,data);
  SB_LEAVE
}
static void ws_event_(uint32_t id,int kind,uint32_t code,SproutBytes data) {
  if(kind==7){
    // The sockets the frontend holds for this app (decimal ids, space separated): all unclaimed.
    size_t at=0;
    while(at<data.length){
      while(at<data.length && data.data[at]==' ')at++;
      uint32_t v=0;int got=0;while(at<data.length && data.data[at]>='0' && data.data[at]<='9'){v=v*10+(uint32_t)(data.data[at]-'0');at++;got=1;}
      if(got && v && !ws_find(v)){Ws* w=calloc(1,sizeof(*w));if(!w)abort();w->id=v;w->next=sockets;sockets=w;}
    }
    return;
  }
  Ws* w=ws_find(id);if(!w)return;
  WsEvent* e=calloc(1,sizeof(*e));if(!e)abort();
  e->kind=kind;e->code=code;e->length=data.length;
  if(data.length){e->data=malloc(data.length);if(!e->data)abort();memcpy(e->data,data.data,data.length);}
  if(w->tail)w->tail->next=e;else w->head=e;w->tail=e;
  if(w->waiter){uint32_t t=w->waiter;w->waiter=0;wake_timer(t);}
  else if(!w->claimed && !w->queued){
    // An event for a socket nothing here owns yet: wake the prelude's restore loop.
    if(restore_n==restore_cap){restore_cap=restore_cap?restore_cap*2:16;restore_ids=realloc(restore_ids,restore_cap*sizeof(*restore_ids));if(!restore_ids)abort();}
    restore_ids[restore_n++]=id;w->queued=1;
    if(restore_timer){uint32_t t=restore_timer;restore_timer=0;wake_timer(t);}
  }
}
// SPROUT_FEATURE_R2_TRANSFER: this worker's runtime serves /__sb/r2/transfer/... itself, reading a PUT's body as it
// arrives whatever the app's compatibility date (the frontend streams that path's body to it).
static uint32_t features(void) { return (bodies_on?SPROUT_FEATURE_REQUEST_BODIES:0)|(host.ws_send?SPROUT_FEATURE_WEBSOCKETS:0)|(host.body_credit && host.stream_write?SPROUT_FEATURE_R2_TRANSFER:0); }
// B22: the prelude's notes to the host (__sbHostNote). The runtime defines this hook, null
// in standalone and platform builds; init points it here, so only sproutd's workers take notes.
extern void (*sb_host_note_hook)(const char*, size_t);
static void host_note(const char* text,size_t length) { if(host.note)host.note(host.context,(SproutBytes){text,length}); }
// The runtime is initialized once, in the fork template: the host's serve mode prepares module-a.so
// through sprout_template_v1 before it forks workers. The shared template of
// build/a21/prepare-dynamic-template.ts defines sprout_template_v1 in porf_main.c (module-a.so,
// found first by the host's dlsym), marks sb_template_ready and sets sb_worker_init_hook, which
// loads the app module named by SB_APP_MODULE in the worker. Without a shared template (the flat
// M2 layout) the weak definition below prepares the runtime with the app compiled in.
int sb_template_ready;
void (*sb_worker_init_hook)(void);
static int sb_flat_prepare(void) {
  if(sb_template_ready)return -1;
  static char* argv[]={(char*)"/sproutd/native-host",(char*)"/sproutd/app.js",NULL};
  porf_init(2,argv);sb_data_init();
  volatile int anchor=0;porf_c_stack_top=(void*)&anchor;
  p_main__main();
  porf_c_stack_top=NULL;
  if(porf_promise_job_len)return -1;
  sb_template_ready=1;return 0;
}
__attribute__((weak)) const SproutTemplateV1* sprout_template_v1(void) { static const SproutTemplateV1 api={1,sizeof(api),1,sb_flat_prepare};return &api; }
static int init(const SproutHostV1* hooks) {
  if(!hooks || hooks->version!=1 || hooks->size!=sizeof(*hooks) || !hooks->timer_start || !hooks->timer_clear || host.version)return -1;
  host=*hooks;sb_host_note_hook=host_note;if(host.ws_send)sb_ws_hook=ws_hook;
  // sproutboat #165: unbuffered handler console output, routed to stderr (the app's log)
  signal(SIGPIPE,SIG_IGN);dup2(2,1);setvbuf(stdout,NULL,_IONBF,0);
  if(!sb_template_ready){if(sb_flat_prepare())return -1;}
  // Plan 001 step B: the worker knows its cgroup limit (the host sets SB_MEMORY_LIMIT to the app memory.max in bytes), and the
  // collector must too: 75% for the JS heap, the rest for the C stack, SQLite caches, request bodies in flight and this bridge.
  // The template is prepared without it (no limit, Porffor pacing); each forked worker sets it here, once. The limit is the
  // collector's (toolchain porf_gc_set_limit, porf.h): a check from this bridge was measured and left out, see the comment above SB_GC_EVERY.
  {const char* limit=getenv("SB_MEMORY_LIMIT");if(limit && *limit){char* end=NULL;unsigned long long bytes=strtoull(limit,&end,10);if(end && !*end && bytes)porf_gc_set_limit(bytes/4*3);}}
  if(sb_worker_init_hook){SB_ENTER sb_worker_init_hook(); SB_LEAVE}
  if(sb_dispatch_fn.type==0){fprintf(stderr,"dispatch shim not registered\n");return -1;}
  async_fd=sb_async_enable();activity();return 0;
}
static int dispatch(const SproutRequest* request,SproutReply reply,void* context) {
  if(!host.version || !request || !reply || request->header_count>1024 || request->body.length>1024*1024){
    // A streamed body announced just before this call belongs to a request that never runs: the next one must not take it.
    body_current=0;return -1;
  }
  SB_ENTER
  inflight++;Pending* p=calloc(1,sizeof(*p));if(!p)abort();p->reply=reply;p->context=context;
  // A streamed body (body_event kind 3 just before this) belongs to this request. It is the request's before the handler runs: a
  // handler that answers at once (no await) has its reply, finish() and free(p) inside the call below, and finish() must see it then.
  // Until 2026-12-07 it was set after the call, on a Pending already freed, so a body such a handler never read was never closed: its
  // frames kept arriving into a 64 KiB buffer each, which no one freed, until RLIMIT_DATA failed a realloc and the worker aborted
  // (an app that answered before reading its body: 503 "app restarting", host log "IPC peer exited").
  const uint32_t streamed=body_current;p->body=streamed;
  // The headers as one name\0value\0 blob; the shim splits it into the flat Headers._entries list.
  size_t head_len=0;
  for(size_t i=0;i<request->header_count;i++)head_len+=request->headers[i].name.length+request->headers[i].value.length+2;
  char* head=malloc(head_len?head_len:1);if(!head)abort();
  size_t at=0;
  for(size_t i=0;i<request->header_count;i++){
    memcpy(head+at,request->headers[i].name.data,request->headers[i].name.length);at+=request->headers[i].name.length;head[at++]=0;
    memcpy(head+at,request->headers[i].value.data,request->headers[i].value.length);at+=request->headers[i].value.length;head[at++]=0;
  }
  jsval method=bytes(request->method),url=bytes(request->url),h=porf_bstr_of(head,(u32)head_len),body=bytes(request->body);
  free(head);
  jsbits argv[5]={porf_pack(porf_box_num((f64)(uintptr_t)p)),porf_pack(method),porf_pack(url),porf_pack(h),porf_pack(body)};
  (void)porf_call_dynamic(sb_dispatch_fn,JV_UNDEFINED,JV_UNDEFINED,5,argv);
  // P may be freed by now (see above). The prelude takes the body as it builds the Request; one it did not take is not read.
  if(streamed && body_current==streamed){body_current=0;if(body_find(streamed))body_close(streamed);}
  SB_LEAVE
  return 0;
}
static void fire(uint32_t id) { SB_ENTER fire_js(id);since_quiet=1;activity(); SB_LEAVE }
static void quiet(void) {
  SB_ENTER
  // The Durable Object sweep (plan 018) first: the memory an eviction frees is collected below, in the same quiet period. A JS timer, like
  // any other: it fires with requests in flight too (a worker that always has a request open must still evict its idle objects).
  if(sweep_timer){
    struct timespec t;clock_gettime(CLOCK_MONOTONIC,&t);
    if(t.tv_sec*1000000000LL+t.tv_nsec>=sb_do_sweep_due_ns){uint32_t id=sweep_timer;sweep_timer=0;sb_do_sweep_due_ns=0;host.timer_clear(host.context,id);fire_js(id);since_quiet=1;}
  }
  if(garbage && !inflight && quiet_for(SB_GC_QUIET_MS)){garbage=0;porf_gc_collect(1);}
  // The full collection that gives free pages back (toolchain porf_gc_quiet: alpha 21's idle
  // collection on demand) once the worker has been quiet for SB_QUIET_IDLE_MS.
  if(!inflight && since_quiet && quiet_due()){
    since_quiet=0;porf_gc_quiet();
#ifdef SPROUT_COMPACT_IDLE
    dirty=0;
#endif
  }
  SB_LEAVE
}
static int io_fd(void) { return async_fd; }
static void io_ready(void) { SB_ENTER sb_async_drain();drain();since_quiet=1;activity(); SB_LEAVE }
const SproutModuleV1* sprout_module_v1(void) {
  static const SproutModuleV1 api={1,sizeof(api),init,dispatch,fire,quiet,io_fd,io_ready,features,body_event,ws_event};return &api;
}
