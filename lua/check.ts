import { strict as assert } from "node:assert";
import { local } from "../bench/local";
import { redisServer } from "../bench/redis";
import { Redis } from "../bridge/client";

const {url, token, stop} = await local("lua", Number(process.env.LUA_TEST_PORT ?? 18627));
const clients = Array.from({length: 8}, (_, i) =>
  new Redis({url, token, transport: i % 2 ? "rest" : "websocket"}));
const [ws, rest] = clients;
try {
  assert(ws && rest);
  const script = `
    local n = redis.call("INCR", KEYS[1])
    if n == 1 then redis.call("EXPIRE", KEYS[1], ARGV[1]) end
    return n
  `;
  const sha = await ws.scriptLoad(script);
  assert.equal(await rest.get("limit"), null);
  const results = await Promise.all(Array.from({length:64}, (_, i) =>
    clients[i % clients.length]!.evalsha<[number], number>(sha, ["limit"], [60])));
  assert.deepEqual(results.sort((a,b) => a-b), Array.from({length:64}, (_,i) => i+1));
  assert((await rest.pttl("limit")) > 0);
  await assert.rejects(ws.eval('redis.call("SET",KEYS[1],"ok");error("boom")', ["x"]), /boom/);
  assert.equal(await rest.get("x"), "ok");
  await assert.rejects(rest.eval("pcall(function() while true do end end)", []), /instruction limit/);
  await assert.rejects(ws.eval('local s="a"; for i=1,26 do s=s..s end', []), /memory limit/);
  assert.equal(await ws.get("limit"), 64);
  console.log("Local workerd passed 64 concurrent EVALSHA calls over REST and WebSocket, TTL, partial commit and quota checks");

  type Meter = {boot:string; rowsRead:number; rowsWritten:number; kvReads:number; kvWrites:number; messages:number; setAlarms:number};
  async function snapshot(): Promise<Meter> {
    const response = await fetch(url + "/_metrics", {headers: {authorization:"Bearer " + token}});
    return await response.json() as Meter;
  }
  const getter = await ws.scriptLoad("return redis.call('GET',KEYS[1])");
  await ws.set("k", "value");
  for (const kind of ["get", "evalsha"]) {
    const before = await snapshot();
    const start = performance.now();
    const values = await Promise.all(Array.from({length:256},
      () => kind === "get" ? ws.get("k") : ws.evalsha(getter, ["k"])));
    const elapsed = performance.now() - start;
    const after = await snapshot();
    assert(values.every(value => value === "value"));
    assert.equal(before.boot, after.boot);
    console.log("Local workerd", kind, {
      commands:values.length, wallMs:elapsed, messages:after.messages - before.messages,
      rowsRead:after.rowsRead - before.rowsRead, rowsWritten:after.rowsWritten - before.rowsWritten,
      kvReads:after.kvReads - before.kvReads, kvWrites:after.kvWrites - before.kvWrites,
      setAlarms:after.setAlarms - before.setAlarms,
    });
  }

  const ref = await redisServer();
  const redis = new Bun.RedisClient("redis://127.0.0.1:" + ref.port);
  const raw = new Redis({url, token, automaticDeserialization:false});
  try {
    const scripts = [
      "return _VERSION",
      "return {true, false, 1, 1.9, -1.9, nil, 2}",
      "return redis.call('ECHO',1.3333333333333333)",
      "return redis.call('MGET', unpack(KEYS))",
      "return redis.call('INCR', KEYS[1])",
      "return redis.call('SET', KEYS[2], ARGV[1])",
      "return type(redis.pcall('INCR', KEYS[2]).err)",
      "return redis.call('MGET', unpack(KEYS))",
    ];
    for (const script of scripts) {
      const expected = await redis.send("EVAL", [script, "2", "a", "b", "foo"]);
      assert.deepEqual(await raw.eval(script, ["a", "b"], ["foo"]), expected);
    }
    const fail = 'redis.call("SET",KEYS[1],"committed"); error("stop")';
    await assert.rejects(redis.send("EVAL", [fail, "1", "k"]), /stop/);
    await assert.rejects(raw.eval(fail, ["k"]), /stop/);
    assert.equal(await raw.get("k"), await redis.get("k"));
    assert.equal(sha, await redis.send("SCRIPT", ["LOAD", script]));
    console.log("Matched script replies, error side effects and digest with", ref.version);
  } finally {
    raw.close();
    redis.close();
    await ref.stop();
  }
} finally {
  for (const client of clients) client.close();
  await stop();
}
