export type Mode = "single" | "pipeline" | "auto";
type Workload = "mix" | "api" | "session" | "limiter" | "counter" | "expiry" | "overwrite";
export type Command = [string, ...string[]];
export type Case = { workload: Workload; bytes: number; read: number; concurrency: number; mode: Mode };

export function matrix(full: boolean) {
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
  return cases;
}

export function workloadRequests(c: Case, minimum: number, value: string) {
  const {workload, bytes, mode, concurrency, read} = c;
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
  return {limiter, size, n, batches, requests};
}
