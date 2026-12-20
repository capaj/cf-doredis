import { Redis, RedisDO } from "../../src/index";
import { executeBatch } from "../../src/rpc";
import { encodeUtf8 } from "../../src/types";
import { locationCodes } from "../duel/location";
import { cachePairs, rounds, trials, width, type Row, type Trial } from "./cases";

type Env = { DATABASE: DurableObjectNamespace<WriteDB>; BENCH_TOKEN: string };
const ttl = { ex: 1800, strict: true };
const fixed = "a".repeat(256);
const keys = Array.from({ length: width }, (_, i) => "batch:" + i);

export class WriteDB extends RedisDO {
  locate() { return locationCodes(); }

  counters() {
    const { rowsRead, rowsWritten, setAlarms, rpcBatches, boot } = this.meter!;
    return { rowsRead, rowsWritten, setAlarms, rpcBatches, boot };
  }

  setup() {
    this.store.sql.exec("CREATE TABLE IF NOT EXISTS control (id INTEGER PRIMARY KEY, val BLOB)");
    this.store.sql.exec("INSERT OR REPLACE INTO control (id,val) VALUES (1,?), (2,?)", encodeUtf8(fixed), encodeUtf8(fixed));
  }

  async raw(value: Uint8Array, sync: boolean) {
    const result = this.store.sql.exec("UPDATE control SET val = ? WHERE id = ?", value, sync ? 2 : 1);
    if (result.rowsWritten !== 1) throw new Error("Missing control row");
    if (sync) {
      const start = performance.now();
      await this.ctx.storage.sync();
      return performance.now() - start;
    }
  }

  async direct(value: Uint8Array) {
    const args = [encodeUtf8("SET"), encodeUtf8("direct"), value, encodeUtf8("EX"), encodeUtf8("1800"), encodeUtf8("STRICT")];
    const reply = await executeBatch(this, [args], false);
    return Array.isArray(reply) && reply[0] === "OK";
  }
}

async function sample(stub: DurableObjectStub<WriteDB>, trial: Trial, value: string) {
  using db = Redis.fromBinding(stub, { automaticDeserialization: false });
  const bytes = encodeUtf8(value);
  let syncMs: number | undefined;
  const start = performance.now();
  switch (trial) {
    case "raw": case "sync":
      syncMs = await stub.raw(bytes, trial === "sync");
      break;
    case "direct":
      if (!await stub.direct(bytes)) throw new Error("Direct SET failed");
      break;
    case "get":
      if (await db.get("anchor") !== fixed) throw new Error("GET failed");
      break;
    case "nx":
      if (await db.set("anchor", value, { ...ttl, nx: true }) !== null) throw new Error("NX failed");
      break;
    case "limit":
      if (!(await db.rateLimit("limit", { limit: 10000, windowMs: 1800000, strict: true })).success) throw new Error("Denied");
      break;
    case "automatic": case "multi": case "sequential": {
      const results = [];
      if (trial === "automatic") {
        results.push(...await Promise.all(keys.map(key => db.set(key, value, ttl))));
      } else if (trial === "multi") {
        const tx = db.multi();
        for (const key of keys) tx.set(key, value, ttl);
        results.push(...await tx.exec());
      } else {
        for (const key of keys) results.push(await db.set(key, value, ttl));
      }
      if (results.length !== width || results.some(v => v !== "OK")) throw new Error("Batch failed");
      break;
    }
    default: {
      const data = trial === "duplicate" || trial === "refresh" ? fixed : value;
      const options = trial === "keep" ? { keepTtl: true } : trial === "ttl" || trial === "refresh" ? ttl : {};
      if (await db.set(trial, data, {...options, strict: true}) !== "OK") throw new Error("SET failed");
    }
  }
  const ms = performance.now() - start;
  return syncMs === undefined ? { ms } : { ms, syncMs };
}

async function fill(stub: DurableObjectStub<WriteDB>, key: string, value: string) {
  using db = Redis.fromBinding(stub);
  if (await db.set(key, value, { ...ttl, nx: true }) !== "OK") throw new Error("Cache fill failed");
}

export default {
  async fetch(request, env, ctx) {
    if (!env.BENCH_TOKEN || request.method !== "POST" ||
        request.headers.get("authorization") !== "Bearer " + env.BENCH_TOKEN) return new Response(null, {status: 403});
    const {pathname} = new URL(request.url);
    const match = /^\/(\d)\/(locate|seed|\d{1,2}|await|background|verify)(?:\/([a-f0-9]{8})\/(\d{1,2}))?$/.exec(pathname);
    if (!match) return new Response(null, {status: 404});
    const name = "writes-" + match[1];
    const stub = () => env.DATABASE.getByName(name, Number(match[1]) % 2 ? { locationHint: "enam" } : {});
    if (match[2] === "locate") {
      const [worker, object] = await Promise.all([locationCodes(), stub().locate()]);
      return Response.json({ worker, object, name });
    }
    if (match[2] === "seed") {
      await stub().setup();
      using db = Redis.fromBinding(stub());
      const seed = db.multi().set("anchor", fixed, {ex: 900}).set("duplicate", fixed).set("set", fixed);
      for (const key of ["keep", "ttl", "refresh", "direct", ...keys]) seed.set(key, fixed, ttl);
      if ((await seed.exec()).some(v => v !== "OK")) throw new Error("Seed failed");
      return Response.json({ok: true});
    }
    if (match[2] === "await" || match[2] === "background" || match[2] === "verify") {
      if (!match[3] || Number(match[4]) > cachePairs) return new Response(null, {status: 400});
      const prefix = match[3] + ":" + match[4];
      const value = prefix.padEnd(256, "x");
      if (match[2] === "verify") {
        using db = Redis.fromBinding(stub());
        const values = await db.mget(prefix + ":await", prefix + ":background");
        return Response.json({ ok: values.length === 2 && values.every(v => v === value) });
      }
      const pending = fill(stub(), prefix + ":" + match[2], value);
      if (match[2] === "await") await pending;
      else ctx.waitUntil(pending);
      return Response.json({ value, ingress: request.cf?.colo });
    }
    const index = Number(match[2]);
    if (index > rounds) return new Response(null, {status: 400});
    const row = {} as Row;
    let before = await stub().counters();
    for (let i = 0; i < trials.length; i++) {
      const trial = trials[(index + i) % trials.length]!;
      const timing = await sample(stub(), trial, (index + trial).padEnd(256, "x"));
      const after = await stub().counters();
      if (before.boot !== after.boot) throw new Error("Object restarted");
      row[trial] = {
        ...timing, reads: after.rowsRead - before.rowsRead, writes: after.rowsWritten - before.rowsWritten,
        schedules: after.setAlarms - before.setAlarms, batches: after.rpcBatches - before.rpcBatches,
      };
      before = after;
    }
    return Response.json(row);
  },
} satisfies ExportedHandler<Env>;
