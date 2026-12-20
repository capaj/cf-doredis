# Fast and strict SET and INCR

On 20 December 2026 both the calling Worker and the SQLite-backed Durable Object ran in **Ashburn, Virginia (IAD)**. For warm overwrites and increments, the default SDK returned 13–14 ms sooner at the median. A failed pending write can restore an older value or let the same counter number be issued again. Choose `strict: true` on every write when that matters.

[Worker](app.ts) · [Driver](run.ts) · [Cloudflare observations](../results/strings-default.json) · [Implementation](../../src/fast-strings.ts)

## Deployed latency

Each cell reports **p50 / p95 milliseconds**, nearest rank over 64 measured rounds after one warmup. Each SDK call used a fresh stub and `Redis.fromBinding()`. The Worker rotated the six cases between rounds and measured the awaited calls sequentially. This excludes the trip from the external client to the Worker.

| SDK operation | Mode | Latency (ms) | Follow-up sync (ms) |
| --- | --- | ---: | ---: |
| SET | Default | 6 / 8 | 12 / 13 |
| SET | Strict | 19 / 21 | 0 / 0 |
| SET EX | Default | 5 / 8 | 12 / 12 |
| SET EX | Strict | 19 / 22 | 0 / 0 |
| INCR | Default | 6 / 9 | 12 / 12 |
| INCR | Strict | 19 / 22 | 0 / 0 |

Each case reused a dedicated key. SET changed the 256 B payload every round. SET EX also increased the TTL from 900 seconds by one second per round to force a new cleanup marker. The alarm was already scheduled. INCR started from a missing key during warmup and reached 65. Default keys used the object's KV API and strict keys used SQL.

After each call the Worker used a separate RPC to time `storage.sync()` inside the object and check the stored value, storage path and expiry. The sync column excludes the trip to the object. Its median of 12 ms after a fast reply shows that the write was still pending. The separate verification RPC is specific to the benchmark.

In eight additional bursts, each with a fresh key, **32 concurrent clients returned every integer from 1 to 32 exactly once**. The synced counter was 32 after every burst. This checks concurrency on a healthy object. We did not inject a storage failure, measure loss frequency, test cold starts or measure sustained throughput. The [earlier Upstash comparison](../duel/README.md) used confirmed writes on a different deployment.

## Local storage footprint

The [local workerd storage test](../storage.ts) measured growth of `sql.databaseSize` divided by the combined size of the binary values, excluding the initial database. These are **local storage measurements** for new keys without expiry. They include keys, metadata and SQLite page overhead. The [recorded samples](../results/strings-storage-local.json) use increasing 17-byte keys unless marked shuffled.

| Payload | Keys | Default KV | Strict integer SQL |
| --- | ---: | ---: | ---: |
| 64 B | 1,024 | 2.69× | 2.06× |
| 256 B | 1,024 | 1.55× | 1.55× |
| 1 KiB | 1,024 | 4.55× | 1.52× |
| 1 KiB shuffled | 4,096 | 4.57× | 1.51× |
| 4 KiB | 1,024 | 1.14× | 1.15× |
| 64 KiB | 64 | 1.01× | 1.01× |

Fast writes use [Cloudflare's internal KV table](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/), whose layout cf-doredis cannot change. For capacity-sensitive 1 KiB data, use the integer layout and strict writes from the first insert. Switching an existing KV key to strict mode confirms the update in KV. It does not repack the value into SQL. Both storage APIs use the same object and share its size limit.

The default path submitted one KV key write per plain insert or changed overwrite. Rewriting an identical value with the same deadline can skip that write. An expiring insert also writes a marker. A refresh that changes the cleanup second can touch three KV keys including deletion of the previous marker. INCR preserves the deadline. The [local probe](../native.ts) counts KV and SQL operations separately. KV key counts cannot establish billed row counts.

## Reproduce

Run `bun bench/limiter/summary.ts --strings` to validate the saved deployed run, `bun bench/native.ts` for local command counts and `bun bench/storage.ts` for the local storage comparison. The integer-layout output in `.bench/storage-integer.json` contains the SQL measurements under `storage` and KV measurements under `fast`.

For a live run use the [temporary Worker setup and cleanup](README.md#reproduce). Select the first matching IAD slot before collecting timings. Our Worker reported IAD and objects 0–3 reported EWR, EWR, EWR and IAD. Substitute the matching slot for your deployment.

```sh
bun bench/limiter/run.ts strings 3 --bounded
bun bench/limiter/summary.ts --strings .bench/limiter/strings.json
```

The run uses 65 rounds of six SDK calls, eight bursts of 32 increments, verification RPCs and placement checks. Remove the temporary Worker, namespace and local credentials after testing.
