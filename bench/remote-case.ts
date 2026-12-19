import { Redis } from "../bridge/client";
import { local } from "./local";
import { matrix, workloadRequests } from "./workloads";

const [target, workload, bytes, reads, concurrency, mode, flag] = Bun.argv.slice(2);
const c = matrix(true).find(x => x.workload === workload && x.bytes === Number(bytes) &&
  x.read === Number(reads) && x.concurrency === Number(concurrency) && x.mode === mode);
const n = Number(Bun.env.N ?? 1000);
if (!c || !["local-rest", "upstash", "cloudflare"].includes(target ?? "") || flag !== "--bounded" ||
    !Number.isInteger(n) || n < 100 || n > 1000 || n%100) {
  throw new Error("Use a matrix case, e.g. N=1000 bun bench/remote-case.ts local-rest mix 256 99 10 auto --bounded");
}
const rest = target !== "cloudflare";
const server = target === "local-rest" ? await local("optimized",18429) : null;
const url = server?.url ?? (rest ? Bun.env.UPSTASH_REDIS_REST_URL : Bun.env.DOREDIS_URL);
const token = server?.token ?? (rest ? Bun.env.UPSTASH_REDIS_REST_TOKEN : Bun.env.DOREDIS_AUTH_TOKEN);
if (!url || !token || (!server && !url.startsWith("https://"))) throw new Error("Missing HTTPS endpoint or token");
const prefix = "bench-" + crypto.randomUUID() + "-";
const value = "x".repeat(c.bytes);
const plan = workloadRequests(c,n,value);
const keys = new Set<string>();
for (const batch of plan.requests) {
  for (const command of batch) {
    const key = prefix + command[1]!;
    command[1] = key;
    keys.add(key);
  }
}
const clients = Array.from({length:rest && c.mode!=="auto" ? c.concurrency : 1}, () =>
  new Redis({url,token,transport:rest?"rest":"websocket",enableAutoPipelining:c.mode==="auto",automaticDeserialization:false}));
const leader = clients[0]!;
const messages = () => clients.reduce((sum,c)=>sum+c.stats.messages,0);
const samples:number[] = [];
let index=0, errors=0;
try {
  await Promise.all(clients.map(client=>client.ping()));
  if (c.bytes) {
    for (let i=0;i<16;i+=8) {
      const fixture=leader.pipeline();
      for (let j=i;j<i+8;j++) {
        const key = prefix+"k"+j;
        keys.add(key);
        fixture.set(key,value,c.workload==="api" || c.workload==="session" ? {ex:900} : {});
      }
      await fixture.exec();
    }
  }
  const before = messages();
  const start = performance.now();
  await Promise.all(Array.from({length:Math.min(c.concurrency,plan.batches)},async (_,i)=>{
    const client = clients[i%clients.length]!;
    while (index < plan.batches && !errors) {
      const args=plan.requests[index++]!;
      const t=performance.now();
      try {
        let answers:unknown[];
        if (c.mode === "pipeline") {
          const pipeline=plan.limiter?client.multi():client.pipeline();
          for (const cmd of args) pipeline.command(cmd);
          answers=await pipeline.exec();
        } else answers=[await client.command(args[0]!)];
        if (answers.length !== args.length || args.some(([name],j)=>name==="GET" ? answers[j]!==value :
          name==="SET" ? answers[j]!=="OK" : !Number.isInteger(Number(answers[j])))) errors+=args.length;
        else samples.push(performance.now()-t);
      } catch { errors+=args.length }
    }
  }));
  const elapsedMs=performance.now()-start;
  samples.sort((a,b)=>a-b);
  const pct=(p:number)=>samples[Math.ceil(samples.length*p/100)-1] ?? null;
  const issued=plan.requests.slice(0,index).reduce((s,a)=>s+a.length,0);
  console.log(JSON.stringify({target,...c,clients:clients.length,issued,errors,elapsedMs,messages:messages()-before,
    ops:(issued-errors)*1000/elapsedMs,p50:pct(50),p95:pct(95),p99:pct(99)},null,2));
  if (errors) process.exitCode=1;
} finally {
  try { await leader.del(...keys) }
  finally {
    clients.forEach(client=>client.close());
    await server?.stop();
  }
}
