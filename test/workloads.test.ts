import { expect, test } from "bun:test";
import { matrix, workloadRequests } from "../bench/workloads";

test("the full benchmark crosses every size, ratio, concurrency and batching mode", () => {
  const cases = matrix(true);
  expect(cases).toHaveLength(424);
  const mixes = new Set(cases.filter(c=>c.workload==="mix").map(c=>[c.bytes,c.read,c.concurrency,c.mode].join()));
  expect(mixes.size).toBe(360);
  for (const bytes of [64,256,1024,4096,65536]) {
    for (const read of [100,99,95,90,50,0]) {
      for (const concurrency of [1,10,50,100]) {
        for (const mode of ["single","pipeline","auto"]) expect(mixes.has([bytes,read,concurrency,mode].join())).toBe(true);
      }
    }
  }
});

test("bounded cases use the requested read mix, limit commands and never flush a remote database", () => {
  for (const c of matrix(true)) {
    const {requests, n, batches} = workloadRequests(c,1000,"payload");
    expect(n).toBe(1000);
    expect(batches).toBeGreaterThanOrEqual(c.concurrency);
    const commands = requests.flat();
    expect(commands).toHaveLength(n);
    expect(commands.filter(a=>a[0]==="GET")).toHaveLength(10*c.read);
    expect(commands.every(a=>["GET","SET","INCR","EXPIRE"].includes(a[0]) && a[1])).toBe(true);
    if (c.workload==="limiter") expect(requests[0]).toEqual([["INCR","window"],["EXPIRE","window","900","NX"]]);
  }
});
