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

## Deployed 1 KiB storage

On 20 December 2026, grouping up to four strings per KV record cut SQLite growth by **67.8% for fast SET** and **66.7% for expiring cache entries**. Strict SET used the same integer SQL layout in both runs. The [binding workload](packing.ts) used fresh SQLite-backed objects and real Cloudflare storage. The Worker ran in Ashburn (IAD). Objects ran in Ashburn, Newark (EWR), Atlanta (ATL) or Miami (MIA). This compares storage and key operations across placements. See the [separate colocated cache benchmark](cache.md) for latency.

**[Previous engine](../results/packing-before.json)** at [8c3dc98](https://github.com/capaj/cf-doredis/commit/8c3dc98319f926a59b4a796a168d19be44aecf10).

| Workload | Worker → object | Storage / payload | Insert reads | Warm GET reads | First pass reads |
| --- | --- | ---: | ---: | ---: | ---: |
| Fast SET | IAD → IAD | 4.56× | 1.00 | 1.00 | 1.00 |
| Strict SET | IAD → IAD | 1.52× | — | — | — |
| Fast getOrSet with TTL | IAD → EWR | 4.68× | 1.00 | 1.00 | 1.00 |

**[Packed engine](../results/packing.json)** with the same driver.

| Workload | Worker → object | Storage / payload | Insert reads | Warm GET reads | First pass reads |
| --- | --- | ---: | ---: | ---: | ---: |
| Fast SET | IAD → ATL | 1.47× | 2.59 | 1.00 | 3.21 |
| Strict SET | IAD → IAD | 1.52× | — | — | — |
| Fast getOrSet with TTL | IAD → MIA | 1.56× | 2.59 | 1.00 | 3.21 |

Each row inserts 1,024 distinct 1,024-byte values under increasing 17-byte keys, overwrites every value, then checks every byte. Pipelines hold 64 commands. SET uses pseudorandom binary data. Cache fills use padded text with a 15-minute TTL. Overwrites keep the deadline. The ratio is the change in [databaseSize](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#databasesize) after `storage.sync()`, divided by 1 MiB. All six objects started at 45,056 bytes. None grew during the overwrites. These small samples cannot establish full-database capacity.

Read columns count KV key lookups per command, excluding SQL and setup. Warm GET runs immediately after the overwrites. First pass uses a fresh instance of the lookup code on the same live object and checks all bytes again. It models loss of in-memory routing information. It does not measure actual eviction latency. Startup read one KV record for plain strings and two for packed expiring strings. The [restart test](../../test/embedded-workerd.ts) also checks GET and SCAN across a local workerd process restart.

Both versions submitted **1,024 KV data writes** on plain insert and 1,024 on overwrite, with zero SQL mutations. Expiring fills submitted 1,024 additional marker writes and one alarm schedule. All GET phases had zero writes or schedules. Strict SET recorded 1,024 SQL row writes in each mutation phase.

**Independent row count.** [Cloudflare's periodic metrics](../results/packing-rows.json) reported **2,064 rows written** on the Atlanta object during the packed SET run. The empty snapshot recorded 16 schema writes. Subtracting these leaves 2,048 rows for 1,024 inserts and 1,024 overwrites, exactly **one row per changed SET** across the run. The 5,949 rows read include setup, verification and key enumeration. These are aggregate metrics. The KV counters in the tables count lookups, including misses. Cloudflare's delayed analytics returned incomplete coverage across objects, so the TTL figures above count submitted keys only. See [SQLite storage billing](https://developers.cloudflare.com/durable-objects/platform/pricing/#sqlite-storage-backend).

## Local storage footprint

The [local workerd storage test](../storage.ts) measured growth of `sql.databaseSize` divided by the combined size of the binary values, excluding the initial database. These are **local storage measurements** for new keys without expiry. They include keys, metadata and SQLite page overhead. The [recorded samples](../results/packing-local.json) use increasing 17-byte keys unless marked shuffled.

| Payload | Keys | Default KV | Strict integer SQL |
| --- | ---: | ---: | ---: |
| 64 B | 1,024 | 2.69× | 2.06× |
| 256 B | 1,024 | 1.55× | 1.55× |
| 1 KiB | 1,024 | 1.47× | 1.52× |
| 1 KiB shuffled | 4,096 | 1.42× | 1.51× |
| 4 KiB | 1,024 | 1.14× | 1.15× |
| 64 KiB | 64 | 1.01× | 1.01× |

In the [earlier run](../results/strings-storage-local.json), the two 1 KiB cases used 4.55× and 4.57× respectively. The other four sizes were unchanged. Shuffled GET averaged 1.02 KV probes with packing. See the [routing and upgrade notes](../../TECHNICAL.md#write-acknowledgement). Existing individual keys stay individual. A packed value that grows beyond 1,088 bytes can require two data mutations to move it out of its group.

The default path submitted one KV key write per plain insert or changed overwrite. Rewriting an identical value with the same deadline can skip that write. An expiring insert also writes a marker. A refresh that changes the cleanup second can touch three KV keys including deletion of the previous marker. INCR preserves the deadline. The [local probe](../native.ts) counts KV and SQL operations separately. KV key counts cannot establish billed row counts.

## Reproduce

Run `bun bench/limiter/summary.ts --strings` to validate the saved deployed run, `bun bench/native.ts` for local command counts and `bun bench/storage.ts` for the local storage comparison. The integer-layout output in `.bench/storage-integer.json` contains the SQL measurements under `storage` and KV measurements under `fast`.

Run `bun bench/limiter/summary.ts --packing` to check the saved storage data. For a live storage run follow the [temporary Worker setup and cleanup](README.md#reproduce) and add `--var DOREDIS_METRICS:1` to the deploy command. The storage driver creates three fresh objects per invocation and uses 9,216 SDK commands plus verification and setup. Slot 0 is a placeholder for this action. The script records each object's actual placement and requires an IAD Worker.

```sh
bun bench/limiter/run.ts packing 0 --bounded
bun bench/limiter/summary.ts --packing .bench/limiter/packing.json
```

For an independent check, set `DOREDIS_NAMESPACE_ID` and use [the analytics helper](../README.md#analytics-and-cleanup) with `--rows` over the UTC minute of the run. Record the namespace before deleting the temporary Worker. We queried 15:30–15:31 UTC on 20 December and matched the Atlanta row by time and location.

For the previous engine, use the same benchmark files with `src/` and `sdk/` from 8c3dc98 in a disposable copy. Save each run's output separately. Never test a downgrade on a populated database.

For a live run use the [temporary Worker setup and cleanup](README.md#reproduce). Select the first matching IAD slot before collecting timings. Our Worker reported IAD and objects 0–3 reported EWR, EWR, EWR and IAD. Substitute the matching slot for your deployment.

```sh
bun bench/limiter/run.ts strings 3 --bounded
bun bench/limiter/summary.ts --strings .bench/limiter/strings.json
```

The run uses 65 rounds of six SDK calls, eight bursts of 32 increments, verification RPCs and placement checks. Remove the temporary Worker, namespace and local credentials after testing.
