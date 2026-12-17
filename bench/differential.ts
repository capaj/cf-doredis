import { startShim } from "../shim/tcp-shim";
import { compareEdges, compareRedis } from "../test/differential";
import { local } from "./local";
import { redisServer } from "./redis";

const commands = Number(Bun.env.COMMANDS ?? 2000);
const seeds = (Bun.env.SEEDS ?? "1,2,3,4,5,6,7,8,9,10").split(",").map(Number);
if (![...seeds,commands].every(n=>Number.isSafeInteger(n) && n>=0) || !commands) throw new Error("Invalid SEEDS or COMMANDS");
const server = await local("optimized",18422);
try {
  const redis = await redisServer();
  try {
    const shim = startShim({port:0,upstream:server.url+"/connect?db=diff",authToken:server.token,logger(){},statsIntervalMs:0});
    try {
      const ref = "127.0.0.1:" + redis.port, sut = "127.0.0.1:" + shim.port;
      const exactChecks = await compareEdges(ref,sut);
      const runs = [];
      for(const seed of seeds) {
        const { commandsRun, divergences, relaxedHits } = await compareRedis({
          ref, sut, seed, commands, timeoutMs:5000, maxDivergences:5, verbose:false,
        });
        if (divergences) throw new Error("Differential test failed for seed " + seed);
        runs.push({seed,commandsRun,divergences,relaxedHits:Object.fromEntries(relaxedHits)});
      }
      const result = {runtime:"local workerd via TCP shim",reference:redis.version,commands,exactChecks,
        compared:runs.reduce((n,x)=>n+x.commandsRun,0),runs};
      console.log(result);
      if (Bun.argv.includes("--record")) {
        await Bun.write("bench/results/differential.json",JSON.stringify(result,null,2)+"\n");
      }
    } finally { await shim.stop() }
  } finally { await redis.stop() }
} finally { await server.stop() }
