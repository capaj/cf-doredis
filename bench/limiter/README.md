# Fast and strict rate limiting

The default `rateLimit()` returned an admission in **6 ms median**. With `strict: true`, the median was **22 ms**. Both modes coordinate a fixed window on one Durable Object. Fast mode permits an early response, so a failed pending write can let extra requests through. Choose strict mode for every call against a hard quota.

[Implementation](../../src/fast-strings.ts) · [Worker](app.ts) · [Driver](run.ts) · [Raw samples](../results/limiter-default.json) · [Earlier prototype data](../results/limiter.json)

## Results

On 20 December 2026 both the calling Worker and the SQLite-backed Durable Object reported **Ashburn, Virginia (IAD)**. The Worker used a binding. The table shows **p50 / p95 milliseconds**, nearest rank over 64 measured rounds per path following one warmup. The SDK cases used `Redis.fromBinding()`. The controls used direct RPC on the same object. Each case had a dedicated key with a 15-minute window. The new-window case used a fresh key on each round. The switch case warmed up in fast mode and then requested confirmation on every measured call.

| Operation | Decision (ms) | Follow-up sync (ms) |
| --- | ---: | ---: |
| SDK default, open window | 6 / 9 | 14 / 15 |
| SDK default, new window | 6 / 9 | 14 / 15 |
| SDK strict, open window | 22 / 25 | 0 / 0 |
| SDK strict on a window started in fast mode | 22 / 25 | 0 / 0 |
| cf-doredis SQL via direct RPC | 22 / 26 | 0 / 0 |
| DO KV, confirmed | 22 / 25 | 0 / 0 |
| DO KV, allowUnconfirmed | 5 / 8 | 14 / 15 |
| DO KV, allowUnconfirmed inside transactionSync | 22 / 25 | 0 / 0 |
| DO KV, allowUnconfirmed with sync before reply | 22 / 24 | 0 / 0 |
| DO KV, allowUnconfirmed plus a confirmed SQL write | 22 / 25 | 0 / 0 |
| SDK default, denied | 6 / 8 | 0 / 0 |
| SQL, denied | 5 / 8 | 0 / 0 |
| DO KV, denied | 5 / 8 | 0 / 0 |

The SDK default returned sooner than strict mode in 64 of 64 rounds. The follow-up sync took measurable time in 64 of those 64 default trials.

**Decision** covers the SDK or direct method call as timed in the deployed Worker. **Follow-up sync** measures time awaiting `storage.sync()` inside a separate verification RPC after the Worker received the decision. It excludes the intervening network trip. The verification call checked the stored count and deadline before each next trial. Do not add this verification call to a latency-sensitive application.

The driver rotated the trial order and checked the Worker execution header on every response. [Location probes](../duel/location.ts) from both sides matched before and after the run. These are warm, single-caller timings for one placement. Starting a new window here did not require moving the already scheduled alarm. Neither cold starts nor sustained throughput are measured. Confirmation latency varied between deployments. The [earlier experiment](../results/limiter.json) measured 14 ms median with confirmed writes.

## Why the fast path works

The [production limiter](../../src/fast-strings.ts) reads the object's KV storage synchronously and submits a single atomic `storage.put(entries, {allowUnconfirmed: true})` before another request can interleave. It waits for the put promise to handle backpressure. Cloudflare's [asynchronous KV API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#asynchronous-kv-api) allows the decision to leave before storage confirms persistence. The Worker still awaits the decision before admitting the caller.

The [direct KV control](kv.ts) isolates that option. Wrapping the unconfirmed write in `transactionSync()`, calling `sync()` before replying or adding a confirmed SQL mutation to the same RPC each removed the latency advantage. The production implementation keeps confirmed transactions for MULTI, WATCH bookkeeping, cache leases on the same key and existing SQL keys. A confirmed write in a shared batch can delay the whole response.

## Concurrency, expiry and failure

In eight separate bursts, the Worker issued 32 concurrent calls to the default `RedisDO.rateLimit()` on a fresh key with an allowance of eight. Each burst admitted exactly eight and denied 24. Successful calls reported each remaining balance from zero through seven once. All replies in each burst shared one deadline and the final synced count was eight.

The production limiter shares the Redis keyspace. GET, PTTL and DEL see the same key in either mode. A new fast window stores a counter and a deadline marker together. Later admissions update the counter alone. Denials perform no writes. The existing alarm reclaims stale records in bounded batches. See [storage details and cost caveats](../../TECHNICAL.md#native-rate-limits-and-cache-fills) and the [local tests](../../test/fast-strings.test.ts).

The [failure simulation](../../test/limiter-kv.test.ts) restores an earlier confirmed state to show how a lost pending grant can be issued twice. We injected no failures on Cloudflare. The benchmark cannot estimate how often a write might be lost.

## Reproduce

From a full checkout, run `bun install --frozen-lockfile`, then `bun bench/limiter/summary.ts` or `bun test test/limiter-kv.test.ts` offline.

Live runs consume Cloudflare resources. Use Wrangler with `CLOUDFLARE_ACCOUNT_ID` and your own `WORKERS_SUBDOMAIN` label. Choose a fresh unused name and an empty ignored directory. One run includes 65 rounds of 13 decisions including warmup, 256 decisions in bursts and separate verification calls.

```sh
umask 077
mkdir -p .bench/limiter
export DB="cf-doredis-limiter-$(bun -e 'console.log(crypto.randomUUID().slice(0,8))')"
printf 'https://%s.%s.workers.dev' "$DB" "${WORKERS_SUBDOMAIN:?}" > .bench/limiter/origin
bun -e 'console.log(JSON.stringify({BENCH_TOKEN:crypto.randomUUID()+crypto.randomUUID()}))' > .bench/limiter/secrets.json
bun run wrangler deploy -c bench/limiter/wrangler.jsonc --name "$DB" --secrets-file .bench/limiter/secrets.json
bun bench/limiter/run.ts locate 0 --bounded
```

Wait for propagation. Select the first slot from 0 to 9 that reports IAD on both probes for both the Worker and the object. Odd slots supply an eastern North America hint. Stop if none match. Our first slot matched.

```sh
bun bench/limiter/run.ts run 0 --bounded
bun bench/limiter/summary.ts .bench/limiter/results.json
```

After testing or interruption, delete only the temporary deployment you created. Verify the Worker and its namespace are gone.

```sh
bun run wrangler delete "${DB:?}"
rm .bench/limiter/origin .bench/limiter/secrets.json
```
