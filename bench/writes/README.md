# What makes writes slow?

This experiment measures confirmed SQL writes. The driver now requests `strict: true` to preserve those semantics. See [fast versus strict SET and INCR](../limiter/strings.md) for the new defaults.

We measured one deployed Worker and one SQLite Durable Object in **Ashburn, Virginia (IAD)** on 19 December 2026. A single raw SQLite UPDATE and the complete cf-doredis SET EX path finished within 1 ms of each other at the median in both runs. The largest measured delay was the wait for Cloudflare storage confirmation.

Cloudflare's [output gate](https://blog.cloudflare.com/sqlite-in-durable-objects/#fast-writes-with-output-gates) holds responses until writes are confirmed. Cloudflare describes sending changes to five followers and waiting for three acknowledgements. The [SQLite API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) exposes `allowUnconfirmed` on asynchronous key-value writes and alarms. Neither `sql.exec()` nor `transactionSync()` takes that option. The SQL writes measured below already relied on the output gate.

The [separate comparison with Upstash](../duel/README.md) measured 5–6 ms median SET EX from Ashburn to Upstash in Northern Virginia. Upstash documents [persistent storage](https://upstash.com/docs/redis/features/durability) and [asynchronous propagation to backups](https://upstash.com/docs/redis/features/consistency). We did not instrument Upstash's internal acknowledgements. The following tests isolate the Cloudflare side.

## Results

Times are **p50 / p95 in milliseconds**, nearest rank. Before and after refer to the unchanged-deadline optimization in [Store.putString](../../src/store.ts). Both runs used the same named object. The raw SQL control also became faster in the second run. We can attribute the lower row counts to the change, but cannot attribute the timing difference to it.

| Operation | Before (ms) | After (ms) | SQL rows written, before → after |
| --- | ---: | ---: | ---: |
| GET | 6 / 9 | 6 / 10 | 0 → 0 |
| Raw SQL UPDATE | 30 / 34 | 26 / 29 | 1 → 1 |
| Raw SQL UPDATE with explicit sync | 30 / 34 | 27 / 31 | 1 → 1 |
| Time inside sync alone | 25 / 25 | 21 / 22 | — |
| SET EX via a direct test RPC | 30 / 34 | 27 / 32 | 2 → 2 |
| SET | 30 / 33 | 27 / 31 | 1 → 1 |
| SET EX | 30 / 34 | 27 / 30 | 2 → 2 |
| SET EX, same bytes and new deadline | 30 / 34 | 27 / 31 | 2 → 2 |
| SET KEEPTTL, new bytes | 30 / 33 | 27 / 30 | 2 → 1 |
| SET, identical bytes and no TTL | 6 / 11 | 6 / 10 | 1 → 0 |
| SET NX, condition failed | 6 / 12 | 6 / 10 | 0 → 0 |
| rateLimit, admitted in an open window | 31 / 36 | 27 / 31 | 1 → 1 |
| 8 sequential SET EX | 218 / 230 | 186 / 200 | 16 → 16 |
| 8 auto-batched SET EX | 31 / 35 | 28 / 32 | 16 → 16 |
| 8 SET EX in one MULTI | 31 / 36 | 28 / 34 | 16 → 16 |

End-to-end HTTP latency from the Bun client through Vienna (VIE) was **159 / 187 ms** when the handler awaited the fill and **130 / 154 ms** with `ctx.waitUntil()`. The background response arrived sooner in 60 of 64 pairs. Both values were readable at every follow-up check.

The HTTP measurement includes the client connection, routing and response body. The table above measures only the Worker-to-database operation. The two measurements use different clocks and answer different questions.

## What to use

- **Rate limits and authoritative writes.** This benchmark uses confirmed SQL limits, now selected with `strict: true`. Always await the decision. [Default throttles](../limiter/README.md) can return before confirmation. Submit independent operations together with `Promise.all` on one client. Use `multi().exec()` if they must execute atomically. Batching saves round trips while preserving the number of row mutations.
- **Replaceable cache data.** The [Worker example](../../sdk/README.md#background-cache-fills) returns the origin response and registers the cache write with `ctx.waitUntil()`. This can hide write latency from the caller. It gives no guarantee that the value will be available on the next request.
- **Overwrites.** SET KEEPTTL preserves the original deadline. Use it only when that deadline is correct. Changing a deadline with SET EX still updates the expiration index, even when the value stays the same.

## Method

- [Worker](app.ts) · [driver](run.ts) · [baseline samples](../results/writes-v0.3.0.json) · [updated samples](../results/writes.json) · [HTTP pairs](../results/writes-cache.json)
- The first candidate object reported Newark. The second reported Ashburn. We selected it before timing. Every timed response carried an IAD execution header. Both Worker and object checked their locations using [two probes](../duel/location.ts) before and after each run.
- Each run had one untimed warmup and 70 measured rounds. A single caller ran the 14 trials sequentially in a rotating order. Each trial started with a fresh stub and client. The eight sequential writes reused one RPC session. The automatic and MULTI cases each sent one batch. Values were 256 B, with distinct bytes on every overwrite except the two explicitly repeated-value cases. The counter used an existing rate-limit window.
- We read the object's metering counters around each trial, outside the timer. A seeded key already had the earliest expiry. No timed trial scheduled an alarm. The raw control updated one row by primary key in a separate table in the same object. Only the diagnostic sync trial awaited [storage.sync()](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#sync) after the UPDATE and measured the wait inside the object. That time is included in the caller's total. It includes persistence and scheduling, with no separate timing for individual replicas.
- A separate run alternated which HTTP variant went first over 64 pairs after one warmup pair. The Worker returned a prepared 256 B response and wrote a fresh versioned key with SET NX EX. The driver timed the full response, then verified both values with a separate MGET after each pair. A successful sample does not guarantee delivery after errors, cancellation or timeouts. Neither test measured cold starts or saturation.

## Reproduce

Run `bun install --frozen-lockfile`, then `bun bench/writes/summary.ts` to print the committed results. `bun test test/write-bench.test.ts` checks the report and counters offline.

Live tests consume resources. Use an authenticated Wrangler session with `CLOUDFLARE_ACCOUNT_ID` and your own `WORKERS_SUBDOMAIN` label. Use a fresh deployment name, confirm it is unused and keep the ignored working directory private. Each `run` makes 71 rounds including warmup, with 35 operations per round plus counter reads and setup. Each `cache` makes 65 pairs of cache fills plus verification.

```sh
umask 077
mkdir -p .bench/writes
export DB="cf-doredis-write-$(bun -e 'console.log(crypto.randomUUID().slice(0,8))')"
printf 'https://%s.%s.workers.dev' "$DB" "${WORKERS_SUBDOMAIN:?}" > .bench/writes/origin
bun -e 'console.log(JSON.stringify({BENCH_TOKEN:crypto.randomUUID()+crypto.randomUUID()}))' > .bench/writes/secrets.json
bun run wrangler deploy -c bench/writes/wrangler.jsonc --name "$DB" --secrets-file .bench/writes/secrets.json
bun bench/writes/run.ts locate 0 --bounded
```

Wait for propagation. Try slots 0 through 9 until both probes on the Worker and object agree on IAD. Odd slots supply an eastern North America hint. Use the first match for both commands, or stop if none match.

```sh
export SLOT=1
bun bench/writes/run.ts run "$SLOT" --bounded
bun bench/writes/run.ts cache "$SLOT" --bounded
```

The driver saves `results.json` and `cache.json` under `.bench/writes`. To repeat the before-and-after experiment, first run the same harness with the `src` and `sdk` directories from v0.3.0 in a disposable copy. Save the first results separately, then redeploy the current code to the same test Worker and use the same slot. Run each trial set without other traffic.

When finished or interrupted, remove only the temporary deployment you created. Verify the Worker and its namespace are gone.

```sh
bun run wrangler delete "${DB:?}"
rm .bench/writes/origin .bench/writes/secrets.json
```
