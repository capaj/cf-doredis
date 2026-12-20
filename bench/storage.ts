import { strict as assert } from "node:assert";
import { Redis } from "../bridge/client";
import type { MetaLayout } from "../src/schema";
import { local } from "./local";
import { delta, metrics, probe, type Endpoint } from "./probe";

function randomBytes(length: number, seed: number) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    bytes[i] = seed & 255;
  }
  return bytes;
}

async function sample(endpoint: Endpoint, layout: MetaLayout, bytes: number, shuffled: boolean, strict = true) {
  const db = "storage-" + crypto.randomUUID();
  const c = new Redis({ ...endpoint, db, automaticDeserialization: false });
  const keys = shuffled ? 4096 : bytes === 65536 ? 64 : 1024;
  const key = (i: number) => "cache:item:" + String(shuffled ? i * 2063 % keys : i).padStart(6, "0");
  const step = bytes === 65536 ? 8 : 64;
  const size = () => metrics(endpoint, db);
  const batch = async (count: number, mode: "insert" | "overwrite" | "get") => {
    for (let i = 0; i < count; i += step) {
      const p = c.pipeline();
      for (let j = i; j < i + step; j++) {
        if (mode === "get") p.getBuffer(key(j));
        else p.set(key(j), randomBytes(bytes, j + (mode === "insert" ? 1 : keys + 1)), {strict});
      }
      const replies = await p.exec();
      assert.equal(replies.length, step);
      replies.forEach((v, j) => {
        if (mode === "get") assert.deepEqual(v, randomBytes(bytes, keys + i + j + 1));
        else assert.equal(v, "OK");
      });
    }
  };
  try {
    await c.ping();
    const empty = await size();
    assert.equal(empty.layout, layout);
    await batch(keys, "insert");
    const filled = await size();
    const edits = bytes === 1024 ? keys : step;
    await batch(edits, "overwrite");
    const updated = await size();
    await batch(edits, "get");
    const done = await size();
    const insert = delta(empty, filled), overwrite = delta(filled, updated), get = delta(updated, done);
    assert.equal(insert.rowsWritten, strict ? keys : 0);
    assert.equal(overwrite.rowsWritten, strict ? edits : 0);
    assert.equal(insert.kvWrites, strict ? 0 : keys);
    assert.equal(overwrite.kvWrites, strict ? 0 : edits);
    assert.equal(get.rowsWritten, 0);
    assert.equal(get.kvWrites, 0);
    assert.equal(get.rowsRead, strict ? edits : 0);
    if (!strict && bytes === 1024) assert(get.kvReads! >= edits && get.kvReads! < edits * 1.25);
    else assert.equal(get.kvReads, strict ? 0 : edits);
    assert.equal(done.setAlarms, 0);
    assert.equal(await c.dbsize(), keys);
    const expansion = (filled.bytes! - empty.bytes!) / (keys * bytes);
    if (layout === "integer" && bytes === 1024) assert(expansion > 1 && expansion < 2);
    return {
      bytes, keys, shuffled, edits, emptyBytes: empty.bytes, filledBytes: filled.bytes, updatedBytes: updated.bytes,
      expansion, insert, overwrite, get,
    };
  } finally {
    await c.flushdb().finally(() => c.close());
  }
}

async function collisions(endpoint: Endpoint) {
  const db = "collisions-" + crypto.randomUUID();
  const c = new Redis({ ...endpoint, db, automaticDeserialization: false });
  const a = "user:162383", b = "user:379598";
  try {
    await c.ping();
    const before = await metrics(endpoint, db);
    const strict = {strict: true};
    const writes = await c.pipeline().set(a, "a", strict).set(b, "b", strict).set(b, "B", strict).exec();
    assert.deepEqual(writes, ["OK", "OK", "OK"]);
    const created = await metrics(endpoint, db);
    assert.deepEqual(await c.mget(a, b), ["a", "B"]);
    const reads = await metrics(endpoint, db);
    const [cursor, first] = await c.scan(0, { count: 1 });
    const [, second] = await c.scan(cursor, { count: 1 });
    assert.deepEqual([...first, ...second].sort(), [a, b]);
    assert.equal(await c.del(a), 1);
    assert.equal(await c.set(b, "after", strict), "OK");
    assert.equal(await c.set(a, "new", strict), "OK");
    assert.deepEqual(await c.mget(a, b), ["new", "after"]);
    assert.equal(await c.dbsize(), 2);
    const set = delta(before, created), get = delta(created, reads);
    assert.equal(set.rowsWritten, 3);
    assert.equal(get.rowsWritten, 0);
    return { set, get };
  } finally {
    await c.flushdb().finally(() => c.close());
  }
}

async function run(endpoint: Endpoint, layout: MetaLayout, deployed: boolean) {
  const startUtc = new Date();
  const storage = [];
  const fast = [];
  for (const [bytes, shuffle] of [
    [64, false], [256, false], [1024, false], [4096, false], [65536, false], [1024, true],
  ] as const) {
    const sampleData = await sample(endpoint, layout, bytes, shuffle);
    storage.push(sampleData);
    console.log(layout, bytes, sampleData.keys, sampleData.expansion, sampleData.insert.rowsWritten);
    if (!deployed && layout === "integer") {
      const kv = await sample(endpoint, layout, bytes, shuffle, false);
      fast.push(kv);
      console.log("fast KV", bytes, kv.keys, kv.expansion, kv.insert.kvWrites);
    }
  }
  const collision = await collisions(endpoint);
  const rows = await probe(endpoint);
  assert(!Object.keys(rows).some(k => k.endsWith("Mismatch")));
  const result = {
    runtime: deployed ? "deployed Cloudflare" : "local workerd", layout,
    startUtc, endUtc: new Date(), storage, ...(fast.length ? {fast} : {}), collision, rows,
  };
  const path = deployed ? `bench/results/storage-${layout}.json` : `.bench/storage-${layout}.json`;
  await Bun.write(path, JSON.stringify(result, null, 2) + "\n");
}

const [mode, layout] = Bun.argv.slice(2);
if (mode === "--bounded") {
  const { DOREDIS_URL: url, DOREDIS_AUTH_TOKEN: token } = Bun.env;
  if (!url?.startsWith("https://") || !token || (layout !== "integer" && layout !== "blob")) {
    throw new Error("Provide DOREDIS_URL, DOREDIS_AUTH_TOKEN and --bounded <integer|blob> for a disposable database");
  }
  await run({ url, token }, layout, true);
} else if (!mode) {
  for (const kind of ["blob", "integer"] as const) {
    const server = await local("optimized", 18439, false, kind);
    try { await run(server, kind, false) } finally { await server.stop() }
  }
} else throw new Error("Run without arguments locally or with --bounded <integer|blob> on a disposable deployment");
