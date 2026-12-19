import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function redisServer() {
  const built = ".bench/redis-7.4.11/src/redis-server";
  const executable = Bun.env.REDIS_SERVER ?? (await Bun.file(built).exists() ? built : "redis-server");
  const version = Bun.spawnSync([executable, "--version"]).stdout.toString().trim();
  const temp = await mkdtemp(join(tmpdir(),"doredis-ref-"));
  const listener = Bun.listen({hostname:"127.0.0.1",port:0,socket:{data(){}}});
  const port = listener.port;
  listener.stop(true);
  const proc = Bun.spawn([executable, "--port", String(port), "--bind", "127.0.0.1", "--save", "",
    "--appendonly", "no", "--databases", "1", "--dir", temp, "--logfile", join(temp, "redis.log")]);
  async function stop() {
    proc.kill();
    await proc.exited;
    await rm(temp,{recursive:true,force:true});
  }
  for(let i=0;i<100 && proc.exitCode===null;i++){
    await Bun.sleep(30);
    const log = await Bun.file(join(temp,"redis.log")).text().catch(()=>"");
    if(log.includes("Ready to accept connections")) return {port,version,stop,pid:proc.pid};
  }
  await stop();
  throw new Error("Unable to start private Redis");
}
