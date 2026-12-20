# Why choose cf-doredis over Upstash Redis on Cloudflare Workers?

**If your Worker owns a read-heavy cache and most requests come from one region, cf-doredis can cut your database bill.** You deploy a SQLite-backed Durable Object with your app. Your Worker calls it through a private binding, so there's no separate database endpoint to provision or token to rotate.

Upstash is a better fit when several services need a managed database or readers around the world need nearby copies of the same data.

## Two lookups, one Durable Object request

Suppose several URLs point to the same product. The first lookup resolves a slug to an ID. Only then can you look up the product. With the [`REDIS` binding installed](../README.md#install-in-an-existing-worker), the handler can reuse one client for both calls.

```ts
import { Redis, type RedisDO } from "cf-doredis"

type Env = { REDIS: DurableObjectNamespace<RedisDO> }

async function readProduct(env: Env, slug: string) {
  using db = Redis.fromBinding(env.REDIS.getByName("catalog"))
  const id = await db.get<string>(`slug:${slug}`)
  if (id === null) return null
  return await db.get<{ name: string }>(`product:${id}`)
}
```

Both cf-doredis and [Upstash's TypeScript client](https://upstash.com/docs/redis/sdks/ts/pipelining/auto-pipeline) can batch independent commands. These two reads depend on each other, so they still take two round trips. Cloudflare counts the [shared RPC session](https://developers.cloudflare.com/durable-objects/platform/pricing/#compute-billing) as **one Durable Object request**. [Upstash Pay As You Go](https://upstash.com/pricing/redis) counts **two GETs**. Keep the [client](../sdk/README.md#embedded-worker-sessions) local to the incoming request.

## What 10 million reads could cost

Suppose the app already runs on [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/) and serves 5 million requests a month. Both lookups hit every time. This estimate covers only the additional database cost for those reads. It excludes writes and the existing Worker bill, including the $5 monthly plan minimum.

![Estimated monthly database cost for 10 million reads with Cloudflare allowances available. cf-doredis costs $0.60, Upstash Fixed costs $10 and Upstash Pay As You Go costs $20 plus storage.](../assets/monthly-read-cost.svg)

With **cf-doredis**, the two GETs share a session. Cloudflare includes 1 million of the 5 million sessions, leaving 4 million at $0.15 per million. **Upstash Pay As You Go** counts all 10 million GETs at $0.20 per 100,000. **Upstash Fixed** costs $10 for the entry plan with no extra read regions.

The example uses [Cloudflare](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [Upstash](https://upstash.com/pricing/redis) prices checked on 20 December 2026. It assumes one database that fits the $10 plan's 250 MB storage, 50 GB monthly bandwidth and throughput limits. For smaller workloads, Upstash Free covers 500,000 commands per month.

**Check your Cloudflare account first.** The $0.60 estimate assumes the full monthly Durable Object allowances are available, including 5 GB-months of storage, 25 billion row reads and 400,000 GB-seconds of duration. Other apps share those allowances.

After those allowances, the same sessions cost $0.75 and 10 million single-row reads cost $0.01. Storage and duration are extra. [Cloudflare rounds duration overages](https://developers.cloudflare.com/durable-objects/platform/pricing/#compute-billing) up to blocks of one million GB-seconds at $12.50 each. Crossing that boundary can make Upstash Fixed cheaper. For a busy cache, also count the [writes to fill and expire entries](../bench/limiter/strings.md#deployed-1-kib-storage).

## Which calls are faster?

We timed both clients inside the **same Ashburn Worker** on 20 December 2026. The Durable Object was in Ashburn and Upstash served requests from Northern Virginia (`us-east-1`). We measured [128 pairs per operation](../bench/duel/fast.md#worker-in-ashburn-iad) with cf-doredis in its default fast mode. Times exclude the trip from the visitor to the Worker.

![Median and p95 latency for six operations. Both GETs together took 9 ms median and 14 ms p95 with cf-doredis, versus 11 ms and 19 ms with Upstash.](../assets/ashburn-latency.svg)

**Reusing the session paid off on the second GET.** Its median was 2 ms with cf-doredis and 5 ms with Upstash. Across both reads together, cf-doredis finished first in 93 of 128 pairs. Upstash had the lower median for the first read and the pipeline.

**If the key depends on another service**, you can [open the session early](../sdk/README.md#opening-a-session-early). In a [separate experiment](../bench/duel/first.md) with a simulated 5 ms wait for the key, the total time through the first GET was 7 ms median with preconnection versus 10 ms with Upstash. Preconnection gave no median improvement when the key was ready immediately.

**For SET with expiry, Upstash led at the median** (6 ms vs 7 ms) **and cf-doredis at p95** (11 ms vs 14 ms). The [benchmark](../bench/duel/README.md#what-was-measured) verified that all 128 SETs took the fast path. This measures time to acknowledgement. A failure before storage confirms the write can lose it. Use [`strict: true`](../README.md#write-durability) consistently when that matters.

**Placement can outweigh the choice of client.** In an earlier [v0.3.0 test from Frankfurt](../bench/duel/results.md#worker-in-frankfurt-fra), the first GET to Virginia took 97 ms median for both. [A Frankfurt object](../bench/duel/regional.md#worker-in-frankfurt-fra) took 7 ms, but it held independent data. We didn't test a Frankfurt Upstash replica. Choose [Upstash read regions](https://upstash.com/docs/redis/features/globaldatabase) if you need that replication.

## Where to start

Start with a cache you can rebuild. [`getOrSet()`](../sdk/README.md#native-rate-limits-and-cache-fills) lets concurrent misses share an origin load. Measure from your busiest Worker locations before moving more data. Each named database has [one location](../README.md#where-does-the-database-run) and a [10 GB SQLite limit on Workers Paid](https://developers.cloudflare.com/durable-objects/platform/limits/). You own upgrades and recovery.

If you're migrating rate limits, check the policy too. [Upstash](https://upstash.com/docs/redis/sdks/ratelimit-ts/algorithms) supports sliding windows and token buckets. The built-in cf-doredis `rateLimit()` uses a fixed window that starts with the first accepted request. Switching can change which requests you admit.
