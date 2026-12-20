# Can cf-doredis beat Upstash on the first GET?

**When the key was ready immediately, Upstash was faster.** When we simulated a 5 ms wait to learn the key, opening the cf-doredis session during that wait reduced total median time from 11 ms to 7 ms. Upstash took 10 ms including the same wait. Use [`preconnect: true`](../../sdk/README.md#opening-a-session-early) only if the handler already has independent work to do.

On 20 December 2026 both the calling Worker and the Durable Object reported Ashburn (IAD). Upstash reported Northern Virginia (`us-east-1`) for every member. Each row covers 128 paired timings of a 256 B response. The tables give **p50 / p95 / p99 in milliseconds**, nearest rank. Wins, ties and losses are from the cf-doredis side of each pair. The p99 here is the second-slowest sample.

## When the key comes from another operation

The [overlap experiment](../results/duel-overlap.json) measured **client construction through validated reply**. We used `scheduler.wait` to simulate an asynchronous prerequisite of 5 or 10 ms for each provider. At 0 ms we skipped the wait entirely. Both SDKs sent the GET only after the prerequisite finished. The default cf-doredis client opened its session on the first command. The preconnected client started opening at construction. Upstash used its standard REST client without a warmup command inside the timed interval.

| Simulated wait · mode | cf-doredis | Upstash | Wins | Ties | Losses |
| --- | ---: | ---: | ---: | ---: | ---: |
| 0 ms · default | 6 / 9 / 13 | 5 / 9 / 33 | 20 | 28 | 80 |
| 0 ms · preconnect | 6 / 10 / 14 | 5 / 9 / 44 | 24 | 27 | 77 |
| 5 ms · default | 11 / 15 / 17 | 10 / 15 / 19 | 20 | 26 | 82 |
| 5 ms · preconnect | 7 / 9 / 17 | 10 / 17 / 31 | 127 | 1 | 0 |
| 10 ms · default | 16 / 21 / 23 | 15 / 19 / 34 | 14 | 29 | 85 |
| 10 ms · preconnect | 12 / 17 / 30 | 15 / 19 / 57 | 122 | 2 | 4 |

With 5 ms of other work, the median time **after the key became available** was 2 ms with preconnection and 5 ms with Upstash. The totals above include the wait. The database calls were real, while the prerequisite was simulated. Adding a delay to an immediate lookup would make the application slower.

## What costs time on an immediate read?

The [transport experiment](../results/duel-first.json) timed only the call through validation, with clients constructed beforehand. Each Worker invocation made one call per provider. The SDK sent the GET over the pending RPC session. We also tried combining the GET and the returned session in one method, calling the dispatcher directly without a session, and passing the key to `stub.fetch`. The echo control returned the supplied 256 B string over RPC without touching storage. Its Upstash counterpart was still a GET.

| Path | cf-doredis | Upstash | Wins | Ties | Losses |
| --- | ---: | ---: | ---: | ---: | ---: |
| SDK | 7 / 13 / 25 | 5 / 11 / 95 | 15 | 27 | 86 |
| GET and return session | 7 / 12 / 17 | 6 / 14 / 65 | 26 | 31 | 71 |
| Direct RPC | 7 / 13 / 14 | 5 / 16 / 69 | 22 | 16 | 90 |
| Stub fetch | 7 / 11 / 26 | 5 / 12 / 49 | 16 | 17 | 95 |
| Echo only | 6 / 14 / 16 | 5 / 9 / 59 | 26 | 20 | 82 |

Bypassing the SDK or removing the session didn't improve median latency on this deployment. The echo suggests most of the time was spent reaching the object and getting a reply. It doesn't isolate a particular Cloudflare routing step. These tests cover a small warm dataset and one deployment, so they don't predict other regions or cold starts.

## Reproduce

[Worker](app.ts) · [Runner](run.ts) · [Validator](first.ts)

The two runs used the same seeded object (`shared-0`, first location match, no hint) and a disposable Upstash database. We updated the Worker between runs to add the preconnection option. Four callers rotated through variants, alternating which provider ran first within each variant. Both tests checked placement before and after timing and validated each response. The overlap test also checked one session opening, one batch and one command per cf-doredis client. The driver's network trip to the Worker is excluded.

Run `bun bench/duel/first.ts` to regenerate the tables offline or `bun test test/duel.test.ts` to verify them. For a live run follow the [deployment and Ashburn slot instructions](README.md#reproduce) through slot selection. Set `SHARED_SLOT` to the first match. These commands use 640 and 768 timed Worker requests plus one warmup per variant, setup, placement checks and cleanup. Stop on failure and follow [teardown](README.md#teardown) even if interrupted.

```sh
bun bench/duel/run.ts seed us-east-1 --bounded --shared="${SHARED_SLOT:?}"
bun bench/duel/run.ts first us-east-1 --bounded --shared="$SHARED_SLOT"
bun bench/duel/run.ts overlap us-east-1 --bounded --shared="$SHARED_SLOT"
bun bench/duel/run.ts clean us-east-1 --bounded --shared="$SHARED_SLOT"
bun bench/duel/first.ts
```

[Delete the temporary Worker and local secrets](README.md#teardown).
