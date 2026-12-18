# TypeScript client and REST API

Import the client directly from this checkout. It uses standard WebSocket, fetch and typed array APIs. Keep tokens on trusted application servers. Use HTTPS or WSS outside loopback and redact authorization and WebSocket subprotocol headers from logs.

```ts
import { Redis, TransportError } from "./sdk"

const redis = new Redis({
  url: Bun.env.RADISH_URL!,
  token: Bun.env.RADISH_AUTH_TOKEN!,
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

Reuse one client across requests in a long-lived process. The example closes it at application exit. `Redis.fromEnv({ db: "cache" })` uses `RADISH_URL` and `RADISH_AUTH_TOKEN`. When both are absent it accepts the standard `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` pair and selects REST. To use fetch explicitly, set `transport: "rest"` in either constructor.

In a Cloudflare Worker, create a client per invocation. [Worker I/O isolation](https://developers.cloudflare.com/workers/observability/errors/#cannot-perform-io-on-behalf-of-a-different-request) prevents reusing an open socket across independent requests. The REST transport rejects redirects without forwarding the token. If the app owns the database, the [native binding example](../bench/embedded/README.md) shows how trusted Worker code can skip the public endpoint entirely.

## Ordering and failures

* The first operation opens a persistent WebSocket. The client offers `radish` and `auth.<base64url of UTF-8 token>` as subprotocols. The Worker returns only `radish`. Messages contain concatenated binary RESP2 commands. The client sends no keepalives.
* Calls made together before the next microtask flush in submission order, including mixed reads and writes. Awaiting every command individually prevents batching. Set `enableAutoPipelining: false` for one message per call. `maxBatchSize` defaults to 128 and accepts 1 through 1,024. Explicit `pipeline().exec()` flushes any preceding automatic batch first. The REST transport serializes HTTP batches to maintain order.
* A pipeline is non-atomic. Requests split automatically at transport byte limits and explicit pipelines also split after 1,024 commands. Use `multi().exec()` for atomic isolation. It sends exactly one transaction. Invalid command names or arities abort the transaction. An ordinary execution error leaves successful sibling writes committed.
* Auto-pipelined calls settle independently. Explicit pipelines and transactions throw a `RedisError` on a failed command. Use `exec({ keepErrors: true })` for per-command `{ result }` and `{ error }` entries. A transaction discarded before execution rejects the whole operation. Each `exec` consumes the queued commands.
* There is no automatic redispatch. Connection loss or a timeout invalidates the affected socket and rejects pending work. A later call opens a fresh socket. `timeoutMs` defaults to 10,000 per WebSocket batch or active fetch. For a `TransportError`, `executionUnknown` describes the affected transport batch. A split pipeline may already have executed other batches. After an ambiguous outcome use application-level reconciliation or deduplication before repeating mutations. There is no cross-connection ordering guarantee for commands whose status is unknown.
* `redis.stats` returns a snapshot of opened sockets, outgoing messages or HTTP requests and submitted user commands. It excludes the implicit MULTI and EXEC frames. These are client counters. They do not prove execution or measure billing.

## Data and coverage

The [typed API](index.ts) covers strings and counters, expiry, key lookup and scanning, hashes, lists, sets, sorted sets, publishing and scripts. Scripting requires the separate Lua worker. `redis.command(["GETRANGE", key, 0, 3])` exposes other commands that produce a single reply. Connection state changes, subscriptions and raw transaction controls require a dedicated RESP connection. Use the TCP shim for a general Redis client.

Objects and arrays passed as values serialize to JSON. By default JSON-like strings are parsed on reads. Set `automaticDeserialization: false` for text and raw RESP2 array shapes, including flat HGETALL results. With automatic parsing, HGETALL and HMGET produce objects or null. Use explicit type parameters such as `get<number>("n")` for known data. Type arguments do not validate stored values.

Use `bigint` or decimal strings for exact integer arguments outside JavaScript's safe range. Unsafe top-level integer replies come back as decimal strings. Inside JSON objects, store large integers as strings to prevent rounding. For binary keys and values use WebSocket transport with `Uint8Array`. Retrieve bytes with `getBuffer(key)` or `command(args, { binary: true })`. REST supports binary reads through base64. The SDK rejects binary arguments on its JSON request path.

The Worker caps incoming WS messages at 2 MiB, HTTP bodies at 1 MiB, REST arguments at 8,192 per request, transaction queues at 512 KiB including bookkeeping, and aggregate responses at 8 MiB of RESP2 data before JSON or base64 expansion. Keep batches small enough for their expected replies. A response size failure can occur after writes. The client limits in-flight work to 8,192 commands or 32 MiB of serialized requests.

## Using the upstream client

The [Upstash REST protocol](https://upstash.com/docs/redis/features/restapi) is also usable without this SDK. The stock client appends paths to its base URL. For a named database, put `/db/<name>` in that URL. Use the bare origin for `default`.

```ts
import { Redis } from "@upstash/redis"

const redis = new Redis({
  url: new URL("/db/cache", Bun.env.RADISH_URL!).href,
  token: Bun.env.RADISH_AUTH_TOKEN!,
  retry: false,
})

await redis.set("page", { title: "Greenhouse" })
console.log(await redis.pipeline().get("page").ttl("page").exec())
```

Disable retries to avoid replaying writes after network failures. The tested upstream client version 1.41.1 issues separate automatic batches for reads and writes. Await dependent writes or use an [explicit pipeline or transaction](https://upstash.com/docs/redis/sdks/ts/pipelining/pipeline-transaction).

For direct HTTP requests, send `Authorization: Bearer <token>`. The Worker also accepts `?db=<name>` or `x-radish-db`. Conflicting selectors fail. Configure `RADISH_DATABASE_TOKENS` for per-database secrets. The single-token configuration grants access to every name.

| Method and path | Request | Response |
| --- | --- | --- |
| POST / | JSON array such as `["GET","key"]` | `{"result":"value"}` or `{"error":"..."}` |
| POST /pipeline | JSON array of command arrays | Ordered result or error objects |
| POST /multi-exec | JSON array of command arrays | Ordered objects or one transaction error |
| GET /get/key | Percent-encoded path arguments | Single response |
| POST /set/key?EX=60 | Raw body, including binary data | Single response |

PUT works like POST. JSON command arguments are strings or finite numbers. Pass large integers as decimal strings. `Upstash-Encoding: base64` encodes string values except the simple OK acknowledgment. `Upstash-Response-Format: resp2` returns binary RESP2 for a single command or pipeline and cannot be combined with base64. REST has no persistent connection state, SSE subscriptions, query-string tokens or monitor stream. This prototype does not implement every Upstash feature.

## Reproduce the checks

Run `bun test test/sdk.test.ts` for the Bun loopback suite including deliberately lost replies. Run `bun test/sdk-workerd.ts` for a disposable local Wrangler instance, stock client interoperability, named database isolation and SQLite counters. Override port 19385 with `RADISH_SDK_PORT` if needed. Neither command contacts a managed database or measures deployed Cloudflare latency.
