# Rate limiting with unconfirmed Durable Object KV writes

**Use this technique for a soft throttle only.** An admitted request took 5 ms median with `allowUnconfirmed` and 14 ms with either confirmed KV or cf-doredis SQL. The counter updates immediately on the live object. If a pending write fails, a replacement object can issue the same allowance again. The published `rateLimit()` API keeps its confirmed SQL behavior.

[KV prototype](kv.ts) · [Worker](app.ts) · [Driver](run.ts) · [Raw samples](../results/limiter.json)

## Results

On 20 December 2026 the calling Worker and the same SQLite-backed Durable Object both reported **Ashburn, Virginia (IAD)**. Both clients used a binding. The table shows **p50 / p95 milliseconds**, nearest rank over 64 measured rounds per path following one warmup. Each operation used its own key and an existing 15-minute window. All trials except the last two admitted one request.

| Operation | Decision (ms) | Follow-up sync (ms) |
| --- | ---: | ---: |
| cf-doredis SQL via SDK | 14 / 16 | 0 / 0 |
| cf-doredis SQL via direct RPC | 14 / 16 | 0 / 0 |
| DO KV, confirmed | 14 / 16 | 0 / 0 |
| DO KV, allowUnconfirmed | 5 / 7 | 7 / 8 |
| DO KV, allowUnconfirmed with sync before reply | 14 / 16 | 0 / 0 |
| DO KV, allowUnconfirmed plus a confirmed SQL write | 14 / 17 | 0 / 0 |
| SQL, denied | 5 / 8 | 0 / 0 |
| DO KV, denied | 5 / 7 | 0 / 0 |

Unconfirmed KV returned sooner than confirmed KV in 64 of 64 rounds. The follow-up sync took measurable time in 64 of those 64 unconfirmed trials.

**Decision** is the interval in the deployed Worker around the rate-limit RPC. The SDK case used `Redis.fromBinding()`. The others used direct methods on the same object. **Follow-up sync** is the time spent awaiting `storage.sync()` inside a separate verification RPC after the Worker received the decision. It excludes the intervening network trip. The two columns have different timing boundaries. The verification call checked usage and the reset time before the next trial. Do not add that call to a latency-sensitive application.

The driver rotated the trial order and checked the Worker execution header on every response. [Location probes](../duel/location.ts) from both sides matched before and after the run. The two controls that waited for confirmation, either explicitly or by adding a normal SQL mutation in the same RPC, lost the latency advantage. Denials needed no write. These measurements cover a warm object in one location. They do not measure throughput under load or the probability of losing a write.

## Concurrency and failure

In eight separate bursts, the Worker issued 32 concurrent unconfirmed KV calls on a fresh key with an allowance of eight. Each burst admitted exactly eight and denied 24. Successful calls reported each remaining balance from zero through seven once. All replies in each burst shared one deadline and the final synced count was eight.

The [prototype](kv.ts) reads `ctx.storage.kv.get()` synchronously, checks the cost and submits `ctx.storage.put(key, state, { allowUnconfirmed: true })` before yielding. This prevents another request from interleaving between the read and submission. It awaits the put promise for backpressure. Cloudflare's [asynchronous KV API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#asynchronous-kv-api) allows the response to leave before storage confirms persistence. The synchronous `ctx.storage.kv.put()` method does not take this flag.

The Worker still waits for the allow or deny decision. Returning first and scheduling the decision with `waitUntil()` would defeat enforcement. If the live object loses the last increment before confirmation, the next caller could receive the same last slot again. The [local test](../../test/limiter-kv.test.ts) simulates this by restoring the last confirmed state. No failures were injected on Cloudflare. Keep confirmed writes for hard caps and paid quotas.

## Integration limits

- The SQLite-backed object already supports KV. Its [hidden table](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) is separate from the Redis keyspace. GET, PTTL, DEL, FLUSHDB, WATCH and Redis transactions do not manage these counters.
- Entries carry a reset time and restart on next access. The disposable experiment uses a bounded key set. A public API would need bounded cleanup for abandoned keys because DO KV has no automatic per-key expiry.
- The [same row billing](https://developers.cloudflare.com/durable-objects/platform/pricing/#sqlite-storage-backend) applies to DO KV. The prototype calls put once per admission and never on denial. The hidden table has no SQL cursor for direct row metering. No savings in storage charges are assumed.

## Reproduce

From a full checkout, run `bun install --frozen-lockfile`, then `bun bench/limiter/summary.ts` or `bun test test/limiter-kv.test.ts` offline.

Live runs consume Cloudflare resources. Use Wrangler with `CLOUDFLARE_ACCOUNT_ID` and your own `WORKERS_SUBDOMAIN` label. Choose a fresh unused name and an empty ignored directory. One run includes 65 rounds of eight decisions including warmup, 256 decisions in bursts and separate verification calls.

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
