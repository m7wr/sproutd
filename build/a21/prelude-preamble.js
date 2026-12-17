// sproutd on Porffor alpha 21: the preamble base.ts puts before the runtime prelude (inputs/shared-prelude.js). It supplies
// what the alpha 19 C patches gave the prelude and alpha 21's node runtime does not: the alpha 19 native-fetch helper names
// (defined in src/a21/native-host-bridge.c), the async-context alias, host-driven timers and the rejection report. The web classes follow it.
// oxlint-disable-next-line no-unused-expressions -- Porffor.c`...` is inline C the compiler consumes.
Porffor.c`
#include <stddef.h>
#include <stdint.h>
// sproutd alpha 21 compat (src/a21/native-host-bridge.c): the prelude's inline C was written against
// alpha 19's native-fetch helpers; the same names are kept over alpha 21's string and array layouts.
// (// comments only here: alpha 21's declaration splitter takes a block comment at a statement's start for the statement.)
u32 porf_native_fetch_alloc(u32 bytes, u32 type);
u32 porf_native_fetch_alloc_bytestring(const char* input, size_t len);
int porf_native_fetch_read_value(jsval value, const char** out_buf, size_t* out_len, char** out_owned);
int porf_native_fetch_read_raw_bytes(jsval value, const char** out_buf, size_t* out_len);
void porf_native_fetch_fire_timer(u32 id);
void porf_native_fetch_timer_clear(u32 id);
// alpha 21 carries the async context the alpha 19 toolchain patched in (a reaction records it at offset 40)
#define porf_async_ctx_bits porf_async_context
u32 porf_cpu_begin(void);
double porf_cpu_read_ms(u32 id);
void porf_cpu_end(u32 id);
// a JS parameter the compiler may have typed as a plain number or as a jsval, read as a number either way
static inline f64 sb_num_of_jsval(jsval v) { return v.val; }
static inline f64 sb_num_of_f64(f64 v) { return v; }
#define SB_NUM(x) _Generic((x), jsval: sb_num_of_jsval, default: sb_num_of_f64)(x)
// the host's clock (SproutHostV1.timer_start / timer_clear) and reply, through the bridge
void sb_timer_start(u32 id, i32 delay_ms, i32 repeat_ms);
void sb_timer_clear(u32 id);
void sb_response_complete_js(f64 pending, f64 status, jsval head, jsval body, f64 kind);
// the dispatch shim's functions, rooted for the bridge (build/a21/prelude-dispatch.js)
jsval sb_dispatch_fn = {0.0, 0};
jsval sb_fire_timer_fn = {0.0, 0};
jsval sb_drain_fn = {0.0, 0};
// the template warm-up (prelude-dispatch.js __sbTemplateWarm), run once before the fork template seals
jsval sb_warm_fn = {0.0, 0};
i32 sb_warm_failed = 0;
`;

// Timers: the host owns the clock, as on alpha 19 (the bridge asks SproutHostV1.timer_start and
// the host calls fire_timer back); the callbacks live in this table instead of alpha 19's C timer
// records. Ids are the u32 the prelude passes to its C when it parks a timer for the host.
const __sbTimers = new Map();
let __sbTimerSeq = 0;
// oxlint-disable-next-line no-unused-vars -- read inside the RawC block, not by JS.
function __sbTimerStartNative(id, ms, repeatMs) {
  // oxlint-disable-next-line no-unused-expressions -- inline C.
  Porffor.c`sb_timer_start((u32)SB_NUM(${id}), (i32)SB_NUM(${ms}), (i32)SB_NUM(${repeatMs}));`;
}
// The request (toolchain per-request cpu) a timer was armed in, restored while its callback runs.
function __sbCpuCurrentNative() {
  let id = 0;
  // oxlint-disable-next-line no-unused-expressions -- inline C.
  Porffor.c`${id} = (f64)porf_cpu_current();`;
  return id;
}
// oxlint-disable-next-line no-unused-vars -- read inside the RawC block, not by JS.
function __sbCpuSwitchNative(id) {
  // oxlint-disable-next-line no-unused-expressions -- inline C.
  Porffor.c`porf_cpu_switch((u32)SB_NUM(${id}));`;
}
// oxlint-disable-next-line no-unused-vars -- read inside the RawC block, not by JS.
function __sbTimerClearNative(id) {
  // oxlint-disable-next-line no-unused-expressions -- inline C.
  Porffor.c`sb_timer_clear((u32)SB_NUM(${id}));`;
}
function __sbTimerArm(callback, delay, args, repeat) {
  if (typeof callback !== "function") throw new TypeError('The "callback" argument must be of type function');
  let ms = Number(delay);
  if (!(ms >= 0)) ms = 0;
  if (ms > 2147483647) ms = 2147483647;
  ms = Math.trunc(ms);
  // A zero timerfd expiry disarms the timer on Linux (toolchain patchZeroDelayTimers): at least 1 ms.
  if (ms < 1) ms = 1;
  __sbTimerSeq = (__sbTimerSeq + 1) >>> 0;
  if (__sbTimerSeq === 0) __sbTimerSeq = 1;
  const id = __sbTimerSeq;
  __sbTimers.set(id, { callback, args, repeat: repeat ? ms : 0, context: __Porffor_promise_getContext(), cpu: __sbCpuCurrentNative() });
  __sbTimerStartNative(id, ms, repeat ? ms : 0);
  return id;
}
function __sbTimerClear(timer) {
  const id = Number(timer);
  if (!__sbTimers.has(id)) return;
  __sbTimers.delete(id);
  __sbTimerClearNative(id);
}
// The bridge fires a timer by id (SproutModuleV1.fire_timer, and the prelude's own parked timers
// through porf_native_fetch_fire_timer): the callback runs in the async context it was armed in,
// then the promise jobs it queued. An exception in a timer callback is reported, not fatal.
globalThis.__sbFireTimer = function (id) {
  const timer = __sbTimers.get(id);
  if (timer === undefined) return;
  if (timer.repeat === 0) __sbTimers.delete(id);
  const outer = __Porffor_promise_getContext();
  __Porffor_promise_setContext(timer.context);
  __sbCpuSwitchNative(timer.cpu);
  try {
    timer.callback.apply(undefined, timer.args);
  } catch (error) {
    console.error("Uncaught (in timer)", error);
  }
  __Porffor_promise_setContext(outer);
  __sbCpuSwitchNative(0);
  __Porffor_promise_runJobs();
};
globalThis.__sbDrainJobs = function () {
  __Porffor_promise_runJobs();
};
globalThis.setTimeout = function (callback, delay = 0, ...args) {
  return __sbTimerArm(callback, delay, args, false);
};
globalThis.setInterval = function (callback, delay = 0, ...args) {
  return __sbTimerArm(callback, delay, args, true);
};
globalThis.clearTimeout = __sbTimerClear;
globalThis.clearInterval = __sbTimerClear;

// An unhandled rejection is reported through the prelude's hook (a log line and an
// "unhandledrejection" event on the global scope), never thrown out of the job queue into the
// host (toolchain patchUnhandledRejections on alpha 19; alpha 21 has the hook built in).
__Porffor_promise_setRejectionHook(function (reason, promise) {
  const hook = globalThis.__sbOnUnhandledRejection;
  if (typeof hook === "function") hook(reason, promise);
  else console.error("Uncaught (in promise)", reason);
});

// Globals the shared prelude owns (sproutd issue 97): P4 drops a name the prelude assigns on globalThis from what the compiler installs
// from the node runtime, so a free reference no longer changes that module. Shapes follow Workers' nodejs_compat. `process` and
// `performance` are lazy accessors: building them at init moved the template heap and cost +8.8 KiB PSS per app.

// The host's monotonic clock in milliseconds (CLOCK_MONOTONIC).
function __sbMonotonicMs() {
  let ms = 0;
  // oxlint-disable-next-line no-unused-expressions -- inline C.
  Porffor.c`
    struct timespec __sb_ts;
    clock_gettime(CLOCK_MONOTONIC, &__sb_ts);
    ${ms} = (f64)__sb_ts.tv_sec * 1000.0 + (f64)__sb_ts.tv_nsec / 1000000.0;
  `;
  return ms;
}
// The clock reads from the template's start: a number a program can print, not the host's uptime.
const __sbClockOrigin = __sbMonotonicMs();

// performance: now() and timeOrigin over the engine's clock. Static `performance.now()` compiles to Porffor's builtin whatever
// globalThis.performance holds, so this object is what a dynamic reference sees and it delegates to the builtin. timeOrigin is
// the builtin's (epoch ms), not workerd's 0: a static `performance.timeOrigin` cannot be redirected.
function __sbPerformanceNow() {
  return performance.now();
}
function __sbPerformanceGet() {
  const value = { timeOrigin: performance.timeOrigin, now: __sbPerformanceNow };
  Object.defineProperty(globalThis, "performance", { value, writable: true, enumerable: true, configurable: true });
  return value;
}
function __sbPerformanceSet(value) {
  Object.defineProperty(globalThis, "performance", { value, writable: true, enumerable: true, configurable: true });
}
Object.defineProperty(globalThis, "performance", { get: __sbPerformanceGet, set: __sbPerformanceSet, enumerable: true, configurable: true });

// setImmediate and clearImmediate run on the timer queue above (a timer of the shortest delay).
function __sbImmediateRef() {
  return this;
}
function __sbImmediateHasRef() {
  return true;
}
function __sbSetImmediate(callback, ...args) {
  return { _id: __sbTimerArm(callback, 0, args, false), ref: __sbImmediateRef, unref: __sbImmediateRef, hasRef: __sbImmediateHasRef };
}
function __sbClearImmediate(immediate) {
  __sbTimerClear(immediate !== null && typeof immediate === "object" ? immediate._id : immediate);
}
globalThis.setImmediate = __sbSetImmediate;
globalThis.clearImmediate = __sbClearImmediate;

// Buffer is node's, installed by the template's globals unit like any node global the template names: the pin keeps
// its place in that unit, so the prelude does not own it.

// process as workerd has it under nodejs_compat (public_process.ts, the Node 22 series until compatibility date 2026-11-24): env is the
// app's text bindings, nextTick a microtask, cwd starts at /bundle, stdout and stderr write to the log. Nothing reaches the host.
// State is created on the first read of `process`, not at init.
let __sbProcessEvents;
let __sbProcessEnv;
let __sbProcessCwd = "/bundle";
let __sbProcessObject;
function __sbProcessEnvRead() {
  if (__sbProcessEnv === undefined) {
    const out = {};
    const source = __sbEnvValue();
    if (source !== undefined && source !== null) {
      const keys = Object.keys(source);
      for (let i = 0; i < keys.length; i++) {
        const value = source[keys[i]];
        if (typeof value === "string") out[keys[i]] = value;
      }
    }
    __sbProcessEnv = out;
  }
  return __sbProcessEnv;
}
function __sbProcessEnvWrite(value) {
  __sbProcessEnv = value;
}
function __sbProcessListeners(name) {
  const list = __sbProcessEvents === undefined ? undefined : __sbProcessEvents[name];
  return list === undefined ? [] : list;
}
function __sbProcessOn(name, listener) {
  if (typeof listener !== "function") throw new TypeError('The "listener" argument must be of type function');
  if (__sbProcessEvents === undefined) __sbProcessEvents = {};
  if (__sbProcessEvents[name] === undefined) __sbProcessEvents[name] = [];
  __sbProcessEvents[name].push(listener);
  return __sbProcessObject;
}
function __sbProcessOff(name, listener) {
  const list = __sbProcessListeners(name);
  const at = list.indexOf(listener);
  if (at >= 0) list.splice(at, 1);
  return __sbProcessObject;
}
function __sbProcessOnce(name, listener) {
  const wrapped = (...args) => {
    __sbProcessOff(name, wrapped);
    return listener.apply(__sbProcessObject, args);
  };
  return __sbProcessOn(name, wrapped);
}
function __sbProcessEmit(name, ...args) {
  const list = __sbProcessListeners(name).slice();
  for (let i = 0; i < list.length; i++) list[i].apply(__sbProcessObject, args);
  return list.length > 0;
}
function __sbProcessNextTick(callback, ...args) {
  if (typeof callback !== "function") throw new TypeError('The "callback" argument must be of type function');
  Promise.resolve().then(() => callback.apply(undefined, args));
}
function __sbProcessHrtime(previous) {
  const ms = __sbMonotonicMs();
  let seconds = Math.floor(ms / 1000);
  let nanos = Math.floor((ms - seconds * 1000) * 1000000);
  if (previous !== undefined) {
    if (!Array.isArray(previous) || previous.length !== 2) throw new TypeError('The "time" argument must be a tuple of two integers');
    seconds -= previous[0];
    nanos -= previous[1];
    if (nanos < 0) {
      seconds -= 1;
      nanos += 1000000000;
    }
  }
  return [seconds, nanos];
}
function __sbProcessHrtimeBigint() {
  return BigInt(Math.floor(__sbMonotonicMs() * 1000000));
}
function __sbProcessEmitWarning(warning, type) {
  const options = type !== null && typeof type === "object" ? type : { type };
  const isError = warning instanceof Error;
  const name = typeof options.type === "string" ? options.type : isError ? warning.name : "Warning";
  const message = isError ? warning.message : String(warning);
  const event = isError ? warning : new Error(message);
  if (!isError) event.name = name;
  __sbProcessNextTick(() => {
    if (!__sbProcessEmit("warning", event)) console.warn(name + ": " + message);
  });
}
function __sbProcessExit(code) {
  throw new Error("process.exit(" + (code === undefined ? "" : String(code)) + ") is not supported: return a Response instead");
}
function __sbProcessCwdRead() {
  return __sbProcessCwd;
}
function __sbProcessChdir(directory) {
  __sbProcessCwd = String(directory);
}
function __sbProcessUptime() {
  return (__sbMonotonicMs() - __sbClockOrigin) / 1000;
}
function __sbProcessStreamSelf() {
  return this;
}
function __sbProcessWriteOut(chunk) {
  const text = String(chunk);
  console.log(text.endsWith("\n") ? text.slice(0, -1) : text);
  return true;
}
function __sbProcessWriteErr(chunk) {
  const text = String(chunk);
  console.error(text.endsWith("\n") ? text.slice(0, -1) : text);
  return true;
}
function __sbProcessStdout() {
  return { fd: 1, isTTY: false, writable: true, write: __sbProcessWriteOut, on: __sbProcessStreamSelf, once: __sbProcessStreamSelf, off: __sbProcessStreamSelf, end: __sbProcessStreamSelf };
}
function __sbProcessStderr() {
  return { fd: 2, isTTY: false, writable: true, write: __sbProcessWriteErr, on: __sbProcessStreamSelf, once: __sbProcessStreamSelf, off: __sbProcessStreamSelf, end: __sbProcessStreamSelf };
}
// process.versions is the largest piece of the object and the least read: it is built on its own first read.
function __sbProcessVersionsGet() {
  const value = { node: "22.23.4" };
  const rest = ["v8", "modules", "zlib", "brotli", "zstd", "ares", "napi", "llhttp", "nghttp2", "acorn", "ada", "simdutf", "nbytes", "ncrypto", "uvwasi", "uv", "openssl", "sqlite", "icu", "undici", "simdjson", "unicode", "cldr", "tz", "cjs_module_lexer", "amaro", "merve"];
  for (let i = 0; i < rest.length; i++) value[rest[i]] = "";
  Object.defineProperty(__sbProcessObject, "versions", { value, writable: true, enumerable: true, configurable: true });
  return value;
}
function __sbProcessVersionsSet(value) {
  Object.defineProperty(__sbProcessObject, "versions", { value, writable: true, enumerable: true, configurable: true });
}
function __sbProcessMake() {
  const value = {
    title: "workerd",
    version: "v22.23.4",
    arch: "x64",
    platform: "linux",
    pid: 1,
    ppid: 0,
    argv: ["workerd"],
    argv0: "workerd",
    execArgv: [],
    execPath: "",
    release: { name: "node", lts: true, sourceUrl: "", headersUrl: "" },
    exitCode: undefined,
    cwd: __sbProcessCwdRead,
    chdir: __sbProcessChdir,
    uptime: __sbProcessUptime,
    hrtime: __sbProcessHrtime,
    nextTick: __sbProcessNextTick,
    emitWarning: __sbProcessEmitWarning,
    exit: __sbProcessExit,
    on: __sbProcessOn,
    addListener: __sbProcessOn,
    once: __sbProcessOnce,
    off: __sbProcessOff,
    removeListener: __sbProcessOff,
    emit: __sbProcessEmit,
    listeners: __sbProcessListeners,
    stdout: __sbProcessStdout(),
    stderr: __sbProcessStderr(),
  };
  __sbProcessObject = value;
  __sbProcessHrtime.bigint = __sbProcessHrtimeBigint;
  Object.defineProperty(value, "versions", { get: __sbProcessVersionsGet, set: __sbProcessVersionsSet, enumerable: true, configurable: true });
  Object.defineProperty(value, "env", { get: __sbProcessEnvRead, set: __sbProcessEnvWrite, enumerable: true, configurable: true });
  return value;
}
function __sbProcessGet() {
  const value = __sbProcessMake();
  Object.defineProperty(globalThis, "process", { value, writable: true, enumerable: false, configurable: true });
  return value;
}
function __sbProcessSet(value) {
  Object.defineProperty(globalThis, "process", { value, writable: true, enumerable: false, configurable: true });
}
Object.defineProperty(globalThis, "process", { get: __sbProcessGet, set: __sbProcessSet, enumerable: false, configurable: true });
