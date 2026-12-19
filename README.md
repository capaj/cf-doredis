# cf-doredis

Embed Redis commands in your Cloudflare Worker. One named SQLite-backed Durable Object holds each database. The default package includes strings, hashes, lists, sets, sorted sets, TTLs, transactions, automatic batching, rate limits and cache loaders. Your Worker calls it through a trusted binding. No database URL, Redis listener, secret or router is required.

Forked from [Dhravya/radish](https://github.com/Dhravya/radish/tree/98768e8124ca24ec3f76211daa45290392f6eefa). [MIT](LICENSE) © 2024 Dhravya Shah. The optional Lua build includes [additional third-party notices](lua/THIRD_PARTY.txt).

## Run locally

Use Bun and Node with this checkout. The package is private and has no npm release. Another Bun app can use a local dependency with `bun add ../cf-doredis` from a sibling directory.

```sh
bun install --frozen-lockfile
bun run dev
```

Run `curl http://127.0.0.1:1337/` twice in another terminal. The [example Worker](examples/worker.ts) increments a persistent counter, caches a greeting and rate-limits its demo route. Only the application route is exposed.

## Native rate limiting and caching

Use one [RPC session](sdk/README.md#embedded-worker-sessions) per incoming Worker request and database. Export `RedisDO` from the Worker entrypoint and use the `DATABASE` binding and SQLite migration in [wrangler.jsonc](wrangler.jsonc). For an existing object, follow the [binding guide](bench/embedded/README.md#use-the-binding-in-an-app) to keep the same namespace. The binding is trusted and bypasses HTTP authentication.

```ts
import { Redis, RedisDO } from "cf-doredis"
export { RedisDO }

type Env = { DATABASE: DurableObjectNamespace<RedisDO> }

async function catalog(env: Env, userId: string, loadCatalog: () => Promise<string[]>) {
  using db = Redis.fromBinding(env.DATABASE.getByName("shop"))
  const quota = await db.rateLimit("catalog:limit:" + userId, { limit: 60, windowMs: 60_000 })
  if (!quota.success) {
    const seconds = Math.max(1, Math.ceil((quota.reset - Date.now()) / 1000))
    return new Response("Too many requests", { status: 429, headers: { "Retry-After": String(seconds) } })
  }
  const items = await db.getOrSet("catalog:public", loadCatalog, { ex: 300 })
  return Response.json(items)
}
```

The quota check and conditional catalog lookup use one [billable RPC session](https://developers.cloudflare.com/durable-objects/platform/pricing/#compute-billing). Each user has a fixed window starting with their first accepted call. The public catalog is shared. Include the tenant, user and relevant query parameters in cache keys for personalized responses. The [TypeScript SDK](sdk/README.md#native-rate-limits-and-cache-fills) also exposes both methods over WebSockets and REST. See [measured write counts](TECHNICAL.md#native-rate-limits-and-cache-fills).

## Add it to a Worker

For a new database, keep your application's entrypoint and add the binding and migration below to its Wrangler config. Choose the next unused migration tag. Export `RedisDO` from your entrypoint as shown above. The app decides which users may access each key and database. A binding can run destructive commands, so keep it inside trusted code.

```jsonc
{
  "durable_objects": {
    "bindings": [{ "name": "DATABASE", "class_name": "RedisDO" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["RedisDO"] }]
}
```

For a separate database Worker, [wrangler.jsonc](wrangler.jsonc) deploys just the object class with workers.dev disabled. Add `script_name` pointing to the owner in your app's binding and import `Redis` from `cf-doredis/client`. The app needs no class migration in this arrangement. Use `bun run wrangler deploy --dry-run` to check the owner.

**Upgrading from cf-radish.** Keep the existing owner Worker name, class name `RedisDO`, migration history and name passed to `getByName`. The new sample Worker names create distinct namespaces. No SQLite rewrite is required for the previous unified layouts. Upgrade the client and the owner together because the internal RPC batch format changed. Existing network clients require the bridge. Original upstream split string tables require a verified export and restore.

## Optional Redis bridge

**Local inspection.** Stop the local example, then run the following from the same directory. The bridge temporarily opens the same Wrangler SQLite state. Use an unused loopback port. Any local client with access to it can write or delete keys.

```sh
bun run connect --binding DATABASE --db demo --port 16379
# In another terminal
redis-cli -p 16379 GET visits
redis-cli -p 16379 TTL greeting
```

Stop the bridge before restarting the app. This command uses local state only. It cannot reach a deployed binding. See [the TCP guide](shim/README.md) for a custom config or a remote bridge.

**Network clients.** For WebSockets with hibernation, RESP, WATCH, Pub/Sub or Upstash REST, opt into [wrangler.bridge.jsonc](wrangler.bridge.jsonc). Run `bun run dev:bridge` with `DOREDIS_AUTH_TOKEN` in an ignored `.dev.vars` file. Use `cf-doredis/bridge/client` for the network SDK. Stock `@upstash/redis` can use `http://127.0.0.1:1337/db/demo` with the token and `retry: false`.

The sample bridge is a separate database by default. To serve both RPC and network clients from one owner, re-export the bridge's `RedisDO` in that owner and route authorized traffic through the default export of `cf-doredis/bridge`. Keep the same namespace. The router expects a `DATABASE` binding. A separate Worker cannot add WebSocket methods to a binding-only object.

`DOREDIS_AUTH_TOKEN` authorizes **all** names, including destructive commands and database creation. For separate databases use a secret named `DOREDIS_DATABASE_TOKENS` containing a JSON object mapping allowed names to distinct random tokens. This replaces global access. For example, the value can be `{"cache":"<random-token-a>","sessions":"<random-token-b>"}` with the placeholders replaced. The router authenticates before resolving the object. Only `/health` is public. Benchmark counters require `DOREDIS_METRICS=1` and authentication.

Restrict this prototype to trusted clients and disposable data. Token changes affect new requests and upgrades. Existing sockets can stay authorized. There are no built-in quotas, perimeter abuse controls or tested recovery guarantees. Keep the optional scripting build isolated.

## Choosing a storage layout

New databases use `DOREDIS_META_LAYOUT=integer` by default. In a [deployed comparison](TECHNICAL.md#page-growth-and-schema-tradeoff), 1 KiB strings used about 67% less SQLite space. A plain SET still wrote one row. For workloads dominated by 64–256 B values, set `DOREDIS_META_LAYOUT=blob` in Wrangler's `vars` before the first request to keep the smaller footprint at those sizes.

The setting only applies when a database is created. Existing cf-doredis databases keep their layout, even after `FLUSHDB`. To switch layouts, restore a verified export into a fresh database. There is no automatic conversion. The [paid 10 GB limit](https://developers.cloudflare.com/durable-objects/platform/limits/) covers the entire SQLite database, including keys, indexes and page overhead.

A string can hold **8 MB (8,000,000 bytes)**. A plain `SET` still writes one row. The key and value together can occupy 8,388,352 bytes, reserving 256 bytes for SQLite metadata. Requests and replies each have an 8 MiB budget. Send large values individually and use RPC or WebSockets for binary data. See [SDK limits](sdk/README.md#payload-limits).

## Guides and evidence

| Start here | What you will find |
| --- | --- |
| [Binding and network SDK](sdk/README.md) | API, batching, binary values, transactions and disconnect handling |
| [Technical report](TECHNICAL.md) | Audit, architecture, measured results, correctness and remaining risks |
| [Benchmarks](bench/README.md) | Reproduction instructions and raw measurements |
| [Workers head-to-head](bench/worker/README.md) | Deployed cf-doredis and Upstash latency, placement and transport comparisons |
| [Embedded cf-doredis vs Upstash](bench/duel/README.md) | Ashburn and Frankfurt with a shared object and with an object in each Worker location |
| [Embedded cf-doredis vs replicated D1](bench/d1/README.md) | Two Worker locations, two primary placements, verified replica and primary routes |
| [Lua experiment](lua/README.md) | Optional Lua 5.1 Wasm worker, limits, rebuild and tests |
| [Progress journal](PROGRESS.md) | Decisions, verification and outstanding work |

## Verify

```sh
bun run typecheck
bun run test
bun run build:redis
bun run integration
bun run diff
bun bench/binding.ts
bun bench/storage.ts
bun run bench
```

The optional reference build uses fetch, tar, make and a C compiler. It verifies a pinned Redis 7.4.11 archive and stays in the ignored `.bench` directory. Alternatively, supply a compatible executable via `REDIS_SERVER`. Tests start private loopback processes. Paid runs require separate credentials and explicit flags described in the [benchmark guide](bench/README.md).
