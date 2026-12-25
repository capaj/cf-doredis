# cf-doredis

**Redis commands for Cloudflare Workers, backed by SQLite in a Durable Object.**

## Why cf-doredis?

Suppose your Worker needs to limit each user to 60 requests a minute and cache an expensive API response for five minutes. A counter in memory only sees requests that reach the same Worker instance. Redis gives you shared state, but you have to provision a separate service, and each lookup can cross an ocean.

With cf-doredis, you deploy the database alongside your Worker and call it through a private binding. One Durable Object coordinates requests for each named database. `rateLimit()` checks and updates a counter atomically. `getOrSet()` lets concurrent cache misses share one load. Like `set()` and `incr()`, both default to [fast writes with optional durability confirmation](#write-durability). Cache hits and denied requests write zero SQLite rows.

The embedded client also supports strings, hashes, lists, sets, sorted sets, TTLs, transactions and automatic batching. You can use it without a Redis server, database URL or credentials. Each database runs in [one location](#where-does-the-database-run), so [latency depends on placement](#benchmarks).

- [Why choose cf-doredis over Upstash Redis?](docs/vs-upstash.md) Compare the cost of 10 million reads and see which calls were faster from a Cloudflare Worker.
- [Why choose cf-doredis over Radish?](docs/vs-radish.md) Compare the binding, Redis client support and how much storage work each read and write triggers.

Forked from [Dhravya/radish](https://github.com/Dhravya/radish/tree/98768e8124ca24ec3f76211daa45290392f6eefa). [MIT](LICENSE) © 2024 Dhravya Shah. The optional Lua build includes [additional third-party notices](lua/THIRD_PARTY.txt).

## Install in an existing Worker

From the directory containing your Worker's Wrangler configuration, install [cf-doredis from npm](https://www.npmjs.com/package/cf-doredis) and initialize the binding.

```sh
npm install cf-doredis
npx cf-doredis init
npx wrangler types
```

The initializer registers a SQLite-backed Durable Object, adds a `REDIS` binding and appends `export { RedisDO } from "cf-doredis";` to the Worker entrypoint. Keep this export alongside your application's handler. The last command refreshes TypeScript's `Env` interface. JavaScript projects can skip it.

```ts
import { Redis } from "cf-doredis"
export { RedisDO } from "cf-doredis"

export default {
  async fetch(_request, env) {
    using db = Redis.fromBinding(env.REDIS.getByName("main"))
    const visits = await db.incr("visits")
    return Response.json({ visits })
  },
} satisfies ExportedHandler<Env>
```

Run `npx wrangler dev` and request the route twice to see the counter advance. Wrangler uses [local storage by default](https://developers.cloudflare.com/workers/local-development/bindings-per-env/), separate from your deployed data. Your app controls access. Initialization does not deploy anything or open a Redis endpoint.

### How long does the database live?

**The database survives requests, idle time and normal Worker redeploys.** Suppose Friday's last request returns 42 for `visits` and storage confirms that write. You deploy a code update on Saturday. If nobody visits over the weekend, Monday's first request returns 43.

A Durable Object runs code on demand and has its own persistent storage. When you first deploy `RedisDO`, Cloudflare gives your Worker a *namespace* for its named databases. The `env.REDIS` binding points to that namespace. Within that namespace, `getByName("main")` always selects the same SQLite database. `getByName("other")` selects a separate one.

- **When the handler returns**, `using db` closes the client session. Storage persists independently. A [fast write](#write-durability) can still be awaiting confirmation.
- **When traffic stops**, Cloudflare can [unload the object from memory](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/). It restarts on demand with the same data. A key set with `{ ex: 60 }` still expires after a minute.
- **When you redeploy**, the same `RedisDO` namespace and database name still point to your data. [Deleting the Durable Object class](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/) permanently removes every database in its namespace.

### Where does the database run?

**Each named database runs in one Cloudflare location.** By default, [your Worker runs near each visitor](https://developers.cloudflare.com/workers/configuration/placement/). Cloudflare picks a location for `main` on first use, usually near the Worker making that first call. A setup script that populates the database before the first visitor arrives can influence this choice.

The Worker and database are *colocated* when they run in the same data center. Embedding cf-doredis doesn't guarantee that. In [our placement tests](bench/duel/README.md#how-placement-was-checked), a Worker in Ashburn created four databases. The first three reported Newark, Chicago and Newark. The fourth reported Ashburn.

Once Cloudflare places `main` in Frankfurt, for example, a Worker in Virginia still sends every read and write to Frankfurt. That extra round trip adds latency. Using different names for different regions creates independent databases. cf-doredis doesn't sync them.

If most of your traffic comes from Western Europe, you can [suggest that region](https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint) in the example above.

```ts
using db = Redis.fromBinding(env.REDIS.getByName("main", { locationHint: "weur" }))
```

Cloudflare considers the hint only on first access. It can't guarantee a specific location or move an existing database.

### Do I need backups?

For caches you can rebuild and short-lived rate limits, you can usually skip scheduled backups. For data you can't recreate, keep an independent copy and test how you'll restore it.

After an accidental `FLUSHDB`, Cloudflare's [point-in-time recovery API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api) can roll back the **entire deployed database** to a point in the past 30 days. This requires code inside the Durable Object. cf-doredis doesn't expose a restore command.

To [download a SQLite copy](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#export-a-sqlite-database) as `main.sqlite`, replace `my-app` with your deployed Worker's name and run the Cloudflare CLI with at least Editor access.

```sh
cf durable-objects export --worker my-app --class RedisDO --name main
```

### Init options

```sh
npx cf-doredis init --dry-run
npx cf-doredis init --config ./app/wrangler.jsonc --binding CACHE
npx cf-doredis init --env staging
```

- Run with Node and a current Wrangler. Bun is only required for the optional TCP bridge and developing this package.
- Discovery checks the working directory for `wrangler.jsonc`, `wrangler.json` or `wrangler.toml`. The configuration needs a `main` path to an existing JavaScript or TypeScript Worker module. For a generated entrypoint, [configure the source manually](#add-it-to-a-worker).
- The default binding is `REDIS`. An existing local `RedisDO` binding is reused. Choose another name with `--binding` if an unrelated binding already uses that name. A second run leaves completed setup unchanged.
- New configurations use [Wrangler class exports](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/). A project that already uses `migrations` gets an additional SQLite migration if needed. The CLI preserves existing migration history and rejects conflicting storage or class declarations.
- By default the command configures the top-level Worker. Use `--env` for each named environment that needs the binding. If environments share a source file, they also share the class re-export. Use matching configuration and environment flags with `wrangler types`.

## Test a local package

From a checkout with Bun and Node installed, run `bun install --frozen-lockfile` and `npm pack`. Install the resulting archive in your app with `npm install /path/to/cf-doredis-0.5.1.tgz`, then run the same `init` and `wrangler types` commands. The package ships ESM JavaScript and type declarations. It has no runtime npm dependencies.

## Run locally

To try the example in this repository with its existing `DATABASE` binding, run these commands from the checkout.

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

## Write durability

**Upgrading?** Fast mode became the default for `set()`, `incr()`, `getOrSet()` and `rateLimit()` in 0.4.0. In 0.5.0 it also covers `setex()`, `psetex()`, and `expire()`, `getex()` and `persist()` on strings. Since 0.5.1 reads no longer wait for a fast write that is still being saved. The optional bridge follows the same defaults. Upgrade the client and the Durable Object together. Releases before 0.4.0 cannot read the [packed records](#choosing-a-storage-layout).

Await each result. The operation runs atomically on the object, which can reply before storage confirms it. Other requests see the new value right away. A failure during that interval can restore a stale value or its old expiry, repeat a counter number, cause another cache miss or grant the same allowance again.

Use **`strict: true` on every write for a key** when losing an acknowledged write matters. Examples include locks, unique sequences and hard quotas. A strict cache hit waits for pending writes to the cached value and preserves its TTL.

```ts
await db.set("page:home", html, { ex: 60 })
const visits = await db.incr("visits")

await db.set("session:" + id, session, { ex: 3600, strict: true })
const sequence = await db.incr("sequence", { strict: true })
const items = await db.getOrSet("catalog:public", loadCatalog, { ex: 300, strict: true })
const quota = await db.rateLimit("exports:" + userId, {
  limit: 10, windowMs: 60_000, strict: true,
})
```

Both modes see the same keys. Transactions, Lua scripts and other commands such as `DEL`, `HSET` and `INCRBY` retain confirmed writes. So does `expire()` on a hash, list, set or sorted set. A strict call cannot recover an earlier lost write. See the [SDK guide](sdk/README.md#set-and-incr) for fallback behavior, wire syntax and [background cache fills](sdk/README.md#background-cache-fills).

## Add it to a Worker

For manual setup, keep your application's entrypoint and export `RedisDO` as shown above. The example below uses the repository's `DATABASE` name and Wrangler's migration format. Choose the next unused migration tag and preserve any existing migrations. If your config uses `exports`, add `RedisDO` there with `type: "durable-object"` and `storage: "sqlite"` instead of adding a migration. The app decides which users may access each key and database. A binding can run destructive commands, so keep it inside trusted code.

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

**Local inspection.** In an initialized npm project with Bun and Wrangler installed, stop the local Worker and run `npx cf-doredis connect --binding REDIS --db main --port 16379`. For this repository, stop the local example, then run the following from the same directory. The bridge temporarily opens the same Wrangler SQLite state. Use an unused loopback port. Any local client with access to it can write or delete keys.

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

Fast writes use the KV API of the same SQLite-backed object. New strings of 928–1,088 bytes with keys up to 64 bytes can share a KV record. In a [deployed Cloudflare test](bench/limiter/strings.md#deployed-1-kib-storage), 1 MiB of 1 KiB values used **1.47 MiB** in fast mode, down from 4.56 MiB. Expiring cache entries used **1.56 MiB**, down from 4.68 MiB. No configuration is needed.

Reads can take extra KV lookups after a restart. Existing individual KV keys keep their format on overwrite. New code can read both formats. Once you write packed data, older versions cannot see those keys. Use `strict: true` whenever you need confirmation before the reply.

New databases use `DOREDIS_META_LAYOUT=integer` by default for the SQL table. In a [deployed comparison](TECHNICAL.md#page-growth-and-schema-tradeoff), 1 KiB strings used about 67% less SQLite space than with the blob layout. For SQL workloads dominated by 64–256 B values, set `DOREDIS_META_LAYOUT=blob` in Wrangler's `vars` before the first request to keep the smaller footprint at those sizes.

The setting only applies when a database is created. Existing cf-doredis databases keep their layout, even after `FLUSHDB`. To switch layouts, restore a verified export into a fresh database. There is no automatic conversion. The [paid 10 GB limit](https://developers.cloudflare.com/durable-objects/platform/limits/) covers the entire SQLite database, including keys, indexes and page overhead.

A string can hold **8 MB (8,000,000 bytes)**. Creating a string without expiry takes one KV put or one SQL row write. The key and value together can occupy 8,388,352 bytes, reserving 256 bytes for SQLite metadata. Requests and replies each have an 8 MiB budget. Send large values individually and use RPC or WebSockets for binary data. See [SDK limits](sdk/README.md#payload-limits).

## Benchmarks

### SET and INCR

With **both the Worker and Durable Object in Ashburn, Virginia (IAD)**, the fast default saved 13–14 ms at the median. The [deployed benchmark](bench/limiter/strings.md) timed 64 warm rounds per mode with fresh SDK sessions, changing 256 B values and a separate counter per mode. Each cell shows **p50 / p95 in milliseconds**.

| Operation | Default | Strict |
| --- | ---: | ---: |
| SET | 6 / 8 | 19 / 21 |
| SET EX | 5 / 8 | 19 / 22 |
| INCR | 6 / 9 | 19 / 22 |

After fast replies, a separate verification RPC waited another 12 ms median inside storage sync. Across eight bursts of 32 concurrent INCR calls, every burst returned 1 through 32 exactly once and persisted 32.

### Cache hits and rate limits

In a [deployed benchmark](bench/limiter/README.md) with **both the calling Worker and the Durable Object in Ashburn, Virginia (IAD)**, the default SDK admitted requests in **6 ms median, 9 ms p95**. With `strict: true` the same operation took **22 ms median, 25 ms p95**. These are warm, single-caller timings over 64 rounds per mode. Fast mode sends the decision earlier. The storage write still has to finish.

In a [separate Ashburn run with packed storage](bench/limiter/cache.md), a 1 KiB `getOrSet()` miss took **9 ms median with a ready value** and **12 ms with an async loader**. Strict mode took 22 ms and 26 ms respectively. Cache hits took 8 ms in both modes. The loader returned a fixed payload so these times exclude origin latency.

The [local workerd probe](bench/native.ts) also counted storage operations. Sixteen concurrent cache misses ran the loader once. The next 16 requests hit the cache. Counts are totals for each row and exclude later expiry cleanup.

| Operation | SQL rows read / written | DO KV reads / writes | Alarm schedules |
| --- | ---: | ---: | ---: |
| Start the first fast window | 2 / 0 | 0 / 2 | 1 |
| Admit in that window | 0 / 0 | 1 / 1 | 0 |
| Deny in that window | 0 / 0 | 1 / 0 | 0 |
| Start a strict window on another key | 3 / 2 | 1 / 0 | 0 |
| Admit in that strict window | 2 / 1 | 1 / 0 | 0 |
| Deny in that strict window | 1 / 0 | 1 / 0 | 0 |
| Cache miss with a ready value and TTL | 1 / 0 | 1 / 2 | 0 |
| Strict cache miss with a ready value and TTL | 3 / 2 | 1 / 0 | 0 |
| 16 concurrent cache misses, one shared fill | 17 / 0 | 32 / 2 | 0 |
| 16 cache hits | 0 / 0 | 16 / 0 | 0 |

The SQL columns come from SQLite cursors. The KV columns count keys accessed through the same object's KV API, which [also incurs SQLite charges](https://developers.cloudflare.com/durable-objects/platform/pricing/#sqlite-storage-backend). The first window had the earliest deadline. An earlier expiry can require another alarm schedule. Run `bun bench/native.ts` to reproduce.

### Latency from deployed Workers

On 20 December 2026 we tested [the default fast mode](bench/duel/fast.md) against Upstash REST inside the same Ashburn Worker. The Durable Object was in Ashburn and Upstash served requests from Northern Virginia (`us-east-1`). Each operation had 128 pairs.

![Ashburn latency in milliseconds. Fast SET with expiry took 7 ms median and 11 ms p95 with cf-doredis, versus 6 ms and 14 ms with Upstash.](assets/ashburn-latency.svg)

**Two sequential GETs took 9 ms median with cf-doredis and 11 ms with Upstash.** Upstash had a 1 ms median advantage on SET with expiry. All 128 cf-doredis SETs used the fast path, which can [acknowledge a write before storage confirms it](#write-durability).

**Waiting for the key?** By default the session opens on the first command. Opt in with [`preconnect: true`](sdk/README.md#opening-a-session-early) to open it during other work. In a [separate Ashburn run](bench/duel/first.md) with a simulated 5 ms wait, the wait and first GET together took 7 ms median with preconnection, 11 ms with the default and 10 ms with Upstash. When the key was ready immediately, Upstash led 5 ms to 6 ms.

#### Earlier two-region tests with confirmed writes

On 19 December 2026 we timed the v0.3.0 `Redis.fromBinding()` RPC client and the Upstash REST SDK inside the same deployed Worker. Each cell shows **p50 / p95 in milliseconds** across 128 pairs. The first GET opens the RPC session. The next GET reads a different key in the same request. Both GETs and SET EX use 256 B values. The eight GETs form one pipeline of 4 KiB values. The three linked GETs look up a session, then a user, then a profile.

#### Both databases in Northern Virginia

The Ashburn and Frankfurt Workers accessed [the same two databases](bench/duel/results.md). From Frankfurt, both first GETs took 97 ms at the median.

| Worker | Database | First GET | Next GET | 8 GETs | SET EX | 3 linked GETs |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Ashburn (IAD) | cf-doredis · Ashburn (IAD) | 7 / 13 | 2 / 5 | 8 / 22 | 27 / 31 | 12 / 26 |
| Ashburn (IAD) | Upstash · N. Virginia (`us-east-1`) | 6 / 11 | 5 / 10 | 6 / 13 | 6 / 10 | 16 / 25 |
| Frankfurt (FRA) | cf-doredis · Ashburn (IAD) | 97 / 112 | 93 / 107 | 112 / 121 | 116 / 125 | 282 / 296 |
| Frankfurt (FRA) | Upstash · N. Virginia (`us-east-1`) | 97 / 125 | 97 / 100 | 98 / 191 | 98 / 107 | 291 / 315 |

#### One cf-doredis database per Worker region

We populated [two independent Durable Objects](bench/duel/regional.md). **From Frankfurt, a local object brought the first GET down to 7 ms.** Upstash still served the data from Virginia. We didn't test a Frankfurt Upstash replica. The two cf-doredis objects don't sync.

| Worker | Database | First GET | Next GET | 8 GETs | SET EX | 3 linked GETs |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Ashburn (IAD) | cf-doredis · Ashburn (IAD) | 6 / 10 | 2 / 4 | 8 / 14 | 16 / 19 | 10 / 19 |
| Ashburn (IAD) | Upstash · N. Virginia (`us-east-1`) | 6 / 16 | 5 / 10 | 6 / 18 | 5 / 9 | 16 / 36 |
| Frankfurt (FRA) | cf-doredis · Frankfurt (FRA) | 7 / 12 | 2 / 5 | 8 / 13 | 19 / 22 | 11 / 17 |
| Frankfurt (FRA) | Upstash · N. Virginia (`us-east-1`) | 97 / 101 | 97 / 99 | 97 / 100 | 97 / 101 | 290 / 298 |

All 4,096 pairs passed validation. Timings exclude the trip from the user to the Worker. The Workers and databases could already be warm. See [how we checked locations](bench/duel/README.md#how-placement-was-checked), the [raw samples and reproduction steps](bench/duel/README.md) and the full reports above for automatic pipelines, larger values and p99.

### Write latency

In an [earlier Ashburn test of confirmed writes](bench/writes/README.md), a raw SQLite update took 26 ms median and SET EX took 27 ms. Cloudflare waits for [storage confirmation](https://blog.cloudflare.com/sqlite-in-durable-objects/#fast-writes-with-output-gates) on that path. Eight independent SET EX calls took **186 ms sequentially and 28 ms together** with the SDK's default automatic batching. Use `await Promise.all(...)` on one client for independent calls, or `db.multi().exec()` for an atomic group.

### Current RPC client on local workerd

With 256 B values, 200 sequential GETs took 7 ms and 100 pipelines of 16 GETs took 11 ms. Each figure is the median **total time** over nine warm runs on one machine. These local timings exclude network latency. Run `bun bench/binding.ts` from a full clone to [repeat the benchmark](bench/README.md).

## Guides and evidence

| Start here | What you will find |
| --- | --- |
| [Binding and network SDK](sdk/README.md) | API, batching, binary values, transactions and disconnect handling |
| [Technical report](TECHNICAL.md) | Audit, architecture, measured results, correctness and remaining risks |
| [Benchmarks](bench/README.md) | Reproduction instructions and raw measurements |
| [Earlier six-location comparison](bench/worker/README.md) | Historical measurements of the bridge and Upstash REST |
| [Embedded cf-doredis vs Upstash](bench/duel/README.md) | Ashburn and Frankfurt with a shared object and with an object in each Worker location |
| [Embedded cf-doredis vs replicated D1](bench/d1/README.md) | Two Worker locations, two primary placements, verified replica and primary routes |
| [Lua experiment](lua/README.md) | Optional Lua 5.1 Wasm worker, limits, rebuild and tests |
| [Progress journal](PROGRESS.md) | Decisions, verification and outstanding work |

## Verify

```sh
bun run typecheck
bun run test
bun run test:package
bun run build:redis
bun run integration
bun run diff
bun bench/binding.ts
bun bench/storage.ts
bun run bench
```

The optional reference build uses fetch, tar, make and a C compiler. It verifies a pinned Redis 7.4.11 archive and stays in the ignored `.bench` directory. Alternatively, supply a compatible executable via `REDIS_SERVER`. Tests start private loopback processes. Paid runs require separate credentials and explicit flags described in the [benchmark guide](bench/README.md).
