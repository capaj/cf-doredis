import { strict as assert } from "node:assert";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localBridge, startLocalWorker } from "../shim/local";
import { startShim } from "../shim/tcp-shim";

const build = await Bun.build({
  entrypoints: ["examples/worker.ts"], target: "browser", external: ["cloudflare:workers"], metafile: true,
});
assert.ok(build.success, build.logs.join("\n"));
const files = Object.keys(build.metafile!.inputs);
assert.ok(files.includes("src/do.ts"));
assert.deepEqual(files.filter(path => /^(bridge|shim|src\/tier)\//.test(path)), []);

const dir = await mkdtemp(join(tmpdir(), "doredis-"));
const config = "wrangler.jsonc";
async function visit(visits: number, cached: string) {
  const app = await startLocalWorker("examples/worker.ts", {}, config, dir);
  try {
    const response = await fetch(app.url);
    assert.deepEqual(await response.json(), {visits, cached});
    for (const path of ["/connect", "/db/demo/get/visits", "/_metrics"]) {
      assert.equal((await fetch(app.url + path)).status, 404);
    }
  } finally {
    await app.stop();
  }
}

async function edit() {
  const local = await localBridge("DATABASE", "demo", config, dir);
  try {
    const unauthorized = await fetch(new URL("/db/other/get/visits", local.upstream), {
      headers: {authorization: "Bearer " + local.authToken},
    });
    assert.equal(unauthorized.status, 401);
    const shim = startShim({port: 0, ...local, logger() {}});
    const client = new Bun.RedisClient("redis://127.0.0.1:" + shim.port);
    try {
      assert.equal(await client.get("visits"), "1");
      assert.equal(await client.get("demo:quota"), "1");
      const strict = await client.send("RATELIMIT", ["demo:quota", "60", "60000", "2", "STRICT"]);
      assert.deepEqual(strict.slice(0, 3), [1, 60, 57]);
      assert.equal(await client.get("demo:quota"), "3");
      assert.equal(await client.get("greeting"), "Hello from cf-doredis");
      assert.equal(await client.set("greeting", "edited via TCP"), "OK");
    } finally {
      client.close();
      await shim.stop();
    }
  } finally {
    await local.stop();
  }
}

try {
  const checks = await startLocalWorker("test/binding-app.ts", {}, config, dir);
  try {
    const response = await fetch(checks.url);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      writes: [1, 2, 1, 1],
      reads: [{key: 1}, ["b", "a"], ["a"], -0.75, "9223372036854775807"],
      stats: {connections: 1, messages: 6, commands: 1036},
    });
    const [fill, packed, expiry] = await Promise.all([
      fetch(new URL("/cache", checks.url)),
      fetch(new URL("/packed", checks.url), {method: "POST"}),
      fetch(new URL("/expiry", checks.url), {method: "POST"}),
    ]);
    assert.deepEqual(await fill.json(), {value: "kept", confirmed: "kept", calls: 1, ttl: -1});
    assert.deepEqual(await packed.json(), {values: 128, scanned: 128, dbsize: 128});
    assert.deepEqual(await expiry.json(), {alarm: null, kv: 1, rows: 0, kept: "x"});
  } finally {
    await checks.stop();
  }
  const restarted = await startLocalWorker("test/binding-app.ts", {}, config, dir);
  try {
    const hit = await fetch(new URL("/cache", restarted.url));
    assert.deepEqual(await hit.json(), {value: "kept", confirmed: "kept", calls: 0, ttl: -1});
    const packed = await fetch(new URL("/packed", restarted.url));
    assert.deepEqual(await packed.json(), {values: 128, scanned: 128, dbsize: 128});
    const expiry = await fetch(new URL("/expiry", restarted.url));
    assert.deepEqual(await expiry.json(), {alarm: null, kv: 1, rows: 0, kept: "x"});
  } finally {
    await restarted.stop();
  }
  await visit(1, "Hello from cf-doredis");
  await edit();
  await visit(2, "edited via TCP");
  console.log("Binding-only bundle and local Redis bridge shared SQLite state across restarts");
} finally {
  await rm(dir, {recursive: true, force: true});
}
