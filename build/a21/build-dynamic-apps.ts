// Link each admitted app's module (app-N.so) against the alpha 21 generation: the app's own units
// (worker.js and anything under node_modules) plus app-module.c (build/a21/prepare-dynamic-template.ts).
//   bun build/a21/build-dynamic-apps.ts PACK_DIR
import {createHash} from "node:crypto";
import {readFileSync,writeFileSync,readdirSync,statSync,rmSync} from "node:fs";
import {join,resolve} from "node:path";
import {TARGET,bearssl,zig as ensureZig} from "../deps";
import {linkApp} from "../link-app";
const root=resolve(process.argv[2]),out=join(root,"native-host"),zig=await ensureZig();
const commands:string[][]=[],buildMs:number[]=[];
const count=JSON.parse(readFileSync(join(root,"manifest.json"),"utf8")).appFunctionCounts.length;
const bear=await bearssl();
// Optimisation level of the app module. Default: release (-O3), byte-identical to before. SPROUTD_LINK_OPT=dev links for a quick
// edit-and-reload loop (sproutd serve --watch): -O0, and no UBSan (zig cc turns it on at -O0). The module is 2x larger and
// slower, and recurses to a shallower depth (about 5,000 frames are fine, 20,000 are not); it is never what ships.
const level=process.env.SPROUTD_LINK_OPT||"release";
const OPTS:Record<string,string[]>={release:["-O3"],dev:["-O0","-fno-sanitize=undefined"]};
const OPT=OPTS[level];
if(!OPT)throw new Error(`SPROUTD_LINK_OPT=${level}: expected release or dev`);
const isAppUnit=(f:string)=>f.endsWith(".c")&&(f.startsWith("worker.js.")||f.startsWith("node_modules"));
// Independent compiles; a few at once keeps 1,000-app builds to minutes.
const build=async(i:number)=>{
 const c=join(root,`app-${i}/c`),units=readdirSync(c).filter(isAppUnit).sort();
 if(!units.some(f=>f.startsWith("worker.js.")))throw new Error("Missing app unit");
 const binary=join(out,`app-${i}.so`);rmSync(binary,{force:true});
 // Hidden visibility, no unwind tables and a GNU hash: the module exports sprout_app_v1 only (its
 // functions are reached through the descriptor and the runtime's merged thunk table).
 const command=[zig,"cc","-target",TARGET,...OPT,"-fPIC","-shared","-s","-ffp-contract=off","-fno-unwind-tables","-fno-asynchronous-unwind-tables","-fvisibility=hidden","-Wno-unused-function","-I",join(bear,"inc"),"-Wl,-Bsymbolic","-Wl,--hash-style=gnu",...units.map(f=>join(c,f)),join(c,"app-module.c"),"-lm","-o",binary];
 const started=performance.now();
 // One command unless SPROUTD_LINK_SPLIT_KB splits a big app unit (build/link-app.ts).
 const ran=await linkApp({single:command,zig,cflags:["-target",TARGET,...OPT,"-fPIC","-s","-ffp-contract=off","-fno-unwind-tables","-fno-asynchronous-unwind-tables","-fvisibility=hidden","-Wno-unused-function","-I",join(bear,"inc")],linkflags:["-target",TARGET,...OPT,"-shared","-s","-Wl,-Bsymbolic","-Wl,--hash-style=gnu"],units:units.map(f=>join(c,f)),appModule:join(c,"app-module.c"),cDir:c,scratch:join(out,`app-${i}-parts`),binary,stdoutFile:join(out,`app-${i}-build.log`),stderrFile:join(out,`app-${i}-build.err`)});
 commands[i]=ran[ran.length-1];
 buildMs[i]=Math.round(performance.now()-started);
};
let next=0;
await Promise.all(Array.from({length:6},async()=>{while(next<count)await build(next++);}));
const artifacts=Array.from({length:count},(_,i)=>`app-${i}.so`).map(name=>({name,bytes:statSync(join(out,name)).size,sha256:createHash("sha256").update(readFileSync(join(out,name))).digest("hex")})).map((a,i)=>({...a,buildMs:buildMs[i]}));
writeFileSync(join(out,"app-build-manifest.json"),JSON.stringify({commands,artifacts,runtimeManifestSha256:createHash("sha256").update(readFileSync(join(out,"manifest.json"))).digest("hex"),sourceManifest:JSON.parse(readFileSync(join(root,"manifest.json"),"utf8"))},null,2));
console.log(JSON.stringify(artifacts));
