# cf-doredis TypeScript SDK

## Embedded Worker sessions

Pass one typed Durable Object stub to `Redis.fromBinding` inside your request handler. The app supplies authorization. Use a trusted database name, and deploy a version of [RedisDO](../src/do.ts) with `openSession()`. The SDK needs no URL, token or WebSocket for this transport.

```ts
import { Redis, type RedisDO } from "cf-doredis"

async function profile(env: { DATABASE: DurableObjectNamespace<RedisDO> }, sessionId: string) {
  using db = Redis.fromBinding(env.DATABASE.getByName("shop"))
  const userId = await db.get<string>("session:" + sessionId)
  if (!userId) return null
  const [user, prefs] = await Promise.all([
    db.get("user:" + userId),
    db.hgetall("prefs:" + userId),
  ])
  return { user, prefs }
}
```

On a hit this sends three commands in two batches through one session. The initial lookup determines the next keys. The two independent lookups share a batch. Pass the same client to helpers. Each used client opens a separate session, even if two clients point at the same database.

- **Billing.** By default the first flush calls `openSession()` and sends its batch using [promise pipelining](https://developers.cloudflare.com/workers/runtime-apis/rpc/#promise-pipelining). Further batches call the returned `RpcTarget`. [Cloudflare counts the whole session as one Durable Object request](https://developers.cloudflare.com/durable-objects/platform/pricing/#compute-billing). Awaiting dependent batches still incurs separate network trips. Object duration, SQL, alarm invocations, app CPU and logging have their own meters. Keep sessions short, especially around slow origin calls.
- **Ordering.** Independent batches can be in flight together. Each receives its own ordered replies. Use `pipeline().exec()` for an explicit group and `multi().exec()` for an atomic transaction. Other clients can interleave between batches. Stateful socket commands such as WATCH and SUBSCRIBE require a dedicated WebSocket. A batch accepts 1–1,024 commands, at most 8,192 total arguments and 8 MiB of structured input. The budget counts argument bytes plus eight bytes per command and per argument. Upgrade both ends together when moving from the earlier RESP-based RPC format. The existing 512 KiB transaction queue and 8 MiB reply limits apply.
- **Lifetime.** Keep the client local to the [Worker execution context](https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle/). Await all operations before leaving the `using` scope, including a final `return await db.get(key)`. Alternatively call `db.close()` in `finally`. Closing, a timeout or transport failure ends the binding session. Create a fresh client and stub for future work. Sent mutations can have unknown outcomes. No batch is automatically replayed. Ordinary Redis command errors keep the session usable.
- **Options.** `Redis.fromBinding(stub, { enableAutoPipelining, maxBatchSize, automaticDeserialization, timeoutMs, preconnect })` uses the ordinary SDK defaults. `stats.connections` counts opening attempts, `stats.messages` counts submitted batches, and `stats.commands` counts commands including cache coordination. An unused client opens nothing by default.

For applications using just the two native methods, `using session = await stub.openSession()` exposes `session.rateLimit(...)` and `session.getOrSet(...)` directly. This form explicitly awaits session creation. Direct calls such as `stub.rateLimit(...)` remain available for one-off operations.

### Opening a session early

If you already know the database but need to wait for a key, pass `preconnect: true` **before** starting that work. This option is available from 0.4.0 and defaults to `false`.

```ts
async function lookup(
  env: { DATABASE: DurableObjectNamespace<RedisDO> },
  resolveProductId: () => Promise<string>,
) {
  using db = Redis.fromBinding(env.DATABASE.getByName("shop"), { preconnect: true })
  const id = await resolveProductId()
  return await db.get("product:" + id)
}
```

The client starts opening one session immediately. It sends no Redis commands until you ask. If the key arrives before the session opens, the GET uses the pending session. The usual batching, timeout and disposal rules still apply. Even an unused preconnection can incur a request and duration charges. Leave it off when the lookup is optional or the key is ready immediately.

In the [Ashburn experiment](../bench/duel/first.md), a simulated 5 ms wait plus the first GET took 7 ms median with preconnection and 11 ms without. With no wait both took 6 ms. If you already have the key, start the GET immediately.

## SET and INCR

`set()` and `incr()` have defaulted to `strict: false` since 0.4.0. In 0.5.0 `setex()`, `psetex()`, `getex()`, `persist()` and the four `expire()` variants do too. Use the default for replaceable data or approximate counters. Each operation runs atomically, is visible immediately on the live object and can return before storage confirms persistence. A failure during this interval can lose a write. In particular, a counter can issue the same number again. Always await the reply.

```ts
await redis.set("page", html, { ex: 300 })
const views = await redis.incr("views")
await redis.expire("views", 86_400, { nx: true })

await redis.set("session:" + id, session, { ex: 3600, strict: true })
const renewed = await redis.getex("session:" + id, { ex: 3600, strict: true })
const sequence = await redis.incr("sequence", { strict: true })
```

Set `strict: true` on every relevant operation for authoritative state. This includes `SET NX` used for coordination. All of these methods accept the option on individual calls, automatic batches and pipelines. A strict write in a batch can delay the whole response. If the connection fails after submission, the command may have executed even in strict mode. The SDK never replays that batch.

- `set` retains `nx`, `xx`, `get`, `keepTtl`, `ex`, `px`, `exat` and `pxat`. A strict conditional SET that finds a fast value waits for pending writes, even when it leaves the value unchanged.
- `incr` preserves the TTL, checks signed 64-bit overflow and returns a decimal string outside JavaScript's safe integer range.
- The default uses the same object's KV API for keys up to 1,500 bytes. A changed SQL string moves to KV in a confirmed transaction on its first default write. Strict writes update a KV key in place and use SQL for a new key. See the [latency and storage measurements](../bench/limiter/strings.md).
- Longer keys, collection replacements, registered WATCH clients, a MULTI that writes and Lua keep the confirmed transaction path. Separate commands such as `SETNX`, `INCRBY`, `DECR`, `MSET` and `DEL` also keep confirmed writes.
- `expire()`, `pexpire()`, `expireat()` and `pexpireat()` accept `nx`, `xx`, `gt` or `lt` in the options. The string form `expire(key, 60, "NX")` still works.
- Expiry changes, including `persist()` and `getex()`, reply early for missing keys and for strings in KV. The value stays where it is. In [one warm deployment](../PROGRESS.md#2026-12-25--expiry-changes-without-waiting), `expire()` after `set()` took 3 ms median, versus 23 ms in 0.4.0 and 5 ms with Upstash.
- Losing a fast expiry change leaves the key with its previous deadline, or none. A counter that should reset may then keep counting. `rateLimit()` and `set(key, value, { ex: 60 })` store the value and its deadline together, so they avoid that gap.
- Expiry changes on hashes, lists, sets, sorted sets and strings in SQL still wait for confirmation. Queue `hset()` and `expire()` in one `multi()` to wait once instead of twice.
- Since 0.5.1 reads don't wait for a pending fast write. In [one warm deployment](../PROGRESS.md#2026-12-25--reads-without-waiting), reads such as `exists()` and `hget()` right after a fast `set()` took 2 ms median, versus 16 ms in 0.5.0 and 5 ms with Upstash. A `scan()` page with more to follow saves its position and still waits.

The optional bridge accepts a trailing `STRICT` on `SET`, `SETEX`, `PSETEX`, `INCR`, `GETEX`, `PERSIST`, `EXPIRE`, `PEXPIRE`, `EXPIREAT` and `PEXPIREAT`, as in `EXPIRE key seconds NX STRICT`. The default sends ordinary Redis syntax. The flag is a cf-doredis extension. Upgrade the object and the SDK together.

## Native rate limits and cache fills

These are cf-doredis extensions. Both the [embedded binding](../README.md#native-rate-limiting-and-caching) and the cf-doredis SDK expose the same methods. Stock Redis and Upstash servers do not implement these commands.

```ts
const quota = await redis.rateLimit("report:user:42", {
  limit: 100, windowMs: 60_000, cost: 5,
})
if (quota.success) {
  const report = await redis.getOrSet("report:user:42:v1", async () => {
    const response = await fetch(reportUrl)
    if (!response.ok) throw new Error("Report unavailable")
    return await response.json()
  }, { ex: 120, leaseMs: 5000, waitTimeoutMs: 6000 })
  console.log(report, quota.remaining, new Date(quota.reset))
}
```

**Rate limits.** The first accepted call starts a fixed window. Each call consumes `cost` units (default 1) only if it fits. The reply contains `success`, `limit`, `remaining` and `reset` (absolute Unix milliseconds). Denials preserve the remaining budget and deadline. All numeric inputs are positive safe integers, with `cost <= limit`. The current call supplies the limit. Changing `windowMs` affects only the next window. Use dedicated keys and consistent options. A fixed window can allow two full bursts on opposite sides of its boundary.

**Durability change since 0.3.0.** The default, `strict: false`, suits soft throttles. The object makes the decision atomically and can reply before the write is durable. A storage failure can let extra requests through. Use `await redis.rateLimit(key, { limit: 100, windowMs: 60_000, strict: true })` for every check of a hard quota. Both modes share one counter. A later strict call cannot recover an increment already lost. An interrupted call can still have executed, so avoid blind retries.

The fast path uses the SQLite-backed object's KV API. Existing SQL counters retain their confirmed write behavior for the window. Transactions, keys over 1,500 bytes, active WATCH registrations and a cache lease on the same key also use the confirmed path. A batch that includes another confirmed write can delay the whole response. See [measurements and limitations](../bench/limiter/README.md).

The counter is a Redis string with a TTL. `GET`, `PTTL` and `DEL` inspect and reset it. A live key of the wrong type, a persistent key, or an invalid counter produces an error. Both `rateLimit` and the ready-value form of `getOrSet` support automatic batching, pipelines and transactions.

**Cache durability.** Both forms of `getOrSet()` default to `strict: false`. A successful fast fill is visible to subsequent calls on the live object while storage confirmation may still be pending. A failure during that interval can lose the entry. Use a loader that can safely run again. Set `strict: true` to wait for confirmation on a miss or on a hit that finds a fast value. A strict hit keeps the original value and deadline.

```ts
await redis.getOrSet("catalog", loadCatalog, { ex: 300 })
await redis.getOrSet("report", loadReport, { ex: 60, strict: true })
await redis.getOrSet("page", { title: "Greenhouse" }, { px: 5000, strict: true })
```

Default fills use the same SQLite-backed object's KV API and share the ordinary Redis keyspace. MULTI, registered WATCH clients, keys over 1,500 bytes and replacing a still-present expired SQL row use confirmed transactions. A confirmed write in the same batch can delay the whole response. [See the deployed measurements](../bench/limiter/cache.md).

**Ready values.** The operation returns the existing value or inserts and returns the supplied value atomically. Use either `ex` (seconds) or `px` (milliseconds). Omitting both gives the new entry no expiry. Hits preserve the original TTL, including for empty strings, zero, false and serialized null. Values follow the same serialization rules as SET and GET. For byte values pass `{ binary: true }` and use a WebSocket or binding for binary inputs. JSON-looking strings may decode as other types. Use one value shape per key.

**Loaders.** Pass a zero-argument function to run application code only on a miss. The function can return a value or a promise. It runs in the caller, outside the database transaction. Concurrent requests for one key share a temporary lease across all transports. The TTL begins at insertion. A concurrent live value wins. Deleting the key, even while absent, or flushing the database invalidates an outstanding fill. With no current value, a stale commit fails with `ERR cache fill lease lost`. Loaders are unavailable in pipelines and transactions.

- `leaseMs` defaults to 10,000 and accepts 1 through 60,000. Allow for the network trip to commit. `waitTimeoutMs` defaults to the lease length and bounds waiting behind another loader. Zero fails immediately on contention. Set a separate timeout on the origin request. A timed-out caller cannot stop arbitrary loader work already in progress.
- A throw or timeout attempts to release the lease. A disconnect, eviction or restart can lead to another load. The lease lives in memory even in strict mode. A lost commit reply is never replayed automatically.
- A direct native binding call waits for notification inside the object. SDK calls use one claim on a hit, a claim and commit on a normal miss, and bounded backoff during contention. These steps reuse the same RPC session with `fromBinding`. WebSocket or REST attempts can incur additional request charges. The object holds up to 1,024 claims and 1,024 waiting native calls. Loader keys must fit 4,096 bytes. No periodic task runs for these leases.

**Wire protocol.** Use these forms over RESP or send the arguments as a JSON command array to REST. The SDK maps integer flags to its public results.

| Command | Reply |
| --- | --- |
| `RATELIMIT key limit windowMs [cost] [STRICT]` | `[allowed, limit, remaining, reset]` |
| `GETORSET key value [EX seconds or PX milliseconds] [STRICT]` | `[inserted, value]` |
| `CACHE.FILL key CLAIM leaseMs [STRICT]` | `[0, hit]`, `[1, token]` or `[2, remainingMs]` |
| `CACHE.FILL key COMMIT token value [EX seconds or PX milliseconds] [STRICT]` | `[inserted, value]` |
| `CACHE.FILL key RELEASE token` | 1 for a matching live owner, otherwise 0 |

The SDK manages `CACHE.FILL` internally. It is disallowed in MULTI. None of the three commands requires Lua.

## Background cache fills

Await `rateLimit()`, locks, session changes and any write whose result determines the response. Use [strict mode](#set-and-incr) for writes that need confirmation. Submit independent strict writes together on one client to [share the wait for storage confirmation](../bench/writes/README.md). Use `multi().exec()` when they must be atomic.

For replaceable data, the calling Worker can return an origin response while the cache write finishes. Pass a versioned key and keep the client inside the background task. Leaving an outer `using` scope would close the session while the write is pending.

```ts
import { Redis, type RedisDO } from "cf-doredis"

async function fill(database: DurableObjectNamespace<RedisDO>, key: string, value: string) {
  using db = Redis.fromBinding(database.getByName("shop"))
  await db.set(key, value, { ex: 300, nx: true })
}

function respond(ctx: ExecutionContext, database: DurableObjectNamespace<RedisDO>,
                 version: string, catalog: string) {
  ctx.waitUntil(fill(database, "catalog:" + version, catalog).catch(() => {
    console.error("Catalog cache fill failed")
  }))
  return new Response(catalog)
}
```

The response confirms only that the application had the catalog. Another request can miss while the write is pending. `NX` protects a value already present at write time. It cannot prevent an old fill from recreating a deleted key, so change the version on invalidation. Use awaited `getOrSet()` when concurrent misses need to share a loader.

Cloudflare [allows HTTP background tasks up to 30 seconds](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil) after the response or disconnect, shared across calls. A failure or cancellation can leave the cache empty. This pattern still pays for the write.

## Optional network client

Run the [optional bridge](../README.md#optional-redis-bridge) and import its network client. It uses standard WebSocket, fetch and typed array APIs. Keep tokens on trusted application servers. Use HTTPS or WSS outside loopback and redact authorization and WebSocket subprotocol headers from logs.

```ts
import { Redis, TransportError } from "cf-doredis/bridge/client"

const redis = new Redis({
  url: Bun.env.DOREDIS_URL!,
  token: Bun.env.DOREDIS_AUTH_TOKEN!,
  db: "cache",
})

try {
  const [stored, cached] = await Promise.all([
    redis.set("page", { title: "Greenhouse" }, { ex: 90 }),
    redis.get<{ title: string }>("page"),
  ])
  const [first, second] = await redis.pipeline()
    .get("page").get("missing").exec<[unknown, null]>()
  const counter = await redis.multi()
    .incr("requests").expire("requests", 60, "NX").exec()
  console.log({ stored, cached, first, second, counter, stats: redis.stats })
} catch (error) {
  if (error instanceof TransportError && error.executionUnknown) {
    console.error("A command may have committed. Reconcile before resubmitting.")
  }
  throw error
} finally {
  redis.close()
}
```

Reuse one client across requests in a long-lived process. The example closes it at application exit. `Redis.fromEnv({ db: "cache" })` uses `DOREDIS_URL` and `DOREDIS_AUTH_TOKEN`. It also recognizes the legacy `RADISH_URL` and `RADISH_AUTH_TOKEN` variables. With neither pair configured it accepts the standard `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` pair and selects REST. To use fetch explicitly, set `transport: "rest"` in either constructor.

In a Cloudflare Worker, create a client per invocation. [Worker I/O isolation](https://developers.cloudflare.com/workers/observability/errors/#cannot-perform-io-on-behalf-of-a-different-request) prevents reusing an open socket across independent requests. The REST transport rejects redirects without forwarding the token. If the app owns the database, the [native binding example](../bench/embedded/README.md) shows how trusted Worker code can skip the public endpoint entirely.

## Ordering and failures

* On the WebSocket transport, the first operation opens a persistent connection. The client offers `doredis`, legacy `radish` and `auth.<base64url of UTF-8 token>` as subprotocols. The router selects one protocol and strips credentials before forwarding. Messages contain concatenated binary RESP2 commands. The client sends no keepalives.
* Calls made together before the next microtask flush in submission order, including mixed reads and writes. Awaiting every command individually prevents batching. Set `enableAutoPipelining: false` for one message per call. `maxBatchSize` defaults to 128 and accepts 1 through 1,024. Explicit `pipeline().exec()` flushes any preceding automatic batch first. The REST transport serializes HTTP batches to maintain order.
* A pipeline is non-atomic. Requests split automatically at transport byte limits and the 8,192-argument batch limit for REST and RPC. Explicit pipelines also split after 1,024 commands. Use `multi().exec()` for atomic isolation. It sends exactly one transaction. Invalid command names or arities abort the transaction. An ordinary execution error leaves successful sibling writes committed.
* Auto-pipelined calls settle independently. Explicit pipelines and transactions throw a `RedisError` on a failed command. Use `exec({ keepErrors: true })` for per-command `{ result }` and `{ error }` entries. A transaction discarded before execution rejects the whole operation. Each `exec` consumes the queued commands.
* There is no automatic redispatch. Connection loss or a timeout invalidates the affected socket and rejects pending work. A later call opens a fresh WebSocket. A failed RPC session requires a fresh client. `timeoutMs` defaults to 10,000 per WebSocket or RPC batch or active fetch. For a `TransportError`, `executionUnknown` describes the affected transport batch. A split pipeline may already have executed other batches. After an ambiguous outcome use application-level reconciliation or deduplication before repeating mutations. There is no cross-connection ordering guarantee for commands whose status is unknown.
* `redis.stats` returns a snapshot of opened sockets or RPC session attempts, outgoing messages or HTTP requests and submitted commands. It excludes the implicit MULTI and EXEC frames. These are client counters. They do not prove execution or measure billing.

## Data and coverage

The [shared typed API](client.ts) covers strings and counters, expiry, key lookup and scanning, hashes, lists, sets and sorted sets. The [network client](../bridge/client.ts) adds publishing and scripts. Scripting requires the separate Lua worker. `redis.command(["GETRANGE", key, 0, 3])` exposes other commands that produce a single reply. Connection state changes, subscriptions and raw transaction controls require a dedicated RESP connection. Use the TCP shim for a general Redis client.

Objects and arrays passed as values serialize to JSON. By default JSON-like strings are parsed on reads. Set `automaticDeserialization: false` for text and raw RESP2 array shapes, including flat HGETALL results. With automatic parsing, HGETALL and HMGET produce objects or null. Use explicit type parameters such as `get<number>("n")` for known data. Type arguments do not validate stored values.

Use `bigint` or decimal strings for exact integer arguments outside JavaScript's safe range. Unsafe top-level integer replies come back as decimal strings. Inside JSON objects, store large integers as strings to prevent rounding. For binary keys and values use WebSocket or binding transport with `Uint8Array`. Retrieve bytes with `getBuffer(key)` or `command(args, { binary: true })`. REST supports binary reads through base64. The SDK rejects binary arguments on its JSON request path.

### Payload limits

Each string value and bulk argument is limited to 8,000,000 bytes, measured after UTF-8 encoding for text. A string key and its value together can occupy up to 8,388,352 bytes. Use RPC or WebSockets for large binary values. JSON escaping can push a REST body over the request limit.

The Worker caps RPC batches, WebSocket messages and HTTP bodies at 8 MiB each, REST arguments at 8,192 per request, transaction queues at 512 KiB including bookkeeping, and aggregate responses at 8 MiB of RESP2 data before JSON or base64 expansion. Keep batches small enough for their expected replies. A response size failure can occur after writes. The client limits in-flight work to 8,192 commands or 32 MiB of serialized requests.

## Using the upstream client

The [Upstash REST protocol](https://upstash.com/docs/redis/features/restapi) is also usable without this SDK. The stock client appends paths to its base URL. For a named database, put `/db/<name>` in that URL. Use the bare origin for `default`.

```ts
import { Redis } from "@upstash/redis"

const redis = new Redis({
  url: new URL("/db/cache", Bun.env.DOREDIS_URL!).href,
  token: Bun.env.DOREDIS_AUTH_TOKEN!,
  retry: false,
})

await redis.set("page", { title: "Greenhouse" })
console.log(await redis.pipeline().get("page").ttl("page").exec())
```

Disable retries to avoid replaying writes after network failures. The tested upstream client version 1.41.1 issues separate automatic batches for reads and writes. Await dependent writes or use an [explicit pipeline or transaction](https://upstash.com/docs/redis/sdks/ts/pipelining/pipeline-transaction).

For direct HTTP requests, send `Authorization: Bearer <token>`. The bridge also accepts `?db=<name>`, `x-doredis-db` and the legacy `x-radish-db`. Conflicting selectors fail. Configure `DOREDIS_DATABASE_TOKENS` for per-database secrets. The single-token configuration grants access to every name.

| Method and path | Request | Response |
| --- | --- | --- |
| POST / | JSON array such as `["GET","key"]` | `{"result":"value"}` or `{"error":"..."}` |
| POST /pipeline | JSON array of command arrays | Ordered result or error objects |
| POST /multi-exec | JSON array of command arrays | Ordered objects or one transaction error |
| GET /get/key | Percent-encoded path arguments | Single response |
| POST /set/key?EX=60 | Raw body, including binary data | Single response |

PUT works like POST. JSON command arguments are strings or finite numbers. Pass large integers as decimal strings. `Upstash-Encoding: base64` encodes string values except the simple OK acknowledgment. `Upstash-Response-Format: resp2` returns binary RESP2 for a single command or pipeline and cannot be combined with base64. REST has no persistent connection state, SSE subscriptions, query-string tokens or monitor stream. This prototype does not implement every Upstash feature.

## Reproduce the checks

Run `bun test test/rpc.test.ts` for the binding and `bun test/embedded-workerd.ts` for the Worker bundle and SQLite persistence across bridge restarts. Run `bun test test/sdk.test.ts` for the Bun loopback suite including deliberately lost replies. Run `bun test/sdk-workerd.ts` for a disposable local Wrangler instance, stock client interoperability, named database isolation and SQLite counters. Override port 19385 with `DOREDIS_SDK_PORT` if needed. Neither command contacts a managed database or measures deployed Cloudflare latency.
