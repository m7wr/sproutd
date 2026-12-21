import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { CACHE, TARGET, TRUST_ANCHORS, bearssl, sqlite, zig as ensureZig } from "../deps";
import { chooseProvider, providerFlags } from "../provider";
import { UWS_COMMIT, UWS_REPO_URL, applyUwsPatches } from "../../vendor/toolchain/a21/standalone-server";
// Alpha 21 generation host build (build/a21/): the alpha 19 script with the alpha 21 bridge (src/a21/,
// compiled against the generation's porf.h), uWebSockets for the frontend taken from Porffor's deps
// cache with the host patches applied here, and without the alpha 19 renderer's server.cpp artefacts
// (http-a, http-b, libsprout-http-native.so).
const root=resolve(process.argv[2]);
const out=join(root,"native-host");mkdirSync(out,{recursive:true});
const channel=(JSON.parse(readFileSync(join(root,"manifest.json"),"utf8")) as {channel?:string}).channel??"alpha-21";
const hash=(path:string)=>createHash("sha256").update(readFileSync(path)).digest("hex");
const zig=await ensureZig();
const target=TARGET;
const bear=await bearssl(),sqliteDir=await sqlite();
const srcDir=join(import.meta.dir,"../../src"),fixtures=join(import.meta.dir,"../../test/fixtures");
// The closed sandbox provider is not in the open tree: SPROUTD_PROVIDER=hardened (the private build, and the way a production
// generation is built) compiles it in, named through the seam's -D, and fails when the header is absent rather than building open;
// without the switch the tree decides, and a tree without the header has the open provider alone (src/sandbox-open.h).
const provider=chooseProvider(join(srcDir,".."),"build-native-host");
const providerArgs=providerFlags(provider);
if(!existsSync(join(bear,"inc/bearssl.h")))throw new Error("Existing offline BearSSL source required");
const flags=["-target",target,"-O3","-fPIC","-fno-exceptions","-fno-unwind-tables","-fno-asynchronous-unwind-tables","-ffunction-sections","-fdata-sections","-ffp-contract=off","-I",join(bear,"inc")];
const commands:string[][]=[];
// Compiles run in parallel, one per core; commands are recorded in call order, so the
// manifest does not depend on which finishes first. Each keeps its own output.
writeFileSync(join(out,"build.stdout.log"),"");writeFileSync(join(out,"build.stderr.log"),"");
let running=0;const waiting:(()=>void)[]=[];const slots=availableParallelism();
async function run(command:string[]){
  commands.push(command);
  if(running>=slots)await new Promise<void>(go=>waiting.push(go));
  running++;
  try{
    const p=Bun.spawn(command,{stdout:"pipe",stderr:"pipe"});
    const [code,stdout,stderr]=await Promise.all([p.exited,new Response(p.stdout).text(),new Response(p.stderr).text()]);
    appendFileSync(join(out,"build.stdout.log"),stdout);appendFileSync(join(out,"build.stderr.log"),stderr);
    if(code!==0)throw new Error("Build failed: "+command.join(" ")+"\n"+stderr);
  }finally{running--;waiting.shift()?.();}
}
async function compile(source:string,name:string,cpp=false,extra:string[]=[]){
  const dest=join(out,name+".o");
  if(!process.argv.includes("--relink") || !existsSync(dest) || statSync(source).mtimeMs>statSync(dest).mtimeMs)await run([zig,cpp?"c++":"cc",...flags.filter(f=>source.endsWith("native-host.cpp")?f!=="-fno-exceptions":true),...(cpp?["-std=c++20","-fno-rtti"]:[]),...extra,"-c",source,"-o",dest]);
  return dest;
}
// Link order is part of the output's bytes, and readdirSync's order is the filesystem's (ext4 hashes, APFS has its own),
// so every directory listing that feeds a link is sorted: the same sources give the same bytes on any host.
const byName=(a:string,b:string)=>a<b?-1:a>b?1:0;
const list=(directory:string):string[]=>readdirSync(directory,{withFileTypes:true}).sort((x,y)=>byName(x.name,y.name)).flatMap(e=>e.isDirectory()?list(join(directory,e.name)):e.name.endsWith(".c")?[join(directory,e.name)]:[]);
const files=readdirSync(join(root,"a")).sort(byName).filter(f=>f.endsWith(".c"));
if(hash(join(root,"a/porf.h"))!==hash(join(root,"b/porf.h")))throw new Error("App runtime headers differ");
const common=files.filter(f=>f!=="porf_main.c" && hash(join(root,"a",f))===hash(join(root,"b",f)));
const privateUnits=files.filter(f=>!common.includes(f));
const pending:Promise<string>[]=[];
for(const f of common)pending.push(compile(join(root,"a",f),f));
// No per-connection lookaside or initial page-cache batch: each worker owns one
// mostly idle store, so preallocation is private memory per app (A4).
pending.push(compile(join(sqliteDir,"sqlite3.c"),"sqlite",false,["-DSQLITE_THREADSAFE=0","-DSQLITE_DQS=0","-DSQLITE_OMIT_LOAD_EXTENSION","-DSQLITE_DEFAULT_LOOKASIDE=0,0","-DSQLITE_DEFAULT_PCACHE_INITSZ=0"]));
// Existing pinned native dependencies, compiled PIC for this cohort.
for(const f of list(join(bear,"src")))pending.push(compile(f,"bear-"+f.slice(join(bear,"src").length+1).replaceAll("/","_"),false,["-I",join(bear,"src")]));
pending.push(compile(TRUST_ANCHORS,"trust-anchors"));
const compactIdle=JSON.parse(readFileSync(join(root,"manifest.json"),"utf8")).compactIdle===true;
pending.push(compile(join(srcDir,"a21/native-host-bridge.c"),"bridge",false,["-I",srcDir,"-I",join(root,"a"),"-Wno-unused-function",...(compactIdle?["-DSPROUT_COMPACT_IDLE"]:[])]));
const shared=await Promise.all(pending);
const library=join(out,"libsprout-native.so");
// -pthread: the runtime runs outbound requests on a few threads (B18).
await run([zig,"cc","-target",target,"-shared","-s","-Wl,-soname,libsprout-native.so","-Wl,-Bsymbolic",...shared,"-pthread","-lm","-o",library]);
for(const app of ["a","b"]){
  const owned=await Promise.all(privateUnits.map(f=>compile(join(root,app,f),app+"-"+f)));
  await run([zig,"cc","-target",target,"-shared","-s",...owned,"-L",out,"-lsprout-native","-Wl,-rpath,$ORIGIN","-lm","-o",join(out,"module-"+app+".so")]);
}
// The frontend's transport is uWebSockets (uSockets), the pinned commit the toolchain's standalone server builds on
// (vendor/toolchain/a21/standalone-server: UWS_COMMIT, 360c276) with the toolchain's vendored patches applied
// (uws-patches/: no default 404, short error strings, and sproutboat #236, HTTP/1.0 request lines), not the
// patched alpha's own checkout (its server patches rewrote HttpParser.h; the worker never links that server).
// Until the alpha 19 tree left the toolchain, the first two patches were read from its compiler/uwebsockets/
// and #236 was an inline copy of its edit; the vendored files are those bytes (the patched src tree has the
// same sha256, packages/toolchain/src/a21/standalone-server/sources.json).
// Fetched once into sproutd's cache (SPROUTD_CACHE), never Porffor's shared deps cache, whose
// uWebSockets-<commit> holds whatever the first Porffor to fetch it made of it: a build from an empty HOME
// then linked a different frontend (default 404 kept, long error strings) than one on a machine where
// alpha 19 had fetched it (2026-11-06, requalify --repro). Copied here and patched for the host (the
// paused-read and inherited-listener edits below). The generation itself links no uws: the worker has no server.
const uws=join(root,"uWebSockets");
if(!existsSync(join(uws,"src/App.h"))){
  const checkout=join(CACHE,`uWebSockets-${UWS_COMMIT}-patched`);
  if(!existsSync(join(checkout,"src/App.h")) || !existsSync(join(checkout,"uSockets/src/bsd.c"))){
    const stage=checkout+".stage";rmSync(stage,{recursive:true,force:true});mkdirSync(stage,{recursive:true});
    for(const args of [["init"],["remote","add","origin",UWS_REPO_URL],["fetch","--depth","1","origin",UWS_COMMIT],["checkout","--detach","FETCH_HEAD"],["submodule","update","--init","--depth","1","uSockets"]]){
      const g=Bun.spawnSync(["git",...args],{cwd:stage,stdout:"pipe",stderr:"pipe"});
      if(g.exitCode!==0)throw new Error("uWebSockets checkout: git "+args.join(" ")+": "+g.stderr.toString());
    }
    await applyUwsPatches(stage);
    rmSync(checkout,{recursive:true,force:true});renameSync(stage,checkout);
  }
  cpSync(checkout,uws,{recursive:true,filter:(p)=>!p.includes("/.git")});
}
// A checkout from an older build of this tree has the first two patches only: applying all three is a no-op
// for what is there and adds #236.
await applyUwsPatches(uws);
// B19: uSockets reads a socket again at once whenever a read filled its 512 KiB buffer, even
// when the read handler paused it (uWS pause() stops polling, not this loop). A fast client
// then never stops while a streamed request body or a WebSocket waits for its app. Stop the
// loop once the socket no longer polls for readable. Anchored, idempotent, host only.
{
  const loop=join(uws,"uSockets/src/loop.c");
  const anchor="if (length == LIBUS_RECV_BUFFER_LENGTH && s && !us_socket_is_closed(0, s)) {";
  const patched="if (length == LIBUS_RECV_BUFFER_LENGTH && s && !us_socket_is_closed(0, s) && (us_poll_events(&s->p) & LIBUS_SOCKET_READABLE)) {";
  const text=readFileSync(loop,"utf8");
  if(!text.includes(patched)){
    if(text.split(anchor).length!==2)throw new Error("uSockets loop.c changed: the paused-read anchor is gone ("+loop+")");
    writeFileSync(loop,text.replace(anchor,patched));
  }
}
// D-4: a restart hands the running daemon's listening sockets to the new one, so no connection
// queued on the old listener is reset when it closes. uSockets binds through
// bsd_create_listen_socket; offer it the inherited fd first. The reference is weak: the
// same sources build libsprout-http-native.so, where the symbol does not exist. Anchored, idempotent, host only.
{
  const bsd=join(uws,"uSockets/src/bsd.c");
  const anchor="LIBUS_SOCKET_DESCRIPTOR bsd_create_listen_socket(const char *host, int port, int options) {\n";
  const hook="    extern int sb_inherited_listen_fd(const char *, int) __attribute__((weak));\n    if (sb_inherited_listen_fd) { int inherited = sb_inherited_listen_fd(host, port); if (inherited >= 0) return inherited; }\n";
  const text=readFileSync(bsd,"utf8");
  if(!text.includes("sb_inherited_listen_fd")){
    if(text.split(anchor).length!==2)throw new Error("uSockets bsd.c changed: the listen-socket anchor is gone ("+bsd+")");
    writeFileSync(bsd,text.replace(anchor,anchor+hook));
  }
}
const nativeFlags=["-DUWS_NO_ZLIB","-DUWS_HTTPRESPONSE_NO_WRITEMARK","-DLIBUS_NO_SSL","-I",join(uws,"src"),"-I",join(uws,"uSockets/src"),"-pthread"];
const sockets=await Promise.all(["src","src/eventing","src/crypto","src/io_uring"].flatMap(dir=>
  readdirSync(join(uws,"uSockets",dir)).sort(byName).filter(f=>f.endsWith(".c")).map(file=>compile(join(uws,"uSockets",dir,file),"us-"+file,false,nativeFlags))));
// B10: the frontend checks egress with the runtime's own table and message.
const transport=readFileSync(join(root,"transport.js.txt"),"utf8");
writeFileSync(join(out,"egress-policy.h"),transport.slice(transport.indexOf("// EGRESS:BEGIN"),transport.indexOf("// EGRESS:END")));
// Plan 022 (the hop): uWS keeps the peer address it was given at accept time instead of calling getpeername on every request (x-sb-remote-addr).
// Host only: libsprout-http-native.so (the standalone server) keeps its own flags and bytes.
const host=await compile(join(srcDir,"native-host.cpp"),"host",true,[...nativeFlags,...providerArgs,"-DUWS_REMOTE_ADDRESS_USERSPACE","-I",out]);
await run([zig,"c++","-target",target,"-s",host,...sockets,"-pthread","-ldl","-o",join(out,"native-host")]);
// Trusted fault fixtures for run-proof.py; never part of a deploy. The host-only proofs leave the open tree, so a missing source is
// skipped; with SPROUTD_REQUIRE_CLOSED=1 (a Cloud build, where every closed file must arrive by the copy) it fails instead, so a missed copy
// cannot pass as a green build.
const requireClosed=process.env.SPROUTD_REQUIRE_CLOSED==="1";
const skipped=(what:string)=>{if(requireClosed)throw new Error(`${what} is not in this tree and SPROUTD_REQUIRE_CLOSED=1`);console.error(`== ${what}: not in this tree, skipped`);};
mkdirSync(join(out,"proof"),{recursive:true});
for(const [source,name] of [["proof-native-ipc.c","ipc-probe.so"],["proof-native-constructor.c","probe.so"]])
  if(existsSync(join(fixtures,source)))await run([zig,"cc","-target",target,"-shared","-fPIC","-s",join(fixtures,source),"-ldl","-o",join(out,"proof",name)]);
  else skipped(`proof/${name}`);
// A stand-in runtime that starts a timer in init (test/init-timer-smoke.ts).
await run([zig,"cc","-target",target,"-shared","-fPIC","-s","-I",srcDir,join(fixtures,"init-timer-module.c"),"-o",join(out,"proof","init-timer-module.so")]);
// A stand-in runtime that shows what the host gave a worker for storage: environment, spool, owner lock (test/storage-s1-smoke.ts, design 029 S1).
await run([zig,"cc","-target",target,"-shared","-fPIC","-s","-I",srcDir,join(fixtures,"storage-module.c"),"-o",join(out,"proof","storage-module.so")]);
// A stand-in runtime with the behaviours a redeploy has to survive: slow requests, crons and queue deliveries, WebSockets, a bad version (test/deploy-drain-smoke.ts).
await run([zig,"cc","-target",target,"-shared","-fPIC","-s","-I",srcDir,join(fixtures,"drain-module.c"),"-o",join(out,"proof","drain-module.so")]);
// A handler and an init that spin forever: a worker the host must end even across uids (test/spin-smoke.ts, S1).
await run([zig,"cc","-target",target,"-shared","-fPIC","-s","-I",srcDir,join(fixtures,"spin-module.c"),"-o",join(out,"proof","spin-module.so")]);
// A stand-in runtime that behaves like a hostile tenant with native code: it floods its disk, its inodes and its console (test/log-cap-smoke.ts, test/disk-quota-smoke.ts).
if(existsSync(join(fixtures,"quota-module.c")))
  await run([zig,"cc","-target",target,"-shared","-fPIC","-s","-I",srcDir,join(fixtures,"quota-module.c"),"-o",join(out,"proof","quota-module.so")]);
else skipped("proof/quota-module.so");
// A stand-in runtime whose requests are CPU-bound, I/O-bound or fatal, and which says which worker answered: copies of a busy app (design 048, test/app-copies-smoke.ts).
await run([zig,"cc","-target",target,"-shared","-fPIC","-s","-I",srcDir,join(fixtures,"copies-module.c"),"-o",join(out,"proof","copies-module.so")]);
// A stand-in runtime that speaks the trigger protocol (B22, test/trigger-smoke.ts).
await run([zig,"cc","-target",target,"-shared","-fPIC","-s","-I",srcDir,join(fixtures,"trigger-module.c"),"-o",join(out,"proof","trigger-module.so")]);
// A3: a stand-in runtime that asks the frontend for outbound connections (test/egress-limits-smoke.ts).
await run([zig,"cc","-target",target,"-shared","-fPIC","-s","-I",srcDir,join(fixtures,"egress-module.c"),"-o",join(out,"proof","egress-module.so")]);
// A stand-in runtime whose app module is a text file, with the routes that show a worker's rlimits and memory: `sproutd serve` and the open provider (test/sproutd-serve-smoke.ts).
await run([zig,"cc","-target",target,"-shared","-fPIC","-s","-I",srcDir,join(fixtures,"serve-module.c"),"-o",join(out,"proof","serve-module.so")]);
// A stand-in runtime that behaves like a tenant with native code against the host's own code: raw frames, a service call's connection, replies, its own memory (test/host-hardening-smoke.ts, which is host-only and leaves the open tree).
if(existsSync(join(fixtures,"hostile-module.c")))
  await run([zig,"cc","-target",target,"-shared","-fPIC","-s","-I",srcDir,join(fixtures,"hostile-module.c"),"-o",join(out,"proof","hostile-module.so")]);
else skipped("proof/hostile-module.so");
const sourceOf=(f:string)=>f.endsWith(".ts")?join(import.meta.dir,f):join(srcDir,f);
for(const [f,src] of [["native-host-abi.h",join(srcDir,"native-host-abi.h")],["native-host-bridge.c",join(srcDir,"a21/native-host-bridge.c")],["native-host.cpp",join(srcDir,"native-host.cpp")],["build-native-host.ts",join(import.meta.dir,"build-native-host.ts")]])cpSync(src,join(out,f));
cpSync(join(root,"streams-expected.json"),join(out,"streams-expected.json"));
const artifacts=["native-host","module-a.so","module-b.so","libsprout-native.so"].map(name=>({name,bytes:statSync(join(out,name)).size,sha256:hash(join(out,name))}));
writeFileSync(join(out,"manifest.json"),JSON.stringify({experimental:true,provider,channel,target,flags,compactIdle,transport:"existing embedded native transport",common,privateUnits,commands,artifacts,generatedSources:Object.fromEntries(["a","b"].flatMap(app=>["porf.h",...files,"source.js.txt"].map(f=>[app+"/"+f,hash(join(root,app,f))]))),sources:Object.fromEntries([["native-host-abi.h",join(srcDir,"native-host-abi.h")],["native-host-bridge.c",join(srcDir,"a21/native-host-bridge.c")],["native-host.cpp",join(srcDir,"native-host.cpp")],["build-native-host.ts",join(import.meta.dir,"build-native-host.ts")]].map(([f,p])=>[f,hash(p)])),createdUTC:new Date().toISOString()},null,2));
// The generation's root manifest.json names what its runtime can do, set here from the artifact itself and not from a grep of the host: the baseline pass
// (storage S12) is in the runtime, so `capture-baseline-1` is there only when the exported word `sb_baseline_v1` is in the dynamic symbol table of libsprout-native.so or of
// a module. The control plane (the swap floor), the installer (capture on) and the rollout driver read it; a host-only generation shares the runtime files, so it shares the answer.
// `provider` records which sandbox provider this host was compiled with, so the bundle step can refuse an open generation on a Cloud
// host; build/build.ts checks it against the switch. Written only when it differs, so a --relink of an older generation leaves the rest as it was.
{
  const manifestPath=join(root,"manifest.json");
  const manifest=JSON.parse(readFileSync(manifestPath,"utf8")) as {capabilities?:string[];provider?:string};
  const hasWord=(file:string)=>readFileSync(join(out,file)).includes("\0sb_baseline_v1\0");
  const capabilities=[...(hasWord("libsprout-native.so") || hasWord("module-a.so")?["capture-baseline-1"]:[])];
  const same=JSON.stringify(manifest.capabilities??[])===JSON.stringify(capabilities) && manifest.provider===provider;
  if(!same){manifest.capabilities=capabilities;manifest.provider=provider;writeFileSync(manifestPath,JSON.stringify(manifest));}
}
console.log(out);
