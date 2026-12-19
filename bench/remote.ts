import { strict as assert } from "node:assert";
import { Redis } from "../bridge/client";
import { delta, metrics, probe, wire } from "./probe";

const url = Bun.env.DOREDIS_URL, token = Bun.env.DOREDIS_AUTH_TOKEN;
if (!url || !url.startsWith("https://") || !token || !Bun.argv.includes("--bounded")) {
  throw new Error("Provide DOREDIS_URL, DOREDIS_AUTH_TOKEN and --bounded for a disposable instrumented test deployment");
}
const endpoint = {url,token};
const db = "remote-"+crypto.randomUUID();
const startUtc = new Date();
const health = await fetch(url + "/health");
const colo = health.headers.get("cf-ray")?.split("-").at(-1);
assert(health.ok);
const rows = await probe(endpoint);
const clients: Redis[] = [];
function client(transport: "rest" | "websocket" = "websocket") {
  const c = new Redis({...endpoint, db, transport, automaticDeserialization:false});
  clients.push(c);
  return c;
}

const value = "x".repeat(256);
const cases: object[] = [];
async function measure(mode:"single"|"pipeline"|"auto"|"rest"|"write", concurrency:number, batch:number, iterations:number, seconds = 0) {
  const pool = Array.from({length:concurrency},()=>client(mode === "rest" ? "rest" : "websocket"));
  await Promise.all(pool.map(c=>c.ping()));
  const sample:number[]=[];
  const from = await metrics(endpoint,db);
  let errors=0, issued=0;
  const start = performance.now();
  await Promise.all(pool.map(async c=>{
    for (let i=0; i<iterations; i++) {
      if(seconds && performance.now()-start >= seconds*1000) break;
      const t=performance.now();
      issued+=batch;
      try {
        let answers: unknown[];
        if (mode==="pipeline") {
          const p=c.pipeline();
          for(let j=0;j<batch;j++) p.get("x");
          answers=await p.exec();
        } else if(mode==="write") answers=[await c.set("x",value)];
        else answers=await Promise.all(Array.from({length:batch},()=>c.get("x")));
        if(answers.length!==batch || answers.some(v=>v!==(mode==="write"?"OK":value))) errors+=batch;
        else sample.push(performance.now()-t);
      } catch {
        errors+=batch;
        break;
      }
    }
  }));
  const elapsedMs=performance.now()-start;
  const stats=delta(from,await metrics(endpoint,db));
  sample.sort((a,b)=>a-b);
  const p=(n:number)=>sample[Math.ceil(sample.length*n/100)-1] ?? null;
  const result={mode,concurrency,batch,issued,errors,elapsedMs,ops:(issued-errors)*1000/elapsedMs,p50:p(50),p95:p(95),p99:p(99),...stats};
  console.log(result);
  cases.push(result);
  pool.forEach(c=>c.close());
}

try {
  const main=client();
  let time=performance.now();
  assert.equal(await main.set("x",value),"OK");
  const firstSetWithConnectMs=performance.now()-time;
  await measure("single",1,1,80);
  await measure("write",1,1,40);
  await measure("rest",1,1,30);
  await measure("auto",1,16,80);
  await measure("pipeline",1,16,80);
  await measure("single",6,1,650,12);
  await measure("pipeline",6,16,650,12);
  const counterClients=Array.from({length:8},()=>client());
  const increments=await Promise.all(counterClients.flatMap(c=>Array.from({length:16},()=>c.incr("counter"))));
  assert.equal(new Set(increments).size,128);
  assert.equal(await main.get("counter"),"128");
  counterClients.forEach(c=>c.close());
  main.close();
  time=performance.now();
  assert.equal(await main.get("x"),value);
  const reconnectMs=performance.now()-time;
  main.close();
  const socket=await wire(endpoint,db);
  const cmd=async(q:string)=>new TextDecoder().decode(await socket.send(q));
  const id=await cmd("CLIENT ID");
  assert.equal(await cmd("SET wake alive EX 120"),"+OK\r\n");
  assert.equal(await cmd("MULTI\r\nGET wake"),"+OK\r\n+QUEUED\r\n");
  const before=await metrics(endpoint,db);
  const idleMs=30000;
  await Bun.sleep(idleMs);
  time=performance.now();
  const result=await cmd("EXEC");
  const wakeMs=performance.now()-time;
  assert.equal(result,"*1\r\n$5\r\nalive\r\n");
  assert.equal(await cmd("CLIENT ID"),id);
  const after=await metrics(endpoint,db);
  socket.close();
  const idle={idleMs,wakeMs,constructorChanged:before.boot!==after.boot,queuedExecAndIdPreserved:true,
    pendingAlarmPreserved:before.scheduled===after.scheduled,before,after};
  await main.flushdb();
  const output={runtime:"deployed Cloudflare",colo,startUtc,endUtc:new Date(),rows,firstSetWithConnectMs,
    reconnectMs,concurrentIncrements:increments.length,idle,cases};
  await Bun.write("bench/results/deployed.json",JSON.stringify(output,null,2)+"\n");
  console.log(idle);
  if(cases.some(c=>("errors" in c && c.errors))) process.exitCode=1;
} finally {clients.forEach(c=>c.close())}
