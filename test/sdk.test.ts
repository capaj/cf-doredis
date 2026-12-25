import { afterEach, expect, test } from "bun:test";
import { Redis as Upstash } from "@upstash/redis";
import { Redis, RedisError, TransportError, type RedisConfig } from "../bridge/client";
import { decodeFrame } from "../bridge/protocol";
import { handleRest } from "../bridge/rest";
import { SessionExecutor, type Peer } from "../bridge/session";
import { Store } from "../src/store";
import { FakeSqlStorage } from "./sqlite-adapter";

const dispose: Array<() => void> = [];
afterEach(() => {
  for (const close of dispose.splice(0).reverse()) close();
});

function fixture() {
  const sql = new FakeSqlStorage();
  const executor = new SessionExecutor({
    sql,
    store: new Store(sql),
    bucket: null,
    peers: () => [],
    atomically: (run) => sql.db.transaction(run)(),
  });
  const control = { dropReply: false, silence: false, frames: 0, requests: 0 };
  const server = Bun.serve<{ peer?: Peer }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      if (new URL(req.url).pathname === "/connect") {
        const protocols = req.headers.get("sec-websocket-protocol")?.split(/, */);
        if (protocols?.includes("radish") && protocols.includes("auth.dGVzdA") &&
            srv.upgrade(req, { headers: { "Sec-WebSocket-Protocol": "radish" }, data: {} })) return;
        return new Response("Unauthorized", { status: 401 });
      }
      if (req.headers.get("Authorization") !== "Bearer test") return new Response(null, { status: 401 });
      control.requests++;
      return handleRest(req, executor).then((reply) =>
        control.dropReply ? new Response(null, { status: 503 }) : reply,
      );
    },
    websocket: {
      open(ws) {
        let attachment: unknown = null;
        const peer: Peer = {
          send(bytes) {
            if (control.dropReply) ws.close(1011, "reply lost");
            else if (!control.silence) ws.send(bytes as Uint8Array);
          },
          close: () => ws.close(),
          serializeAttachment: (state) => { attachment = state; },
          deserializeAttachment: () => attachment,
        };
        ws.data.peer = peer;
        executor.open(peer);
      },
      async message(ws, message) {
        control.frames++;
        if (typeof message === "string") throw new Error("Expected RESP2 bytes");
        await executor.message(ws.data.peer!, message, Date.now());
      },
      close(ws) { if (ws.data.peer) executor.close(ws.data.peer); },
    },
  });
  dispose.push(() => { void server.stop(true); });
  const url = `http://127.0.0.1:${server.port}`;
  function client(opts: Partial<RedisConfig> = {}) {
    const redis = new Redis({ url, token: "test", timeoutMs: 2000, ...opts });
    dispose.push(() => redis.close());
    return redis;
  }
  function rest(path: string, init?: RequestInit) {
    return handleRest(new Request(url + path, init), executor);
  }
  return { client, control, url, rest, sql };
}

for (const transport of ["websocket", "rest"] as const) {
  test(`${transport} accepts strict SET and INCR across single commands, pipelines and transactions`, async () => {
    const redis = fixture().client({transport});
    expect(await redis.set("counter", 10, {strict: true, ex: 120, nx: true})).toBe("OK");
    expect(await redis.incr("counter", {strict: true})).toBe(11);
    expect(await redis.pipeline().set("counter", 20, {strict: false, get: true, keepTtl: true})
      .incr("counter", {strict: true}).get("counter").exec()).toEqual([11, 21, 21]);
    expect(await redis.ttl("counter")).toBeGreaterThan(110);
    expect(await redis.multi().set("counter", 0, {strict: true}).incr("counter", {strict: true})
      .incr("counter").exec()).toEqual(["OK", 1, 2]);
    expect(await redis.setex("page", 120, "a", {strict: true})).toBe("OK");
    expect(await redis.pipeline().psetex("page", 90_000, "b").ttl("page").setex("page", 60, "c", {strict: false})
      .get("page").exec()).toEqual(["OK", 90, "OK", "c"]);
    expect(await redis.multi().setex("page", 30, "d", {strict: true}).ttl("page").exec()).toEqual(["OK", 30]);
    expect(() => redis.setex("k", 1, "v", {strict: 1 as never})).toThrow(TypeError);
    expect(() => redis.set("k", "v", {strict: 0 as never})).toThrow(TypeError);
    expect(() => redis.incr("k", {strict: "false" as never})).toThrow(TypeError);
    expect(await redis.get("k")).toBeNull();
  });

  test(`${transport} takes expiry flags as a string or as options with strict`, async () => {
    const redis = fixture().client({transport});
    await redis.set("k", "v");
    expect(await redis.expire("k", 100, "XX")).toBe(0);
    expect(await redis.expire("k", 100, {nx: true, strict: true})).toBe(1);
    expect(await redis.pexpire("k", 50_000, {xx: true, gt: true})).toBe(0);
    expect(await redis.expireat("k", 4102444800, {gt: true, lt: false, strict: false})).toBe(1);
    expect(await redis.pexpireat("k", 4102444800000, "lt")).toBe(0);
    expect(await redis.getex("k", {ex: 60, strict: true})).toBe("v");
    expect(await redis.multi().ttl("k").persist("k", {strict: true}).persist("k").getex("k", {strict: true}).ttl("k").exec())
      .toEqual([60, 1, 0, "v", -1]);
    await expect(redis.expire("k", 1, {nx: true, gt: true})).rejects.toThrow("not compatible");
    expect(() => redis.expire("k", 1, {strict: 1 as never})).toThrow(TypeError);
    expect(() => redis.persist("k", {strict: "yes" as never})).toThrow(TypeError);
    expect(await redis.ttl("k")).toBe(-1);
  });

  test(`${transport} batches native limits and conditional fills without changing raw replies`, async () => {
    const { client } = fixture();
    const redis = client({ transport });
    const quota = { limit: 3, windowMs: 60_000 };
    const page = { count: 3 };
    const [first, cached, second] = await Promise.all([
      redis.rateLimit("ip", { ...quota, cost: 2, strict: true }),
      redis.getOrSet("page", page, { ex: 60 }),
      redis.rateLimit("ip", { ...quota, cost: 2 }),
    ]);
    expect(redis.stats.messages).toBe(1);
    expect(first).toEqual({ success: true, limit: 3, remaining: 1, reset: expect.any(Number) });
    expect(cached).toEqual(page);
    expect(second).toEqual({ ...first, success: false });
    const ttl = await redis.pttl("page");
    const raw = client({ transport, automaticDeserialization: false });
    expect(await raw.pipeline().getOrSet("page", "other", { px: 500 })
      .rateLimit("ip", { ...quota, strict: true }).get("page").exec()).toEqual([
        JSON.stringify(page), { ...first, remaining: 0 }, JSON.stringify(page),
      ]);
    expect(await raw.getOrSet("page", () => "unused")).toBe(JSON.stringify(page));
    const after = await redis.pttl("page");
    expect(after).toBeLessThanOrEqual(ttl);
    expect(after).toBeGreaterThan(500);
    expect(await redis.multi().getOrSet("val", false).getOrSet("val", true)
      .rateLimit("ip", quota).command(["GETORSET", "val", 42]).exec())
      .toEqual([false, false, { ...first, success: false, remaining: 0 }, [0, false]]);
    expect(await redis.command(["RATELIMIT", "ip", 3, 60_000])).toEqual([0, 3, 0, first.reset]);
    expect(await redis.ttl("val")).toBe(-1);
  });

  test(`${transport} keeps errors per operation and skips loaders for hits and wrong types`, async () => {
    const redis = fixture().client({ transport });
    await redis.hset("h", { field: 1 });
    const wrong = { error: expect.stringContaining("WRONGTYPE") };
    expect(await redis.multi().getOrSet("h", 1).rateLimit("h", { limit: 5, windowMs: 1000 })
      .getOrSet("nil", null).exec({ keepErrors: true })).toEqual([wrong, wrong, { result: null }]);
    const fail = (): string => { throw new Error("Unwanted loader"); };
    await expect(redis.getOrSet("h", fail)).rejects.toThrow("WRONGTYPE");
    expect(await redis.getOrSet("nil", fail)).toBeNull();
    expect(await redis.getOrSet("empty", () => "")).toBe("");
    expect(await redis.getOrSet("empty", fail)).toBe("");
    expect(await redis.getOrSet("bin", () => "🌱", { binary: true })).toEqual(new TextEncoder().encode("🌱"));
    expect(await redis.getOrSet("bin", fail, { binary: true })).toEqual(new TextEncoder().encode("🌱"));
  });

  test(`${transport} never replays a limit or cache commit after a lost reply`, async () => {
    const { client, control } = fixture();
    const redis = client({ transport });
    const quota = { limit: 2, windowMs: 60_000 };
    control.dropReply = true;
    await expect(redis.rateLimit("ip", quota)).rejects.toMatchObject({ executionUnknown: true });
    control.dropReply = false;
    expect((await redis.rateLimit("ip", quota)).success).toBe(true);
    await expect(redis.getOrSet("answer", () => {
      control.dropReply = true;
      return 42;
    })).rejects.toMatchObject({ executionUnknown: true });
    control.dropReply = false;
    expect(await redis.get<number>("answer")).toBe(42);
    expect(redis.stats.commands).toBe(5);
  });

  test(`${transport} pipelines concurrent requests and keeps individual errors ordered`, async () => {
    const { client, control } = fixture();
    const redis = client({ transport });
    const results = await Promise.allSettled([
      redis.set("key", "x"), redis.incr("key"), redis.get("key"), redis.del("key"),
    ]);
    expect(results[0]).toEqual({ status: "fulfilled", value: "OK" });
    expect(results[1]).toMatchObject({ status: "rejected", reason: expect.any(RedisError) });
    expect(results.slice(2)).toEqual([
      { status: "fulfilled", value: "x" }, { status: "fulfilled", value: 1 },
    ]);
    expect(control.frames + control.requests).toBe(1);
    expect(redis.stats).toEqual({ commands: 4, messages: 1, connections: transport === "rest" ? 0 : 1 });

    const p = redis.pipeline().set("k", 8).incr("k").get("k");
    expect(p.length()).toBe(3);
    const first = redis.incr("k");
    const middle = p.exec<["OK", number, number]>();
    const last = redis.get<number>("k");
    expect(await Promise.all([first, middle, last])).toEqual([1, ["OK", 9, 9], 9]);
    expect(p.length()).toBe(0);
    expect(redis.stats.messages).toBe(4);
  });

  test(`${transport} preserves RESP integer precision, JSON and hash field names`, async () => {
    const { client } = fixture();
    const redis = client({ transport });
    const value = { names: ["a", "🌱"], count: 125, ok: true };
    expect(await redis.set("cache", value, { nx: true, ex: 100 })).toBe("OK");
    expect(await redis.set("cache", "no", { nx: true })).toBeNull();
    expect(await redis.get<typeof value>("cache")).toEqual(value);
    expect(await redis.ttl("cache")).toBeGreaterThan(0);
    expect(await redis.set("big", 9223372036854775806n)).toBe("OK");
    expect(await redis.incr("big")).toBe("9223372036854775807");
    await expect(redis.incr("big")).rejects.toThrow("overflow");
    expect(await redis.get("big")).toBe("9223372036854775807");
    await expect(redis.set("big", 1e17)).rejects.toThrow("exact");
    const fields = { ["__proto__"]: { safe: true }, "5": "005", greeting: value };
    expect(await redis.hset("h", fields)).toBe(3);
    expect(await redis.hgetall("h")).toEqual(fields);
    expect(await redis.hmget("h", "greeting", "missing")).toEqual({ greeting: value, missing: null });
    expect(await redis.hmget("h", "missing")).toBeNull();
    expect(await redis.mset({ a: true, b: [1, 2] })).toBe("OK");
    expect(await redis.mget<[boolean, number[], null]>(["a", "b", "c"])).toEqual([true, [1, 2], null]);
    const raw = client({ transport, automaticDeserialization: false });
    expect(await raw.get("cache")).toBe(JSON.stringify(value));
    expect((await raw.hgetall("h"))).toBeArray();
    expect(await redis.set("bom", "\uFEFFabc\r\n")).toBe("OK");
    expect(await redis.get("bom")).toBe("\uFEFFabc\r\n");
    expect(await redis.scan(0, { match: "cache" })).toEqual(["0", ["cache"]]);
  });

  test(`${transport} validates transactions before executing and preserves ordinary sibling writes`, async () => {
    const redis = fixture().client({ transport });
    await expect(redis.multi().set("scratch", 1).command(["GET"]).exec()).rejects.toThrow("EXECABORT");
    expect(await redis.get("scratch")).toBeNull();
    expect(await redis.multi().set("v", "abc").incr("v").get("v").exec({ keepErrors: true })).toEqual([
      { result: "OK" }, { error: expect.stringContaining("integer") }, { result: "abc" },
    ]);
    expect(await redis.get("v")).toBe("abc");
    await expect(redis.multi().set("guard", "a").command(["EXEC"]).exec()).rejects.toThrow("multi()");
    expect(await redis.get("guard")).toBeNull();
    await expect(redis.command(["SUBSCRIBE", "channel"])).rejects.toThrow();
    expect(await redis.multi().incr("count").exec()).toEqual([1]);
    expect(await redis.ping()).toBe("PONG");
  });

  test(`${transport} keeps order across concurrent small batches and disabled auto-pipelining`, async () => {
    const { client, control } = fixture();
    const redis = client({ transport, maxBatchSize: 7 });
    const counts = await Promise.all(Array.from({ length: 100 }, () => redis.incr("n")));
    expect(counts).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(control.frames + control.requests).toBe(15);
    const unbatched = client({ transport, enableAutoPipelining: false });
    expect(await Promise.all([unbatched.incr("n"), unbatched.incr("n")])).toEqual([101, 102]);
    expect(unbatched.stats.messages).toBe(2);
  });

  test(`${transport} runs list, set and sorted set commands using a single pipeline`, async () => {
    const redis = fixture().client({ transport });
    const results = await redis.pipeline()
      .rpush("l", "a", "b").lrange("l", 0, -1)
      .sadd("s", "a", "b", "a").sismember("s", "a")
      .zadd("z", { score: 2, member: "b" }, { score: 1, member: "a" })
      .zrange("z", 0, -1, { withScores: true, rev: true }).exec();
    expect(results).toEqual([2, ["a", "b"], 2, 1, 2, ["b", 2, "a", 1]]);
    expect(redis.stats.messages).toBe(1);
  });

  test(`${transport} splits large auto batches and explicit pipelines without reordering`, async () => {
    const redis = fixture().client({ transport });
    const value = "x".repeat(256 * 1024);
    const responses = await Promise.all(Array.from({ length: 33 }, (_, i) => redis.set("key", value + i)));
    expect(responses).toEqual(Array(33).fill("OK"));
    expect(redis.stats.messages).toBe(2);
    const p = redis.pipeline();
    for (let i = 0; i < 33; i++) p.set("key", value + i);
    p.get("key");
    expect((await p.exec()).at(-1)).toBe(value + "32");
    expect(redis.stats.messages).toBe(4);
  });
}

test("validates limits and cache options before invoking code or sending a command", async () => {
  const redis = fixture().client();
  for (const n of [0, -1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(redis.rateLimit("ip", { limit: n, windowMs: 100 })).rejects.toThrow("limit");
    await expect(redis.rateLimit("ip", { limit: 1, windowMs: n })).rejects.toThrow("windowMs");
    await expect(redis.rateLimit("ip", { limit: 1, windowMs: 100, cost: n })).rejects.toThrow("cost");
    await expect(redis.getOrSet("a", "bad", { px: n })).rejects.toThrow("px");
  }
  await expect(redis.rateLimit("ip", { limit: 1, windowMs: 100, cost: 2 })).rejects.toThrow("cost");
  await expect(redis.rateLimit("ip", { limit: 1, windowMs: 100, strict: "false" as never })).rejects.toThrow("strict");
  const load = () => { throw new Error("Unwanted loader"); };
  await expect(redis.getOrSet("a", "v", { strict: "true" as never })).rejects.toThrow("strict");
  await expect(redis.getOrSet("a", load, { strict: 0 as never })).rejects.toThrow("strict");
  await expect(redis.getOrSet("a", load, { ex: 1, px: 1 })).rejects.toThrow("ex and px");
  await expect(redis.getOrSet("a", load, { leaseMs: 60_001 })).rejects.toThrow("leaseMs");
  await expect(redis.getOrSet("a", load, { waitTimeoutMs: -1 })).rejects.toThrow("waitTimeoutMs");
  await expect(redis.getOrSet("a", Promise.resolve("oops"))).rejects.toThrow("loader");
  expect(() => redis.pipeline().getOrSet("a", load as unknown)).toThrow("loaders");
  expect(redis.stats.commands).toBe(0);
});

test("WebSocket and REST coalesce concurrent loaders and enforce a shared quota", async () => {
  const { client } = fixture();
  const clients = [client(), client({ transport: "rest" })];
  const apps = Array.from({ length: 20 }, (_, i) => clients[i % 2]!);
  let loads = 0;
  const values = await Promise.all(apps.map((redis) => redis.getOrSet("page", async () => {
    const count = ++loads;
    await Bun.sleep(20);
    return { count };
  }, { px: 3000 })));
  expect(values).toEqual(Array(20).fill({ count: 1 }));
  expect(loads).toBe(1);
  expect(await apps[0]!.pttl("page")).toBeWithin(1, 3001);
  const results = await Promise.all(apps.map((redis) => redis.rateLimit("ip", { limit: 7, windowMs: 60000 })));
  expect(results.filter((r) => r.success)).toHaveLength(7);
  expect(new Set(results.map((r) => r.reset)).size).toBe(1);
});

test("a failed, invalid or timed-out loader releases its claim and cannot commit later", async () => {
  const redis = fixture().client();
  const failure = new Error("origin failed");
  await expect(redis.getOrSet("k", () => { throw failure; })).rejects.toBe(failure);
  const opts = { waitTimeoutMs: 0 };
  const interrupted = new TransportError("origin disconnected", true);
  await expect(redis.getOrSet("k", async () => { throw interrupted; }, opts)).rejects.toBe(interrupted);
  await expect(redis.getOrSet("k", () => undefined, opts)).rejects.toThrow("Invalid Redis argument");
  let finish!: (value: string) => void;
  const pending = new Promise<string>((resolve) => { finish = resolve; });
  await expect(redis.getOrSet("k", () => pending, { ...opts, leaseMs: 30 })).rejects.toThrow("loader timed out");
  expect(await redis.getOrSet("k", () => "fresh", opts)).toBe("fresh");
  finish("stale");
  await Bun.sleep(1);
  expect(await redis.get("k")).toBe("fresh");
});

test("cache wait timeout and close stop work without starting another loader", async () => {
  const { client } = fixture();
  const redis = client();
  const other = client({ transport: "rest" });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const loading = redis.getOrSet("k", () => {
    entered();
    return new Promise<string>(() => {});
  });
  await started;
  const fail = () => { throw new Error("Unwanted loader"); };
  await expect(other.getOrSet("k", fail, { waitTimeoutMs: 0 })).rejects.toThrow("wait timed out");
  await expect(other.getOrSet("k", fail, { waitTimeoutMs: 25 })).rejects.toThrow("wait timed out");
  redis.close();
  await expect(loading).rejects.toBeInstanceOf(TransportError);
  expect(redis.stats.commands).toBe(1);
  expect(await other.get("k")).toBeNull();
});

test("a waiter can acquire an abandoned lease and the previous owner cannot commit", async () => {
  const { client } = fixture();
  const owner = client();
  const waiter = client({ transport: "rest" });
  const [claimed, token] = await owner.command<[number, string]>(["CACHE.FILL", "k", "CLAIM", 40]);
  expect(claimed).toBe(1);
  expect(await waiter.getOrSet("k", async () => {
    await expect(owner.command(["CACHE.FILL", "k", "COMMIT", token, "stale"])).rejects.toThrow("lease lost");
    return "fresh";
  }, { waitTimeoutMs: 1000 })).toBe("fresh");
  expect(await owner.get("k")).toBe("fresh");
});

test("an intervening write wins against a stale loader even if subsequently deleted", async () => {
  const redis = fixture().client();
  const other = async () => {
    await redis.set("page", "fresh");
    return "stale";
  };
  expect(await redis.getOrSet("page", other)).toBe("fresh");
  await redis.del("page");
  await expect(redis.getOrSet("page", async () => {
    await other();
    await redis.del("page");
    return "stale";
  })).rejects.toBeInstanceOf(RedisError);
  expect(await redis.get("page")).toBeNull();
});

test("binary cache fills preserve bytes through both the eager and lazy API", async () => {
  const { client } = fixture();
  const redis = client();
  const bytes = Uint8Array.of(0xff, 0, 0x80);
  const opts = { binary: true } as const;
  expect(await redis.getOrSet(bytes, () => bytes, opts)).toEqual(bytes);
  expect(await redis.getOrSet(bytes, "ignored", opts)).toEqual(bytes);
  expect(await redis.multi().getOrSet("bin", bytes, opts).getOrSet("bin", "ignored", opts).exec())
    .toEqual([bytes, bytes]);
  const rest = client({ transport: "rest" });
  expect(await rest.getOrSet("bin", () => "ignored", opts)).toEqual(bytes);
});

test("binary keys and values survive framing and batching", async () => {
  const { client } = fixture();
  const redis = client();
  const key = Uint8Array.of(0, 0xff, 13, 10);
  const bytes = Uint8Array.from({ length: 65536 }, (_, i) => i % 256);
  const responses = await Promise.all([
    redis.set(key, bytes), redis.getBuffer(key), redis.command(["MGET", key, "missing"], { binary: true }),
  ]);
  expect(responses).toEqual(["OK", bytes, [bytes, null]]);
  expect(redis.stats.messages).toBe(1);
  expect(await redis.set("bin", bytes)).toBe("OK");
  const http = client({ transport: "rest" });
  expect(await Promise.all([http.getBuffer("bin"), http.set("y", "OK"), http.get("y")])).toEqual([bytes, "OK", "OK"]);
  await expect(http.set("no-binary-json", bytes)).rejects.toThrow("WebSocket");
});

test("dropped reply after INCR is ambiguous, next call reconnects without replay", async () => {
  const { client, control } = fixture();
  const redis = client();
  control.dropReply = true;
  await expect(redis.incr("n")).rejects.toMatchObject({ executionUnknown: true });
  control.dropReply = false;
  expect(await redis.get<number>("n")).toBe(1);
  expect(redis.stats.connections).toBe(2);
  expect(control.frames).toBe(2);
  redis.close();
  expect(await redis.incr("n")).toBe(2);
  expect(redis.stats.connections).toBe(3);
});

test("HTTP failure after mutation is ambiguous and never retried", async () => {
  const { client, control } = fixture();
  const redis = client({ transport: "rest" });
  control.dropReply = true;
  await expect(redis.incr("n")).rejects.toMatchObject({ executionUnknown: true });
  control.dropReply = false;
  expect(await redis.get<number>("n")).toBe(1);
  expect(control.requests).toBe(2);
});

test("REST rejects redirects before following or trusting the reply body", async () => {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (path === "/other") return Response.json({ result: 2 });
      return Response.json({ error: "ERR fake reply" }, { status: 307, headers: { Location: "/other" } });
    },
  });
  const redis = new Redis({ url: server.url.href, token: "test", transport: "rest" });
  try {
    await expect(redis.incr("n")).rejects.toMatchObject({ executionUnknown: true });
    expect(requests).toEqual(["/"]);
  } finally {
    redis.close();
    await server.stop(true);
  }
});

test("failed handshake rejects unsent commands", async () => {
  const { client, control } = fixture();
  const redis = client({ token: "wrong" });
  await expect(redis.incr("n")).rejects.toMatchObject({ executionUnknown: false });
  expect(control.frames).toBe(0);
});

test("timeout rejects all affected requests and never assigns a late reply to a new call", async () => {
  const { client, control } = fixture();
  const redis = client({ timeoutMs: 200, enableAutoPipelining: false });
  await redis.ping();
  control.silence = true;
  const results = await Promise.allSettled([redis.incr("n"), redis.incr("n")]);
  for (const answer of results) {
    if (answer.status !== "rejected") throw new Error("Missing timeout");
    expect(answer.reason).toBeInstanceOf(TransportError);
    expect(answer.reason.executionUnknown).toBe(true);
  }
  control.silence = false;
  expect(await redis.get<number>("n")).toBe(2);
});

test("closing before flush cancels unsent commands", async () => {
  const { client, control } = fixture();
  const redis = client();
  const result = redis.incr("n");
  redis.close();
  await expect(result).rejects.toMatchObject({ executionUnknown: false });
  expect(control.frames).toBe(0);
  expect(await redis.get("n")).toBeNull();
});

test("REST serves the stock Upstash client, including base64, pipeline and MULTI", async () => {
  const { url, control } = fixture();
  const redis = new Upstash({ url, token: "test", retry: false, responseEncoding: "base64" });
  expect(await redis.set("x", { icon: "🌱" })).toBe("OK");
  expect(await Promise.all([redis.get("x"), redis.get("missing")])).toEqual([{ icon: "🌱" }, null]);
  expect(control.requests).toBe(2);
  expect(await redis.pipeline().incr("c").incr("c").get("c").exec()).toEqual([1, 2, 2]);
  expect(await redis.multi().hset("h", { k: [1, 2] }).hgetall("h").exec()).toEqual([1, { k: [1, 2] }]);
  const raw = new Upstash({ url, token: "test", enableAutoPipelining: false, retry: false });
  expect(await raw.get("c")).toBe(2);
  await expect(raw.incr("x")).rejects.toThrow("integer");
});

test("stateless REST GET performs no SQL writes and connection commands fail before execution", async () => {
  const { rest, sql } = fixture();
  const changes = () => sql.db.query("SELECT total_changes()").values()[0]![0];
  const before = changes();
  expect(await (await rest("/get/missing")).json()).toEqual({ result: null });
  for (const command of ["watch", "subscribe", "hello", "quit", "exec", "multi", "reset"]) {
    const res = await rest("/multi-exec", {
      method: "POST",
      body: JSON.stringify([["SET", "guard", "no"], [command, "a"]]),
    });
    expect(res.status).toBe(400);
  }
  expect(changes()).toEqual(before);
  expect(await (await rest("/get/guard")).json()).toEqual({ result: null });
});

test("REST supports escaped keys, binary POST, GET base64 and RESP2", async () => {
  const { rest } = fixture();
  const bytes = Uint8Array.of(0, 13, 10, 255);
  const set = await rest("/set/foo%2Fbar?EX=60&db=test", { method: "POST", body: bytes });
  expect(await set.json()).toEqual({ result: "OK" });
  const get = await rest("/get/foo%2Fbar", { headers: { "Upstash-Encoding": "base64" } });
  expect(await get.json()).toEqual({ result: "AA0K/w==" });
  const res = await rest("/pipeline", {
    method: "POST",
    body: JSON.stringify([["GET", "foo/bar"], ["PING"]]),
    headers: { "Upstash-Response-Format": "resp2" },
  });
  expect(res.headers.get("content-type")).toBe("application/octet-stream");
  expect(decodeFrame(new Uint8Array(await res.arrayBuffer()))).toEqual([bytes, "PONG"]);
});

test("malformed REST input and response negotiation fail before mutation", async () => {
  const { rest } = fixture();
  for (const invalid of ["[]", "no", "{}", '["SET","k",9007199254740993]', '["SET","k",{}]']) {
    expect((await rest("/", { method: "POST", body: invalid })).status).toBe(400);
  }
  for (const headers of [
    { "upstash-response-format": "other" },
    { "upstash-response-format": "resp2", "upstash-encoding": "base64" },
  ]) {
    expect((await rest("/set/k/bad", { headers })).status).toBe(400);
  }
  const invalidBatch = JSON.stringify([["SET","k","prefix"],["SET","v","é".repeat(4_000_001)]]);
  expect((await rest("/pipeline", {method: "POST", body: invalidBatch})).status).toBe(400);
  expect((await rest("/set/k", { method: "POST", body: "x".repeat(8 * 1024 * 1024 + 1) })).status).toBe(413);
  expect((await rest("/get/k", { method: "DELETE" })).status).toBe(405);
  expect(await (await rest("/get/k")).json()).toEqual({ result: null });
});

test("RESP2 reader fails closed on malformed or truncated frames", () => {
  for (const frame of ["$3\r\na\r\n", ":not-a-number\r\n", "*-5\r\n", "+OK\r", "?1\r\n"]) {
    expect(() => decodeFrame(new TextEncoder().encode(frame))).toThrow();
  }
});
