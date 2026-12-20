# Fast and strict getOrSet

On 20 December 2026 both the calling Worker and the SQLite-backed Durable Object reported **Ashburn, Virginia (IAD)**. With [packed 1 KiB strings](strings.md#deployed-1-kib-storage), the default mode saved 13 ms at the median for a ready value and 14 ms for a loader. Cache hits took 8 ms median in either mode.

[Worker](app.ts) · [Driver](run.ts) · [Raw samples](../results/cache-packed.json) · [Implementation](../../src/fast-strings.ts)

## Results

The table shows **p50 / p95 milliseconds**, nearest rank over 64 measured rounds per path following one warmup. Each SDK client used `Redis.fromBinding()` with a fresh stub. The Worker ran the six trials sequentially in rotating order.

| SDK operation | Mode | Latency (ms) | Follow-up sync (ms) |
| --- | --- | ---: | ---: |
| Ready value miss | Default | 9 / 15 | 11 / 13 |
| Ready value miss | Strict | 22 / 25 | 0 / 0 |
| Loader miss | Default | 12 / 18 | 12 / 13 |
| Loader miss | Strict | 26 / 40 | 0 / 0 |
| Cache hit | Default | 8 / 13 | 0 / 0 |
| Cache hit | Strict | 8 / 16 | 0 / 0 |

The [earlier deployment](../results/cache-default.json) recorded 6 ms for a fast ready value and 13 ms for strict. The deployments also differed in storage confirmation time and cache-hit latency. Comparing them cannot isolate the latency cost of packing.

**Latency** covers the awaited SDK call inside the deployed Worker. Each miss used a fresh key and a 15-minute TTL. The loader immediately returned the payload, so the measured miss includes both claim and commit but excludes any external origin. The hit cases reused keys filled during warmup and passed a loader that must never run. No measured call needed to move the existing alarm earlier.

**Follow-up sync** measures the wait for `storage.sync()` inside a separate verification RPC after the client got the result. It excludes the intervening network trip. The Worker checked the returned and persisted bytes, storage path, deadline and loader count. The driver also checked that cache hits preserved their warmup deadlines. The verification call is specific to the benchmark.

The default mode allows Cloudflare to return a value before [storage confirmation](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#asynchronous-kv-api). If a pending write fails, the next caller may have to reload. Use `strict: true` to wait for confirmation. A fast fill still incurs storage charges. These measurements cover a single warm placement. They do not measure cold starts, sustained throughput or failure frequency.

## Reproduce

Run `bun bench/limiter/summary.ts --cache` to validate the saved data offline. To repeat the deployed run, follow the [temporary Worker setup and cleanup](README.md#reproduce). Select the first slot where both placement probes agree on IAD. For this run the Worker reported IAD and the first two objects reported EWR and IAD, so we used slot 1. Substitute the matching slot for your deployment.

```sh
bun bench/limiter/run.ts cache 1 --bounded
bun bench/limiter/summary.ts --cache .bench/limiter/cache.json
```

One deployed run uses 65 rounds of six SDK calls, plus verification RPCs and location checks. Delete the temporary Worker and its namespace when done.
