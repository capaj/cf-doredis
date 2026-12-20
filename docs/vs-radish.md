# Why choose cf-doredis over Radish?

**Choose cf-doredis if your Cloudflare Worker is the database client.** You can add Redis commands to an existing app with a Wrangler binding, keep the database private and still inspect it with `redis-cli` during development.

cf-doredis is an [MIT-licensed](../LICENSE) fork of [Dhravya Shah's Radish](https://github.com/Dhravya/radish/tree/98768e8124ca24ec3f76211daa45290392f6eefa). Both projects use one SQLite-backed Durable Object per named database. Radish is a good starting point when the main job is serving existing Redis clients or moving cold values into R2.

## What changes in your app?

| Decision | cf-doredis | Radish at [`98768e8`](https://github.com/Dhravya/radish/tree/98768e8124ca24ec3f76211daa45290392f6eefa) |
| --- | --- | --- |
| Default client path | TypeScript calls over a private Durable Object binding | Redis protocol over a hibernating WebSocket, with a Bun shim for TCP clients |
| Setup | [`cf-doredis init`](../README.md#install-in-an-existing-worker) adds the binding and class export to your app | [Deploy the Worker](https://github.com/Dhravya/radish/blob/98768e8124ca24ec3f76211daa45290392f6eefa/README.md#running) with Alchemy and configure the connection token |
| Storage | SQLite, including the object's internal KV table | SQLite with [R2 tiering](https://github.com/Dhravya/radish/blob/98768e8124ca24ec3f76211daa45290392f6eefa/README.md#tiering) for eligible values |
| String value limit | [8,000,000 bytes](../sdk/README.md#payload-limits) within the key and request limits | [1 MiB](https://github.com/Dhravya/radish/blob/98768e8124ca24ec3f76211daa45290392f6eefa/src/errors.ts#L20) |
| Client connections | [Optional bridge](../README.md#optional-redis-bridge) for WebSockets, Redis protocol, WATCH, Pub/Sub and REST | WebSocket sessions are built in |

Radish's router handles the upgrade. Subsequent messages go directly to the object. If your app only uses the binding, cf-doredis [keeps the router, socket sessions, Redis protocol parser and R2 code out of the Worker bundle](../test/embedded-workerd.ts). You still get strings, hashes, lists, sets, sorted sets, expiry, pipelines and atomic transactions.

## Build a rate-limited leaderboard

With the [`REDIS` binding installed](../README.md#install-in-an-existing-worker), the same client can read a sorted set, limit each player to 60 requests per minute and cache the public top ten for five seconds. The Worker supplies the authenticated player ID.

```ts
import { Redis, type RedisDO } from "cf-doredis"

type Env = { REDIS: DurableObjectNamespace<RedisDO> }

async function leaderboard(env: Env, playerId: string) {
  using db = Redis.fromBinding(env.REDIS.getByName("game"))
  const quota = await db.rateLimit(`board:limit:${playerId}`, {
    limit: 60, windowMs: 60_000,
  })
  if (!quota.success) return new Response("Too many requests", { status: 429 })

  const top = await db.getOrSet(
    "board:top",
    () => db.zrange("scores", 0, 9, { rev: true }),
    { ex: 5 },
  )
  return Response.json(top)
}
```

[`rateLimit()`](../sdk/README.md#native-rate-limits-and-cache-fills) checks and updates a fixed window atomically. A denial writes nothing. Concurrent misses for `board:top` can share one load. A restart can cause another load, so keep the loader safe to repeat.

On `main`, these helpers, `set()` and `incr()` can reply before persistence finishes. A failure can lose a recent update. For a hard quota, use [`strict: true`](../README.md#write-durability) on every check. [Build from source](../README.md#test-a-local-package) for the new durability options introduced after v0.3.0.

## Why an expiring key changes the cost of reads

[Radish checks the next expiry after every WebSocket message](https://github.com/Dhravya/radish/blob/98768e8124ca24ec3f76211daa45290392f6eefa/src/do.ts#L36-L70). While any deadline exists, it schedules an alarm again. [Cloudflare counts one row write per `setAlarm()` call](https://developers.cloudflare.com/durable-objects/platform/pricing/#sqlite-storage-backend), even if the message only reads data.

We ran [the same WebSocket workload](../bench/baseline.ts) on local workerd with a 256-byte value and a ten-minute TTL. The [Radish adapter](../bench/original.ts) uses the pinned engine and reproduces its alarm logic. We also checked the current cf-doredis bridge with both fast and confirmed writes.

| 1,024 GETs with a pending expiry | Radish alarm schedules | cf-doredis alarm schedules |
| --- | ---: | ---: |
| One GET per message | 1,024 | 0 |
| 16 GETs per message | 64 | 0 |

These counts exclude the initial TTL write. No alarm fired during the reads. At $1 per million row writes after the included allowance, 10 million individual messages under these conditions would cost $10 in alarm scheduling alone on Radish. The [original](../bench/results/original.json) and [earlier optimized](../bench/results/optimized.json) runs recorded the same scheduling counts.

The [cf-doredis scheduler](../src/expiry.ts) recovers the saved wake time on startup and leaves it alone when it's already early enough. Reads enforce the exact deadline even if cleanup runs later.

Writes also touch fewer rows. With confirmation enabled, a fresh plain SET wrote **one SQL row** in cf-doredis and **four** in Radish. An overwrite wrote **one versus three**. The [schema](../src/schema.ts) keeps string bytes and metadata together. We measured storage operations locally. We haven't compared the two engines' deployed latency.

## Keep your tools and protect existing data

- **Local debugging.** Stop your local Worker, then use [`cf-doredis connect`](../shim/README.md#inspect-a-local-binding) to inspect its local SQLite state with `redis-cli`. Production can keep using only the private binding.
- **R2 or persistent network clients.** Keep Radish if its server setup and cold tier already suit your clients. The embedded cf-doredis database [must fit in one object](../README.md#choosing-a-storage-layout). Its network bridge is a separate opt-in.
- **Moving from Radish.** The original split string tables require a fresh namespace. Rebuild disposable caches. For persistent data, export through the old engine, restore into a new database and verify values, types and remaining TTLs before switching traffic.
