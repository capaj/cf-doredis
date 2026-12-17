import { local, upstream } from "./local";
import { delta, metrics, probe, wire } from "./probe";

const target = Bun.argv.includes("--optimized") ? "optimized" : "original";
const server = await local(target, 18421);
try {
  const rows = await probe(server);
  const db = "baseline";
  const socket = await wire(server,db);
  const runs = [];
  try {
    for (const ttl of [false,true]) {
      await socket.send("SET x " + "x".repeat(256) + (ttl ? " EX 600" : ""));
      for (const batch of [1,16]) {
        const cmd = new TextEncoder().encode("GET x\r\n".repeat(batch));
        const count = 1024;
        const before = await metrics(server,db);
        const sample: number[] = [];
        const start = performance.now();
        for (let i=0;i<count;i+=batch) {
          const then = performance.now();
          const reply = await socket.send(cmd);
          if (reply.length!==264*batch) throw new Error("Unexpected reply bytes "+reply.length);
          sample.push(performance.now()-then);
        }
        const elapsed = performance.now()-start;
        sample.sort((a,b)=>a-b);
        const p = (n:number)=>sample[Math.ceil(sample.length*n/100)-1];
        runs.push({ttl,batch,count,ops:count*1000/elapsed,p50:p(50),p95:p(95),p99:p(99),...delta(before,await metrics(server,db))});
      }
    }
  } finally {socket.close()}
  const result = {target,upstream,runtime:"local wrangler/workerd",bun:Bun.version,rows,runs};
  console.log(JSON.stringify(result));
  await Bun.write("bench/results/"+target+".json",JSON.stringify(result,null,2)+"\n");
} finally {await server.stop()}
