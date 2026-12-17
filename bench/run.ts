import { mkdirSync, readFileSync } from "node:fs";
import { Redis } from "../sdk";
import { local, prepareBaseline, upstream } from "./local";
import { delta, metrics, type Endpoint } from "./probe";
import { redisServer } from "./redis";

type Mode = "single" | "pipeline" | "auto";
type Target = "upstream-bun" | "original" | "optimized" | "redis";
type Workload = "mix" | "api" | "session" | "limiter" | "counter" | "expiry" | "overwrite";
type Command = [string, ...string[]];
type Case = { workload: Workload; bytes: number; read: number; concurrency: number; mode: Mode };
const full = Bun.argv.includes("--full");
if (!full) mkdirSync(".bench",{recursive:true});
const minimum = Number(Bun.env.N ?? (full ? 200 : 100));
if(!Number.isSafeInteger(minimum) || minimum < 100 || minimum % 100 !== 0) throw new Error("N must be a positive multiple of 100");
const cases: Case[] = [];
const modes: Mode[] = ["single","pipeline","auto"];
for (const bytes of (full ? [64,256,1024,4096,65536] : [256])) {
  for (const read of (full ? [100,99,95,90,50,0] : [100,95,0])) {
    for (const concurrency of (full ? [1,10,50,100] : [1,10])) {
      for (const mode of modes) cases.push({workload:"mix",bytes,read,concurrency,mode});
    }
  }
}
for(const [workload,bytes,read] of [["api",4096,99],["session",256,95],["limiter",0,0],
  ["counter",0,0],["expiry",256,0],["overwrite",1024,0]] as const) {
  for(const concurrency of (full ? [1,10,50,100] : [10])) {
    for(const mode of modes) {
      if(workload === "limiter" && mode !== "pipeline") continue;
      cases.push({workload,bytes,read,concurrency,mode});
    }
  }
}

async function originalBun() {
  await prepareBaseline();
  const url = "http://127.0.0.1:18424";
  const proc = Bun.spawn(["bun","--preload","./bench/loopback.ts",".baseline/test/local-server.ts"],
    {env:{...Bun.env,PORT:"18424"},stdout:"ignore",stderr:"inherit"});
  for(let i=0;i<80 && proc.exitCode===null;i++) {
    await Bun.sleep(50);
    if((await fetch(url+"/health").catch(()=>null))?.ok) {
      return {url,token:"",pid:proc.pid,stop:async()=>{proc.kill();await proc.exited}};
    }
  }
  proc.kill();
  throw new Error("Could not start upstream server");
}

const ticks = Number(Bun.spawnSync(["getconf","CLK_TCK"]).stdout.toString());
function processes(pid:number, workerd:boolean) {
  if(!workerd) return [pid];
  const ps = Bun.spawnSync(["ps","-eo","pid=,ppid=,comm="]).stdout.toString().trim().split("\n").map(row=>row.trim().split(/\s+/));
  const descendants = new Set([pid]);
  for(let i=0;i<8;i++) for(const [id,parent] of ps) if(descendants.has(Number(parent))) descendants.add(Number(id));
  return ps.filter(([id,,name])=>descendants.has(Number(id)) && name==="workerd").map(row=>Number(row[0]));
}
function usage(pids:number[]) {
  if(!pids.length || !ticks) return {};
  let rss=0,cpu=0;
  try {
    for(const pid of pids) {
      const status = readFileSync("/proc/"+pid+"/status","utf8");
      const stat = readFileSync("/proc/"+pid+"/stat","utf8").split(" ");
      rss += Number(status.match(/VmRSS:\s+(\d+)/)?.[1])*1024;
      cpu += (Number(stat[13])+Number(stat[14]))*1000/ticks;
    }
  } catch {return {}}
  return {rss,cpu};
}

const db="matrix";
function adapter(endpoint:Endpoint | null, port:number, mode:Mode) {
  const auto = mode === "auto";
  const ws = endpoint ? new Redis({...endpoint, db, enableAutoPipelining:auto,automaticDeserialization:false}) : null;
  const tcp = !ws ? new Bun.RedisClient("redis://127.0.0.1:"+port,{autoReconnect:false,enableAutoPipelining:mode!=="single"}) : null;
  async function send(commands: Command[], atomic=false) {
    if (ws) {
      if (mode==="pipeline" || atomic) {
        const batch=atomic?ws.multi():ws.pipeline();
        for (const args of commands) batch.command(args);
        return batch.exec();
      }
      return Promise.all(commands.map(args=>ws.command(args)));
    }
    const group: Command[]=atomic?[["MULTI"],...commands,["EXEC"]]:commands;
    const replies=await Promise.all(group.map(([verb,...args])=>tcp!.send(verb,args)));
    return atomic ? replies.at(-1) as unknown[] : replies;
  }
  return {send,close(){ws?.close();tcp?.close()}};
}

async function suite(target:Target) {
  const ref = target==="redis" ? await redisServer() : null;
  const server = target==="upstream-bun" ? await originalBun() :
    target==="original" || target==="optimized" ? await local(target,18423) : null;
  const measured=target==="optimized" || target==="original";
  const get=()=>measured ? metrics(server!,db) : null;
  const clients = {single:adapter(server,ref?.port??0,"single"),pipeline:adapter(server,ref?.port??0,"pipeline"),auto:adapter(server,ref?.port??0,"auto")};
  const rows: object[]=[];
  try {
    const start=performance.now();
    await clients.single.send([["PING"]]);
    const connectPingMs=performance.now()-start;
    const pids=processes(server?.pid??ref!.pid,measured);
    const startUsage=usage(pids);
    let fixture="";
    for(const c of cases) {
      const {workload,bytes,read,concurrency,mode}=c;
      const value="x".repeat(bytes);
      const client=clients[mode];
      if(fixture!==workload+bytes) {
        fixture=workload+bytes;
        await clients.single.send([["FLUSHDB"]]);
        const ttl=workload==="api"||workload==="session";
        if(bytes) {
          for (let j=0;j<16;j+=8) await clients.pipeline.send(Array.from({length:8},(_,k):Command=>
            ["SET","k"+(j+k),value,...(ttl?["EX","900"]:[])]));
        }
      }
      await client.send([["PING"]]);
      const limiter=workload==="limiter";
      const size=limiter ? 2 : mode==="pipeline" ? (bytes === 65536 ? 4 : 8) : 1;
      const n = Math.max(minimum, size * concurrency);
      const batches=Math.ceil(n/size);
      const build=(i:number):Command[]=>{
        if(limiter) return [["INCR","window"],["EXPIRE","window","900","NX"]];
        return Array.from({length:Math.min(size,n-i)},(_,k):Command=>{
          const seq=i+k;
          const key="k"+((seq*7)%16);
          if(workload==="counter") return ["INCR","ctr"];
          if(workload==="expiry") return ["SET","exp"+seq,value,"PX","300000"];
          if(workload==="overwrite") return ["SET","k0",value];
          if((seq*37+13)%100<read) return ["GET",key];
          return workload==="mix" ? ["SET",key,value] : ["SET",key,value,"EX","900"];
        });
      };
      const requests=Array.from({length:batches},(_,i)=>build(i*size));
      const before=await get();
      const cpu=usage(pids);
      let errors=0,index=0;
      const samples:number[]=[];
      const t0=performance.now();
      await Promise.all(Array.from({length:Math.min(concurrency,batches)},async()=>{
        while(index<batches) {
          const args=requests[index++]!;
          const t=performance.now();
          try {
            const replies=await client.send(args,limiter);
            const ms=performance.now()-t;
            if(replies.length!==args.length || args.some(([verb],idx)=>verb==="GET" ? replies[idx]!==value :
              verb==="SET" ? replies[idx]!=="OK" : !Number.isInteger(Number(replies[idx])))) throw new Error("Unexpected reply");
            samples.push(ms);
          } catch(cause) {
            if(!errors) console.error(target,c,String(cause).slice(0,200));
            errors+=args.length;
          }
        }
      }));
      const elapsed=performance.now()-t0;
      const mem=usage(pids);
      const after=await get();
      const d=before&&after?delta(before,after):{};
      samples.sort((a,b)=>a-b);
      const p=(n:number)=>samples[Math.ceil(samples.length*n/100)-1]?.toFixed(4);
      const cpuMs=mem.cpu!==undefined&&cpu.cpu!==undefined ? mem.cpu-cpu.cpu : undefined;
      rows.push({target,...c,concurrency:Math.min(concurrency,batches),size,n,errors,ops:Math.round((n-errors)*1000/elapsed),
        p50:p(50),p95:p(95),p99:p(99),elapsedMs:elapsed.toFixed(3),cpuMs,rss:mem.rss,
        rowsRead:d.rowsRead,rowsWritten:d.rowsWritten,setAlarms:d.setAlarms,alarms:d.alarms,messages:d.messages,handlerMs:d.handlerMs});
      if(errors) throw new Error("Errors in measured case");
    }
    const csv=[Object.keys(rows[0]!).join(","),...rows.map(row=>Object.values(row).join(","))].join("\n")+"\n";
    const path = (full?"bench/results/matrix-":".bench/smoke-")+target;
    await Bun.write(path+".csv",csv);
    const summary={target,upstream,date:new Date(),bun:Bun.version,redis:ref?.version,connectPingMs,
      processes:pids.length,startUsage,endUsage:usage(pids),cases:rows.length,minimum};
    console.log(summary);
    await Bun.write(path+".json",JSON.stringify(summary,null,2)+"\n");
  } finally {
    for(const c of Object.values(clients)) c.close();
    await server?.stop();
    await ref?.stop();
  }
}

const targets: Target[] = ["upstream-bun","original","optimized","redis"];
if (Bun.env.TARGET && !targets.includes(Bun.env.TARGET as Target)) throw new Error("Unknown benchmark target");
for(const target of targets) {
  if(!Bun.env.TARGET || target===Bun.env.TARGET) await suite(target);
}
