import { $ } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLocalWorker } from "../shim/local";

const before = "dc77af9c08e756673399d9a1b2eceec1bf6fe376";
const dir = await mkdtemp(join(tmpdir(), "doredis-"));
const workers: Awaited<ReturnType<typeof startLocalWorker>>[] = [];

async function start(name: string, root: string) {
  const entry = join(dir, name + ".ts");
  await Bun.write(entry, `
    import { Redis } from ${JSON.stringify(join(root, "sdk/index.ts"))};
    export { RedisDO } from ${JSON.stringify(join(root, "src/do.ts"))};
    export default {
      async fetch(req, env) {
        const [size, batch, count] = new URL(req.url).pathname.slice(1).split("/").map(Number);
        using db = Redis.fromBinding(env.DATABASE.getByName("bench"), {automaticDeserialization:false});
        const data = "x".repeat(size);
        await db.set("key", data);
        const start = performance.now();
        for (let i = 0; i < count; i++) {
          if (batch === 1) {
            if (await db.get("key") !== data) throw new Error("Incorrect GET");
          } else {
            const p = db.pipeline();
            for (let j = 0; j < batch; j++) p.get("key");
            const replies = await p.exec();
            if (replies.length !== batch || replies.some(x => x !== data)) throw new Error("Incorrect pipeline");
          }
        }
        return Response.json(performance.now() - start);
      }
    };
  `);
  const result = await Bun.build({entrypoints: [entry], target: "browser", external: ["cloudflare:workers"], minify: true});
  if (!result.success) throw new AggregateError(result.logs);
  const bytes = new Uint8Array(await result.outputs[0]!.arrayBuffer());
  console.log(name, {minified: bytes.length, gzip: Bun.gzipSync(bytes).length});
  const config = join(dir, name + ".json");
  await Bun.write(config, JSON.stringify({
    name: "doredis-" + name, main: entry, compatibility_date: "2026-12-01",
    durable_objects: {bindings: [{name:"DATABASE", class_name:"RedisDO"}]},
    migrations: [{tag:"v1", new_sqlite_classes:["RedisDO"]}],
  }));
  const worker = await startLocalWorker(entry, {}, config, join(dir, name));
  workers.push(worker);
  return async (size: number, batch: number, count: number) => {
    const response = await fetch(worker.url + "/" + [size, batch, count].join("/"));
    if (!response.ok) throw new Error((await response.text()).slice(0, 500));
    return await response.json() as number;
  };
}

try {
  await $`git archive ${before} src sdk | tar -xf - -C ${dir}`;
  const old = await start("previous", dir);
  const current = await start("embedded", process.cwd());
  for (const [size, batch, count] of [[256, 1, 200], [256, 16, 100], [4096, 16, 100], [65536, 1, 100]] as const) {
    const times = new Map([[old, [] as number[]], [current, [] as number[]]]);
    for (let i = 0; i <= 9; i++) {
      for (const run of i % 2 ? [current, old] : [old, current]) {
        const time = await run(size, batch, count);
        if (i) times.get(run)!.push(time);
      }
    }
    const median = (run: typeof old) => times.get(run)!.sort((a, b) => a - b)[4]!;
    console.log({size, batch, count, previousMs: median(old), embeddedMs: median(current)});
  }
} finally {
  for (const worker of workers) await worker.stop();
  await rm(dir, {recursive:true, force:true});
}
