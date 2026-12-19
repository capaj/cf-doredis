import { Redis } from "../bridge/client";

const url = Bun.env.UPSTASH_REDIS_REST_URL, token = Bun.env.UPSTASH_REDIS_REST_TOKEN;
if (!url || !url.startsWith("https://") || !token || !Bun.argv.includes("--bounded")) {
  throw new Error("Provide UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN and --bounded");
}
const key = "cf-doredis-bench-" + crypto.randomUUID();
const value = "x".repeat(256);
const client = new Redis({url,token,transport:"rest",automaticDeserialization:false});
const startUtc = new Date();
const first = performance.now();
const cases = [];
try {
  if(await client.set(key,value,{ex:600,nx:true})!=="OK") throw new Error("Fixture rejected");
  const firstSetMs=performance.now()-first;
  for(const [mode,batch,n] of [["single",1,80],["write",1,40],["pipeline",16,80],["auto",16,80]] as const) {
    const sample:number[]=[];
    const stats=client.stats;
    const start=performance.now();
    let errors=0;
    for(let i=0;i<n;i++) {
      const t=performance.now();
      try {
        let answers:unknown[];
        if(mode==="pipeline") {
          const p=client.pipeline();
          for(let j=0;j<batch;j++) p.get(key);
          answers=await p.exec();
        } else if(mode==="write") answers=[await client.set(key,value,{ex:600})];
        else answers=await Promise.all(Array.from({length:batch},()=>client.get(key)));
        if(answers.length!==batch || answers.some(v=>v!==(mode==="write"?"OK":value))) errors+=batch;
        else sample.push(performance.now()-t);
      } catch {
        errors+=batch;
      }
    }
    const elapsedMs=performance.now()-start;
    sample.sort((a,b)=>a-b);
    const p=(n:number)=>sample[Math.ceil(sample.length*n/100)-1] ?? null;
    const result={mode,batch,issued:n*batch,errors,elapsedMs,ops:(n*batch-errors)*1000/elapsedMs,p50:p(50),p95:p(95),p99:p(99),requests:client.stats.messages-stats.messages};
    cases.push(result);
    console.log(result);
    if(errors) {process.exitCode=1;break}
  }
  await client.del(key);
  await Bun.write("bench/results/upstash.json",JSON.stringify({
    runtime:"Upstash REST",startUtc,endUtc:new Date(),firstSetMs,bytes:256,concurrency:1,cases,
  },null,2)+"\n");
} finally {client.close()}
