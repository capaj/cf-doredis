import { startShim } from "../shim/tcp-shim";
import { local } from "./local";
import { redisServer } from "./redis";

const server = await local("optimized",18422);
try {
  const ref = await redisServer();
  const shim = startShim({port:0,upstream:server.url+"/connect?db=diff",authToken:server.token,logger(){},statsIntervalMs:0});
  try {
    console.log(ref.version);
    for(const seed of (Bun.env.SEEDS ?? "1,2,3,4,5,6,7,8,9,10").split(",")) {
      const proc = Bun.spawn(["bun","test/differential.ts","--ref","127.0.0.1:"+ref.port,"--sut","127.0.0.1:"+shim.port,
        "--seed",seed,"--commands",Bun.env.COMMANDS ?? "2000"], {stdout:"inherit",stderr:"inherit"});
      if(await proc.exited) throw new Error("Differential test failed for seed "+seed);
    }
  } finally {await shim.stop(); await ref.stop()}
} finally {await server.stop()}
