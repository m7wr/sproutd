import {createHash} from "node:crypto";
import {readFileSync,writeFileSync,readdirSync,statSync,rmSync} from "node:fs";
import {join,resolve} from "node:path";
import {homedir} from "node:os";
import {bearssl,zig as ensureZig} from "./deps";
import {linkApp} from "./link-app";
// A pack of an alpha 21 line generation (alpha 21 and alpha 22: the pack's manifest.json carries the generation's
// "channel"; the alpha 19 one has none) is linked by build/a21/build-dynamic-apps.ts, with the same arguments.
if(["alpha-21","alpha-22","alpha-23","alpha-24", "alpha-25", "alpha-26", "alpha-28"].includes(JSON.parse(readFileSync(join(resolve(process.argv[2]),"manifest.json"),"utf8")).channel))
 process.exit(Bun.spawnSync([process.execPath,join(import.meta.dir,"a21/build-dynamic-apps.ts"),...process.argv.slice(2)],{stdio:["inherit","inherit","inherit"]}).exitCode??1);
const root=resolve(process.argv[2]),out=join(root,"native-host"),zig=await ensureZig();
const commands:string[][]=[],buildMs:number[]=[];
const count=JSON.parse(readFileSync(join(root,"manifest.json"),"utf8")).appFunctionCounts.length;
const bear=await bearssl();
// Independent compiles; a few at once keeps 1,000-app builds to minutes.
const build=async(i:number)=>{
 const c=join(root,`app-${i}/c`),app=readdirSync(c).find(f=>f.startsWith("worker.js.")&&f.endsWith(".c"));
 if(!app)throw new Error("Missing app unit");
 const binary=join(out,`app-${i}.so`);rmSync(binary,{force:true});
 const command=[zig,"cc","-target","x86_64-linux-gnu.2.31","-O3","-fPIC","-shared","-s","-ffp-contract=off","-I",join(bear,"inc"),"-Wl,-Bsymbolic",join(c,app),join(c,"app-module.c"),"-lm","-o",binary];
 const started=performance.now();
 // One command unless SPROUTD_LINK_SPLIT_KB splits a big app unit (build/link-app.ts).
 const ran=await linkApp({single:command,zig,cflags:["-target","x86_64-linux-gnu.2.31","-O3","-fPIC","-s","-ffp-contract=off","-I",join(bear,"inc")],linkflags:["-target","x86_64-linux-gnu.2.31","-O3","-shared","-s","-Wl,-Bsymbolic"],units:[join(c,app)],appModule:join(c,"app-module.c"),cDir:c,scratch:join(out,`app-${i}-parts`),binary,stdoutFile:join(out,`app-${i}-build.log`),stderrFile:join(out,`app-${i}-build.err`)});
 commands[i]=ran[ran.length-1];
 buildMs[i]=Math.round(performance.now()-started);
};
let next=0;
await Promise.all(Array.from({length:6},async()=>{while(next<count)await build(next++);}));
const artifacts=Array.from({length:count},(_,i)=>`app-${i}.so`).map(name=>({name,bytes:statSync(join(out,name)).size,sha256:createHash("sha256").update(readFileSync(join(out,name))).digest("hex")})).map((a,i)=>({...a,buildMs:buildMs[i]}));
writeFileSync(join(out,"app-build-manifest.json"),JSON.stringify({commands,artifacts,runtimeManifestSha256:createHash("sha256").update(readFileSync(join(out,"manifest.json"))).digest("hex"),sourceManifest:JSON.parse(readFileSync(join(root,"manifest.json"),"utf8"))},null,2));
console.log(JSON.stringify(artifacts));
