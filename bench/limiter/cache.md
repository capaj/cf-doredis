# Fast and strict getOrSet

On 20 December 2026 both the calling Worker and the SQLite-backed Durable Object reported **Ashburn, Virginia (IAD)**. For a 1 KiB value, the default mode saved 7 ms at the median on both kinds of cache miss. Cache hits took 5 ms median in either mode.

[Worker](app.ts) · [Driver](run.ts) · [Raw samples](../results/cache-default.json) · [Implementation](../../src/fast-strings.ts)

## Results

The table shows **p50 / p95 milliseconds**, nearest rank over 64 measured rounds per path following one warmup. Each SDK client used `Redis.fromBinding()` with a fresh stub. The Worker ran the six trials sequentially in rotating order.

| SDK operation | Mode | Latency (ms) | Follow-up sync (ms) |
| --- | --- | ---: | ---: |
| Ready value miss | Default | 6 / 8 | 6 / 7 |
| Ready value miss | Strict | 13 / 16 | 0 / 0 |
| Loader miss | Default | 8 / 14 | 6 / 7 |
| Loader miss | Strict | 15 / 19 | 0 / 0 |
| Cache hit | Default | 5 / 7 | 0 / 0 |
| Cache hit | Strict | 5 / 7 | 0 / 0 |

**Latency** covers the awaited SDK call inside the deployed Worker. Each miss used a fresh key and a 15-minute TTL. The loader immediately returned the payload, so the measured miss includes both claim and commit but excludes any external origin. The hit cases reused keys filled during warmup and passed a loader that must never run. No measured call needed to move the existing alarm earlier.

**Follow-up sync** measures the wait for `storage.sync()` inside a separate verification RPC after the client got the result. It excludes the intervening network trip. The Worker checked the returned and persisted bytes, storage path, deadline and loader count. The driver also checked that cache hits preserved their warmup deadlines. The verification call is specific to the benchmark.

The default mode allows Cloudflare to return a value before [storage confirmation](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#asynchronous-kv-api). If a pending write fails, the next caller may have to reload. Use `strict: true` to wait for confirmation. A fast fill still incurs storage charges. These measurements cover a single warm placement. They do not measure cold starts, sustained throughput or failure frequency.

## Reproduce

Run `bun bench/limiter/summary.ts --cache` to validate the saved data offline. To repeat the deployed run, follow the [temporary Worker setup and cleanup](README.md#reproduce). Select the first slot where both placement probes agree on IAD. For this run the Worker reported IAD and the first three objects reported EWR, ORD and IAD, so we used slot 2. Substitute the matching slot for your deployment.

```sh
bun bench/limiter/run.ts cache 2 --bounded
bun bench/limiter/summary.ts --cache .bench/limiter/cache.json
```

One deployed run uses 65 rounds of six SDK calls, plus verification RPCs and location checks. Delete the temporary Worker and its namespace when done.
