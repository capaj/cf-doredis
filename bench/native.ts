import { strict as assert } from "node:assert";
import { Redis } from "../bridge/client";
import { local } from "./local";
import { delta, metrics, wire, type Endpoint } from "./probe";

async function check(endpoint: Endpoint, sessionsOnly = false) {
  const {url, token} = endpoint;
  const db = "native-" + crypto.randomUUID();
  const rest = new Redis({url, token, db, transport: "rest"});
  const ws = new Redis({url, token, db});
  const counts: Record<string, Record<string, number>> = {};
  async function rpc<T>(op: string) {
    const res = await fetch(url + "/rpc/" + op + "?db=" + db, {
      method: "POST", headers: {authorization: "Bearer " + token}, redirect: "error", signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(op + " failed " + res.status + " " + (await res.text()).slice(0, 400));
    return await res.json() as T;
  }
  async function measure<T>(op: string, label: string, writes: number, alarms = 0, kvWrites = 0) {
    const before = await metrics(endpoint, db);
    const reply = await rpc<T>(op);
    const after = await metrics(endpoint, db);
    const cost = delta(before, after);
    counts[label] = {rowsRead: cost.rowsRead!, rowsWritten: cost.rowsWritten!, setAlarms: cost.setAlarms!,
      kvReads: cost.kvReads!, kvWrites: cost.kvWrites!};
    assert.equal(counts[label]!.kvWrites, kvWrites, label + " KV writes");
    assert.equal(cost.rowsWritten, writes, label + " SQL writes");
    assert.equal(cost.setAlarms, alarms, label + " alarm writes");
    assert.equal(cost.alarms, 0);
    if (op.startsWith("session")) {
      const sample = counts[label]!;
      for (const key of ["rpcSessions", "rpcBatches", "rpcCommands"]) sample[key] = after[key]! - before[key]!;
      assert.equal(sample.rpcSessions, 1);
      assert.deepEqual([cost.connections, cost.messages, cost.rest], [0, 0, 0]);
      if (op !== "session-native") {
        assert.deepEqual((reply as {stats: object}).stats, {
          connections: sample.rpcSessions, messages: sample.rpcBatches, commands: sample.rpcCommands,
        });
      }
    }
    return reply;
  }
  try {
    if (sessionsOnly) {
      const start = new Date();
      const sessions = 32, perSession = 16;
      for (let i = 0; i < sessions; i++) {
        assert.deepEqual(await rpc("session-parallel"), {
          replies: Array.from({length: perSession}, (_, j) => i * perSession + j + 1),
          stats: {connections: 1, messages: perSession, commands: perSession},
        });
      }
      const sample = {start, end: new Date(), sessions, batches: sessions * perSession, commands: sessions * perSession};
      console.log(sample);
      return sample;
    }
    type Limit = Awaited<ReturnType<Redis["rateLimit"]>>;
    const first = await measure<Limit>("limit", "first", 0, 1, 2);
    assert.deepEqual(first, {success: true, limit: 2, remaining: 1, reset: first.reset});
    assert.ok(Number.isSafeInteger(first.reset));
    assert.deepEqual(await measure("limit", "accepted", 0, 0, 1), {...first, remaining: 0});
    assert.deepEqual(await measure("limit", "denied", 0), {...first, success: false, remaining: 0});
    const strict = await measure<Limit>("strict", "strict first", 2);
    assert.deepEqual(await measure("strict", "strict accepted", 1), {...strict, remaining: 0});
    assert.deepEqual(await measure("strict", "strict denied", 0), {...strict, success: false, remaining: 0});
    const burst = await measure<Limit[]>("burst", "24 requests", 0, 0, 8);
    assert.equal(burst.filter(r => r.success).length, 7);
    assert.equal(new Set(burst.map(r => r.reset)).size, 1);
    assert.deepEqual(await measure("value", "value miss", 0, 0, 2), {v: 1});
    assert.deepEqual(await measure("value", "value hit", 0), {v: 1});
    assert.deepEqual(await measure("strict-value", "strict value miss", 2), {v: 2});
    assert.deepEqual(await measure("strict-value", "strict value hit", 0), {v: 2});
    assert.equal(await measure("strict-loader", "strict loader miss", 2), "loaded");
    assert.equal(await measure("persistent", "persistent miss", 0, 0, 1), "keep");
    assert.equal(await measure("compete", "intervening write", 0, 0, 2), "newer");
    for (const [label, expected] of [["16 concurrent misses", 1], ["16 hits", 0]] as const) {
      const result = await measure<{calls: number, values: {i: number}[]}>("load", label, 0, 0, expected * 2);
      assert.equal(result.calls, expected);
      assert.equal(result.values.length, 16);
      assert.equal(new Set(result.values.map(r => r.i)).size, 1);
      assert.ok(Number.isInteger(result.values[0]!.i));
    }
    assert.equal(await measure("recover", "loader recovery", 0, 0, 2), "ok");
    assert.deepEqual(await measure("binary", "binary", 0, 0, 2), [0, 255, 254, 128]);
    if (!Bun.argv.includes("--bounded")) {
      assert.equal(await measure("large", "8 MB RPC round trip", 0, 0, 1), 8_000_000);
      assert.equal(await measure("large-cache", "8 MB cache round trip", 0, 0, 1), 8_000_000);
      assert.equal(await ws.del("large-cache"), 1);
    }
    const stats = (messages: number, commands: number) => ({connections: 1, messages, commands});
    const session = await measure<{quota: Limit}>("session", "mixed SDK session", 2, 0, 5);
    assert.deepEqual(session, {
      ok: "OK", id: "user", quota: {success: true, remaining: 4, limit: 5, reset: session.quota.reset},
      user: {name: "Ada"}, hits: [{name: "Ada"}, 1], counts: [1, 2], stats: stats(5, 9),
    });
    assert.deepEqual(await measure("session-reads", "dependent reads", 0), {
      user: {name: "Ada"}, n: 2, stats: stats(3, 3),
    });
    assert.deepEqual(await measure("session-parallel", "16 in flight", 0, 0, 16), {
      replies: Array.from({length: 16}, (_, i) => i + 1), stats: stats(16, 16),
    });
    assert.deepEqual(await measure("session-native", "native target", 0, 0, 3), {remaining: 3});
    assert.deepEqual(await measure("writes", "SET, INCR, GET", 0, 0, 2), ["OK", 42, 42]);
    assert.deepEqual(await measure("writes-strict", "strict SET, INCR, GET", 2), ["OK", 42, 42]);
    assert.deepEqual(await measure("writes-mixed", "mixed modes", 0, 0, 3), [43, 43, 51, 51]);
    assert.deepEqual(await measure("rewrite", "move TTL marker", 0, 0, 5), ["OK", 1, 2]);
    assert.deepEqual(await measure("expiry", "separate expiry edits", 0, 0, 6), ["OK", 1, 2, 1, 0, 2, 0]);
    assert.deepEqual(await measure("expiry-strict", "strict EXPIRE, INCR", 0, 0, 3), [1, 3]);
    const shared = await Promise.all(Array.from({length: 8}, () => rpc<{ran: boolean, value: string}>("shared")));
    assert.equal(shared.filter(r => r.ran).length, 1);
    assert.equal(new Set(shared.map(r => r.value)).size, 1);
    assert.equal(await rest.get("ip"), 2);
    assert.equal(await ws.get("burst"), 7);
    assert.deepEqual(await ws.getOrSet("value", () => "unused", {strict: true}), {v: 1});
    assert.deepEqual(await rest.getOrSet("value", "ignored", {strict: true}), {v: 1});
    assert.deepEqual(await rest.getOrSet("strict-value", "ignored"), {v: 2});
    assert.equal(await ws.pttl("persistent"), -1);
    assert.deepEqual(await ws.pipeline().getOrSet("p:cache", "fast", {px: 120000})
      .getOrSet("p:cache", "strict", {strict: true}).get("p:cache").exec(), ["fast", "fast", "fast"]);
    assert.deepEqual(await rest.multi().getOrSet("tx:cache", "tx").get("tx:cache")
      .getOrSet("p:cache", "ignored").exec(), ["tx", "tx", "fast"]);
    assert.equal(await rest.getOrSet("retry", () => "unused"), "ok");
    let loads = 0;
    const mixed = await Promise.all([ws, rest].map(client => client.getOrSet("mixed", async () => {
      loads++;
      await Bun.sleep(50);
      return "shared";
    }, {ex: 60})));
    assert.deepEqual(mixed, ["shared", "shared"]);
    assert.equal(loads, 1);
    const options = { limit: 5, windowMs: 120_000 };
    const strictUpdate = await rest.rateLimit("ip", {...options, strict: true, cost: 2});
    assert.deepEqual(strictUpdate, {success: true, limit: 5, remaining: 1, reset: first.reset});
    assert.deepEqual(await ws.multi().rateLimit("ip", options).get("ip").exec(),
      [{...strictUpdate, remaining: 0}, 5]);
    assert.deepEqual(await ws.rateLimit("ip", {...options, strict: true}),
      {...strictUpdate, success: false, remaining: 0});
    const watcher = await wire(endpoint, db);
    try {
      const read = async (command: string) => new TextDecoder().decode(await watcher.send(command));
      for (const [command, expected] of [["SET writes 1 NX", "*1\r\n$2\r\n51\r\n"],
                                        ["INCR writes", "*-1\r\n"], ["SET writes 4", "*-1\r\n"],
                                        ["EXPIRE writes 100 XX", "*1\r\n$1\r\n4\r\n"], ["GETEX writes", "*1\r\n$1\r\n4\r\n"],
                                        ["EXPIRE writes 100", "*-1\r\n"], ["PERSIST writes", "*-1\r\n"]] as const) {
        assert.equal(await read("WATCH writes"), "+OK\r\n");
        assert.equal(await read("MULTI"), "+OK\r\n");
        assert.equal(await read("GET writes"), "+QUEUED\r\n");
        await rest.command(command.split(" "));
        assert.equal(await read("EXEC"), expected);
      }
      assert.equal(await read("WATCH watched-cache"), "+OK\r\n");
      assert.equal(await read("MULTI"), "+OK\r\n");
      assert.equal(await read("GET watched-cache"), "+QUEUED\r\n");
      assert.equal(await rest.getOrSet("watched-cache", "value"), "value");
      assert.equal(await read("EXEC"), "*-1\r\n");
      assert.equal(await read("WATCH persistent"), "+OK\r\n");
      assert.equal(await read("MULTI"), "+OK\r\n");
      assert.equal(await read("GET persistent"), "+QUEUED\r\n");
      assert.equal(await ws.getOrSet("persistent", () => "unused"), "keep");
      assert.equal(await read("EXEC"), "*1\r\n$4\r\nkeep\r\n");
      for (const [limit, expected] of [[5, "*1\r\n$1\r\n5\r\n"], [6, "*-1\r\n"]] as const) {
        assert.equal(await read("WATCH ip"), "+OK\r\n");
        assert.equal(await read("MULTI"), "+OK\r\n");
        assert.equal(await read("GET ip"), "+QUEUED\r\n");
        assert.equal((await rest.rateLimit("ip", {...options, limit})).success, limit === 6);
        assert.equal(await read("EXEC"), expected);
      }
    } finally { watcher.close() }
    if (!Bun.argv.includes("--bounded")) {
      await assert.rejects(ws.multi().rateLimit("ip", {...options, limit: 7}).set("persistent", "rollback")
        .getOrSet("rollback", "rollback")
        .get("large").get("large").exec(), /internal error|exceeds/i);
      assert.equal(await rest.get("ip"), 6);
      assert.equal(await rest.get("persistent"), "keep");
      assert.equal(await rest.get("rollback"), null);
    }
    const binary = new Uint8Array([0, 255, 0, 254]);
    assert.deepEqual(await ws.pipeline().rateLimit(binary, options).get(binary).incr(binary)
      .get(binary).del(binary).exec().then(items => items.slice(1)), [1, 2, 2, 1]);
    assert.equal(await ws.get(binary), null);
    assert.ok(await ws.pttl("ip") > 0);
    const keys = await rest.keys("*");
    assert.equal(keys.length, await rest.dbsize());
    assert.ok(keys.includes("ip") && keys.includes("burst") && keys.includes("strict"));
    let cursor = "0";
    const seen: string[] = [];
    do {
      const [next, page] = await ws.scan(cursor, {count: 1, type: "string"});
      cursor = String(next);
      seen.push(...page);
      assert.ok(seen.length <= keys.length);
    } while (cursor !== "0");
    assert.deepEqual(seen.sort(), keys.sort());
    await ws.flushdb();
    assert.equal(await rest.dbsize(), 0);
    assert.equal(await rest.get("ip"), null);
    console.log("Native checks passed");
    console.table(counts);
    return counts;
  } finally {
    ws.close();
    rest.close();
  }
}

if (Bun.argv.includes("--bounded")) {
  const url = (await Bun.file(".bench/native/origin").text()).trim();
  if (!/^https:\/\/cf-doredis-native-[a-f0-9]{8}\.[a-z0-9-]+\.workers\.dev$/.test(url)) throw Error("Unexpected origin");
  const {DOREDIS_AUTH_TOKEN: token} = await Bun.file(".bench/native/secrets.json").json();
  const sessionsOnly = Bun.argv.includes("--sessions-only");
  const counts = await check({url, token}, sessionsOnly);
  if (Bun.argv.includes("--record")) {
    const sample = {measuredAt: new Date().toISOString(), target: "Cloudflare Workers + SQLite Durable Object", counts};
    const file = sessionsOnly ? "rpc-sessions" : "native";
    await Bun.write("bench/results/" + file + ".json", JSON.stringify(sample, null, 2) + "\n");
  }
} else {
  const localWorker = await local("native", Number(Bun.env.DOREDIS_NATIVE_PORT ?? 19386));
  try { await check(localWorker, Bun.argv.includes("--sessions-only")) } finally { await localWorker.stop() }
}
