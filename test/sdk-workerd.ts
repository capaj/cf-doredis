import { strict as assert } from "node:assert";
import { Redis as Upstash } from "@upstash/redis";
import { local } from "../bench/local";
import { delta, metrics } from "../bench/probe";
import { Redis } from "../bridge/client";

const { url, token, stop } = await local("optimized", Number(Bun.env.DOREDIS_SDK_PORT ?? 19385));
const ws = new Redis({ url, token, db: "alpha" });
const rest = new Redis({ url: url + "/db/alpha", token, transport: "rest" });
const beta = new Redis({ url, token, db: "beta" });
const upstash = new Upstash({ url: url + "/db/alpha", token, retry: false });
try {
  assert.deepEqual(await Promise.all([ws.set("k", "a", { ex: 90 }), ws.get("k")]), ["OK", "a"]);
  assert.equal(ws.stats.messages, 1);
  assert.equal(await rest.get("k"), "a");
  assert.equal(await beta.get("k"), null);
  const before = await metrics({ url, token }, "alpha");
  assert.deepEqual(await upstash.pipeline().get("k").get("missing").exec(), ["a", null]);
  assert.equal(await ws.get("k"), "a");
  const reads = delta(before, await metrics({ url, token }, "alpha"));
  assert.equal(reads.rowsWritten, 0);
  assert.equal(reads.kvWrites, 0);
  assert.equal(reads.setAlarms, 0);
  assert.deepEqual(await upstash.multi().incr("n").get("n").exec(), [1, 1]);
  assert.deepEqual(await ws.multi().incr("n").get("n").exec(), [2, 2]);
  assert.equal(await rest.get("n"), 2);
  assert.equal(await beta.get("n"), null);
  const binary = Uint8Array.from({ length: 65536 }, (_, i) => i % 256);
  assert.equal(await ws.set("bin", binary), "OK");
  assert.deepEqual(await ws.getBuffer("bin"), binary);
  assert.deepEqual(await rest.getBuffer("bin"), binary);
  assert.deepEqual(await ws.command(["CONFIG", "GET", "proto-max-bulk-len"]), ["proto-max-bulk-len", 8_000_000]);
  const large = new Uint8Array(8_000_000).fill(0xff);
  large[0] = 0;
  large[large.length - 1] = 42;
  const start = await metrics({url, token}, "alpha");
  assert.equal(await ws.set("large", large), "OK");
  assert.deepEqual(await ws.getBuffer("large"), large);
  const largeWrite = delta(start, await metrics({url, token}, "alpha"));
  assert.equal(largeWrite.rowsWritten, 0);
  assert.equal(largeWrite.kvWrites, 1);
  assert.deepEqual(await rest.getBuffer("large"), large);
  const utf8 = "é".repeat(4_000_000);
  assert.equal(await rest.set("large", utf8, {ex: 120}), "OK");
  await assert.rejects(ws.set("large", new Uint8Array(8_000_001)), /transport limit/);
  await assert.rejects(rest.set("large", utf8 + "x"), /transport limit/);
  assert.equal(await ws.get("large"), utf8);
  assert.ok((await ws.pttl("large")) > 0);
  ws.close();
  assert.equal(await ws.get("k"), "a");
  assert.equal(ws.stats.connections, 2);
  assert.equal((await fetch(url + "/db/beta/get/k?db=alpha", {
    headers: { authorization: "Bearer " + token },
  })).status, 400);
  assert.equal((await fetch(url + "/db/alpha/get/k")).status, 401);
  assert.equal((await fetch(url + "/get/k", {headers: {
    "x-doredis-auth": token, "x-doredis-db": "alpha", "x-radish-db": "beta",
  }})).status, 400);
  const old = await fetch(url + "/get/k", {headers: {"x-radish-auth": token, "x-radish-db": "alpha"}});
  assert.deepEqual(await old.json(), {result: "a"});
  for (const protocol of ["doredis", "radish"]) {
    const socket = new WebSocket(url.replace(/^http/, "ws") + "/connect?db=alpha",
      [protocol, "auth." + Buffer.from(token).toString("base64url")]);
    try {
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error("Protocol negotiation failed"));
      });
      assert.equal(socket.protocol, protocol);
    } finally {
      socket.close();
    }
  }
  console.log("Local workerd SDK, stock Upstash REST, reconnect and isolation passed", { reads });
} finally {
  ws.close();
  rest.close();
  beta.close();
  await stop();
}

const scoped = await local("optimized", Number(Bun.env.DOREDIS_SDK_PORT ?? 19385), true);
const owner = new Redis({...scoped, db:"alpha"});
const other = new Redis({...scoped, db:"beta"});
try {
  assert.equal(await owner.set("same","alpha only"),"OK");
  await assert.rejects(other.get("same"));
  const headers = {authorization:"Bearer " + scoped.token};
  for (const path of ["/db/beta/get/same", "/get/same?db=unknown", "/_metrics?db=beta", "/get/same?db=constructor"]) {
    assert.equal((await fetch(scoped.url + path,{headers})).status,401);
  }
  assert.equal((await fetch(scoped.url+"/db/alpha/get/same",{headers})).status,200);
  console.log("Scoped tokens isolate WebSocket, REST and metrics access");
} finally {
  owner.close();
  other.close();
  await scoped.stop();
}
