import { strict as assert } from "node:assert";
import { Redis } from "../bridge/client";
import { delta, metrics } from "./probe";

const url = Bun.env.DOREDIS_URL, token = Bun.env.DOREDIS_AUTH_TOKEN;
if (!url?.startsWith("https://") || !token || !Bun.argv.includes("--bounded")) {
  throw new Error("Provide DOREDIS_URL, DOREDIS_AUTH_TOKEN and --bounded for a disposable instrumented test deployment");
}
const endpoint = {url,token};
const db = "steady-" + crypto.randomUUID();
const startUtc = new Date();
const bytes = 256, batch = 8, concurrency = 4;
const value = "s".repeat(bytes);
const sockets = Array.from({length:concurrency}, () => new Redis({...endpoint, db, automaticDeserialization:false}));
const leader = sockets[0]!;
const samples:number[] = [];
const intervals:number[] = [];
let issued = 0, errors = 0;
try {
  assert.equal(await leader.set("hit",value),"OK");
  await Promise.all(sockets.map(c=>c.ping()));
  const before = await metrics(endpoint,db);
  const start = performance.now();
  await Promise.all(sockets.map(async c => {
    while (issued < 96_000 && performance.now()-start < 60_000 && !errors) {
      const first = issued;
      issued += batch;
      const t = performance.now();
      const p = c.pipeline();
      for (let i=0;i<batch;i++) {
        if ((i+first)%100 === 0) p.set("hit",value);
        else p.get("hit");
      }
      try {
        const replies = await p.exec();
        const now = performance.now();
        if (replies.length !== batch || replies.some((r,i) => r !== ((first+i)%100===0 ? "OK" : value))) errors+=batch;
        else {
          samples.push(now-t);
          const slot = Math.floor((now-start)/10000);
          intervals[slot] = (intervals[slot] ?? 0) + batch;
        }
      } catch { errors+=batch }
    }
  }));
  const elapsedMs = performance.now()-start;
  const after = await metrics(endpoint,db);
  assert.equal(await leader.del("hit"),1);
  samples.sort((a,b)=>a-b);
  const pct=(n:number)=>samples[Math.ceil(n*samples.length/100)-1];
  const usage = delta(before,after);
  const result={runtime:"deployed Cloudflare",startUtc,endUtc:new Date(),concurrency,batch,bytes,issued,sets:Math.ceil(issued/100),
    errors,elapsedMs,ops:samples.length*batch*1000/elapsedMs,p50:pct(50),p95:pct(95),p99:pct(99),
    completedPer10s:intervals,totalsBeforeDelete:after,...usage};
  console.log(result);
  await Bun.write("bench/results/steady.json",JSON.stringify(result,null,2)+"\n");
  assert.equal(errors,0);
  assert.equal(usage.rowsWritten,0);
  assert.equal(usage.kvWrites,0);
  assert.equal(usage.messages,issued/batch);
} finally { sockets.forEach(c=>c.close()) }
