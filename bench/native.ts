import { strict as assert } from "node:assert";
import { Redis } from "../bridge/client";
import { local } from "./local";
import { delta, metrics, type Endpoint } from "./probe";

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
  async function measure<T>(op: string, label: string, writes: number, alarms = 0) {
    const before = await metrics(endpoint, db);
    const reply = await rpc<T>(op);
    const after = await metrics(endpoint, db);
    const cost = delta(before, after);
    counts[label] = {rowsRead: cost.rowsRead!, rowsWritten: cost.rowsWritten!, setAlarms: cost.setAlarms!};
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
    const first = await measure<Limit>("limit", "first", 2, 1);
    assert.deepEqual(first, {success: true, limit: 2, remaining: 1, reset: first.reset});
    assert.ok(Number.isSafeInteger(first.reset));
    assert.deepEqual(await measure("limit", "accepted", 1), {...first, remaining: 0});
    assert.deepEqual(await measure("limit", "denied", 0), {...first, success: false, remaining: 0});
    const burst = await measure<Limit[]>("burst", "24 requests", 8);
    assert.equal(burst.filter(r => r.success).length, 7);
    assert.equal(new Set(burst.map(r => r.reset)).size, 1);
    assert.deepEqual(await measure("value", "value miss", 2), {v: 1});
    assert.deepEqual(await measure("value", "value hit", 0), {v: 1});
    assert.equal(await measure("compete", "intervening write", 2), "newer");
    for (const [label, expected] of [["16 concurrent misses", 1], ["16 hits", 0]] as const) {
      const result = await measure<{calls: number, values: {i: number}[]}>("load", label, expected * 2);
      assert.equal(result.calls, expected);
      assert.equal(result.values.length, 16);
      assert.equal(new Set(result.values.map(r => r.i)).size, 1);
      assert.ok(Number.isInteger(result.values[0]!.i));
    }
    assert.equal(await measure("recover", "loader recovery", 2), "ok");
    assert.deepEqual(await measure("binary", "binary", 2), [0, 255, 254, 128]);
    if (!Bun.argv.includes("--bounded")) {
      assert.equal(await measure("large", "8 MB RPC round trip", 1), 8_000_000);
    }
    const stats = (messages: number, commands: number) => ({connections: 1, messages, commands});
    const session = await measure<{quota: Limit}>("session", "mixed SDK session", 7);
    assert.deepEqual(session, {
      ok: "OK", id: "user", quota: {success: true, remaining: 4, limit: 5, reset: session.quota.reset},
      user: {name: "Ada"}, hits: [{name: "Ada"}, 1], counts: [1, 2], stats: stats(5, 9),
    });
    assert.deepEqual(await measure("session-reads", "dependent reads", 0), {
      user: {name: "Ada"}, n: 2, stats: stats(3, 3),
    });
    assert.deepEqual(await measure("session-parallel", "16 in flight", 16), {
      replies: Array.from({length: 16}, (_, i) => i + 1), stats: stats(16, 16),
    });
    assert.deepEqual(await measure("session-native", "native target", 3), {remaining: 3});
    const shared = await Promise.all(Array.from({length: 8}, () => rpc<{ran: boolean, value: string}>("shared")));
    assert.equal(shared.filter(r => r.ran).length, 1);
    assert.equal(new Set(shared.map(r => r.value)).size, 1);
    assert.equal(await rest.get("ip"), 2);
    assert.equal(await ws.get("burst"), 7);
    assert.deepEqual(await ws.getOrSet("value", () => "unused"), {v: 1});
    assert.equal(await rest.getOrSet("retry", () => "unused"), "ok");
    let loads = 0;
    const mixed = await Promise.all([ws, rest].map(client => client.getOrSet("mixed", async () => {
      loads++;
      await Bun.sleep(50);
      return "shared";
    }, {ex: 60})));
    assert.deepEqual(mixed, ["shared", "shared"]);
    assert.equal(loads, 1);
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
