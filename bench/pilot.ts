import { strict as assert } from "node:assert";
import { Redis } from "../bridge/client";
import { delta, metrics } from "./probe";

const url = Bun.env.DOREDIS_URL, token = Bun.env.DOREDIS_AUTH_TOKEN;
if (!url?.startsWith("https://") || !token || !Bun.argv.includes("--bounded")) {
  throw new Error("Provide DOREDIS_URL, DOREDIS_AUTH_TOKEN and --bounded for a disposable instrumented test deployment");
}
const endpoint={url,token};
const storage=[];
const startUtc=new Date();
let cache, expiration;
for(const bytes of [64,256,1024,4096,65536]) {
  const db="capacity-"+crypto.randomUUID();
  const client=()=>new Redis({...endpoint, db,automaticDeserialization:false});
  const c=client();
  const value="a".repeat(bytes);
  const keys=bytes===65536 ? 64 : 1024;
  const key=(i:number)=>"cache:item:"+String(i%keys).padStart(6,"0");
  const sockets=[c];
  try {
    await c.ping();
    const empty=await metrics(endpoint,db);
    const step=bytes===65536 ? 8 : 64;
    for(let i=0;i<keys;i+=step) {
      const p=c.pipeline();
      for(let j=0;j<step;j++) p.set(key(i+j),value);
      assert((await p.exec()).every(r=>r==="OK"));
    }
    const filled=await metrics(endpoint,db);
    const sample={bytes,keys,emptyBytes:empty.bytes,filledBytes:filled.bytes,
      expansion:(filled.bytes!-empty.bytes!)/(keys*bytes),...delta(empty,filled)};
    storage.push(sample);
    console.log(sample);
    if(bytes===4096) {
      sockets.push(client(),client(),client());
      await Promise.all(sockets.map(s=>s.ping()));
      const before=await metrics(endpoint,db);
      const time=performance.now();
      const timings:number[]=[];
      let errors=0;
      await Promise.all(sockets.map(async (socket,k)=>{
        for(let i=0;i<750;i++) {
          const index=(i*4+k)*8;
          const p=socket.pipeline();
          for(let j=index;j<index+8;j++) {
            if(j%100===0) p.set(key(j*17),value);
            else p.get(key(j*17));
          }
          const t=performance.now();
          const replies=await p.exec();
          timings.push(performance.now()-t);
          replies.forEach((v,j)=>{if(v!==((j+index)%100===0?"OK":value)) errors++});
        }
      }));
      const elapsedMs=performance.now()-time;
      const after=await metrics(endpoint,db);
      timings.sort((a,b)=>a-b);
      cache={commands:24000,readPct:99,batch:8,bytes,concurrency:sockets.length,errors,elapsedMs,
        ops:24000*1000/elapsedMs,p50:timings[1499],p95:timings[2849],p99:timings[2969],...delta(before,after)};
      console.log(cache);
    }
    await c.flushdb();
    if(bytes===256) {
      const deadline=Date.now()+2500;
      const before=await metrics(endpoint,db);
      const p=c.pipeline();
      for(let i=0;i<257;i++) p.set(key(i),value,{pxat:deadline});
      assert((await p.exec()).every(r=>r==="OK"));
      const admitted=await metrics(endpoint,db);
      await Bun.sleep(5500);
      assert.equal(await c.dbsize(),0);
      const done=await metrics(endpoint,db);
      expiration={keys:257,admit:delta(before,admitted),collectAndSize:delta(admitted,done),scheduled:done.scheduled};
      console.log(expiration);
    }
  } finally {sockets.forEach(s=>s.close())}
}
await Bun.write("bench/results/pilot.json",JSON.stringify({
  runtime:"deployed Cloudflare",startUtc,endUtc:new Date(),storage,cache,expiration,
},null,2)+"\n");
