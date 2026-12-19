# cf-doredis versus Upstash from Cloudflare Workers

**A Worker close to its database can be fast. A Worker somewhere on Cloudflare has no general advantage.** This is a deployed, same-client comparison of the optimized cf-doredis engine and Upstash Redis on 2026-12-17. All timings below are measured milliseconds.

## Public REST API test

Each Worker made one authenticated public REST request to each provider per invocation. Both used `@upstash/redis/cloudflare` 1.41.1, the same payload and the same code. The comparison uses one database per provider across all callers. The single cf-doredis object was created from Ashburn and landed in Newark. The temporary Upstash endpoint resolved to AWS us-east-1 addresses. [Full percentiles and paired counts](results.md) and [raw pairs](../results/worker-pairs.json) are checked in.

| Worker execution | cf-doredis GET p50 / p95 | Upstash GET p50 / p95 | cf-doredis wins / 100 | cf-doredis pipeline p50 | Upstash pipeline p50 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Ashburn (IAD) | 32 / 61 | 7 / 40 | 1 | 35 | 7 |
| Seattle (SEA) | 75 / 89 | 83 / 100 | 61 | 84 | 83 |
| Frankfurt (FRA) | 115 / 143 | 98 / 123 | 7 | 129 | 98 |
| Singapore (SIN) | 260 / 336 | 254 / 288 | 22 | 302 | 255 |
| São Paulo (GRU) | 140 / 165 | 130 / 142 | 8 | 160 | 130 |
| Vienna (VIE, default) | 134 / 150 | 104 / 109 | 1 | 147 | 104 |

The GET was a 256 B hit. Each pipeline returned eight distinct 4 KiB values. Each row represents 100 paired invocations per operation. cf-doredis won 100 of the 600 individual GET pairs, tied 14 and lost 486. For the pipeline it won 63, tied 3 and lost 534. Seattle was the only median GET win. All six median pipeline times favored Upstash. We weighted these six locations equally for this experiment. Worldwide traffic would have a different distribution.

## How much does placement matter?

We repeated the public pairs with **six independent cf-doredis databases** against the same single Upstash endpoint. A caller in each location initialized its own copy of the test data. These are separate databases with no data synchronization, shared writes or failover. Each row is a new paired measurement. See the [placement data](../results/worker-regional.json).

| Worker | cf-doredis GET p50 / p95 | Upstash GET p50 / p95 | cf-doredis wins / 100 |
| --- | ---: | ---: | ---: |
| Ashburn | 17 / 33 | 7 / 31 | 8 |
| Seattle | 47 / 77 | 82 / 100 | 97 |
| Frankfurt | 22 / 33 | 98 / 104 | 100 |
| Singapore | 22 / 45 | 250 / 267 | 97 |
| São Paulo | 139 / 153 | 130 / 142 | 12 |
| Vienna | 16 / 24 | 105 / 108 | 100 |

The 16 vs 105 ms Vienna result demonstrates the effect of avoiding an intercontinental trip. [Upstash read regions](https://upstash.com/docs/redis/features/globaldatabase) could do the same, with different charges and consistency. We had one US endpoint. We did not test a European or globally replicated Upstash deployment. Cloudflare says [initial placement is best effort](https://developers.cloudflare.com/durable-objects/reference/data-location/) and objects generally stay in one location. It also documents that South American placement currently falls back to another region.

[Namespace analytics for the first window](../results/analytics-worker.json) show EWR only. [The later window](../results/analytics-worker-regional.json) includes IAD, VIE, AMS, SIN, SJC and EWR. This is aggregate corroboration of geography. The later data includes cleanup and setup activity and does not identify which database generated each event. Only IAD and VIE ran the regional WebSocket trial. Check the hibernation event locations for those two. The adaptive datasets can lag, sample and disagree with client counts. We use them only for location checks.

## Does a WebSocket help?

In the [regional transport check](../results/worker-local-transports.json), each invocation made six calls on each of four paths. Results vary with load and location. The public pairs above remain the primary comparison for ordinary Workers.

| Ashburn, each cell p50 / p95 | cf-doredis REST | cf-doredis WebSocket | Direct DO binding | Upstash REST |
| --- | ---: | ---: | ---: | ---: |
| First 256 B GET including socket setup | 14 / 58 | 32 / 81 | 9 / 23 | 6 / 51 |
| Repeat 256 B GET | 12 / 24 | 3 / 15 | 4 / 18 | 6 / 12 |
| Repeat 4 KiB GET | 12 / 26 | 4 / 17 | 4 / 17 | 6 / 9 |
| Eight 4 KiB GETs | 13 / 24 | 6 / 19 | 5 / 18 | 6 / 11 |
| SET EX, 256 B | 26 / 37 | 18 / 22 | 19 / 25 | 6 / 10 |

A defensible narrow result is **3 ms median for a repeat 256 B GET on an open cf-doredis socket versus 6 ms for Upstash REST from an Ashburn Worker**. Include the 15 vs 12 ms p95 and 32 vs 6 ms first call. A 3 ms repeat read does not predict the duration of a complete application request. In Vienna a repeat GET on a socket took 4 ms median, while the first took 34 ms. With the shared Newark object the Ashburn repeat socket median rose to 25 ms. The two transport tests had different numbers of concurrent regions.

A conventional Worker cannot keep one open WebSocket across unrelated invocations because of [I/O isolation](https://developers.cloudflare.com/workers/observability/errors/#cannot-perform-io-on-behalf-of-a-different-request). Use REST pipelines for independent reads in one handler. Test a socket only if the handler actually stays open for repeated exchanges. The direct binding calls the same object with JSON over `stub.fetch`, bypassing public authentication and routing. It is an option for a trusted self-hosted application. Exposing a namespace binding to an untrusted tenant would bypass isolation.

## Experimental controls and limits

- The server source matches Git revision `3367514`. SQLite, one RedisDO per DB, no R2, Lua or debug metrics. A temporary Worker and six separate calling Workers ran in one account on `workers.dev`. Public fetch used [`global_fetch_strictly_public`](https://developers.cloudflare.com/workers/runtime-apis/fetch/) and the real token router. We did not simulate cross-account routing, custom domains or a production application.
- The [caller](client.ts) uses [explicit placement](https://developers.cloudflare.com/workers/configuration/placement/) with five AWS region hints and one ordinary unplaced Worker. `cf-placement` verified the execution locations. `request.cf.colo` reported Vienna ingress. The default Worker ran there. The Bun orchestrator, user-to-edge time and placement forwarding are outside the measured interval. There was no Miniflare in the timing path.
- The Upstash database came from the [temporary free service](https://upstash.com/pricing/redis). Both observed endpoint IPv4 addresses matched AWS EC2 us-east-1 in the [AWS IP ranges](https://docs.aws.amazon.com/vpc/latest/userguide/aws-ip-ranges.html). The physical server location remains unverified. No provisioned enterprise plan or paid replicas were tested.
- [Fixtures](cases.ts) are deterministic printable data in eight 256 B and eight 4 KiB keys. Both endpoints use the same UUID prefix, a 1,800-second fallback TTL and identical values. SET EX overwrites a separate key. Reads check exact content and pipeline order. SET checks OK. No HTTP cache, synthetic in-memory response, retries or auto-pipelining. The [timer](https://developers.cloudflare.com/workers/runtime-apis/performance/) covers command issue through decoded results from inside the Worker. It advances across I/O and cannot isolate CPU time. First call means first call for that client in a handler. The connection pool, isolate and object may already be warm.
- Each of two waves has up to four concurrent invocations per target. Each invocation runs commands sequentially. Public-only trials alternate which provider goes first evenly. Multi-call trials rotate the four paths and reverse direction every four indices. The latter include three paths sharing a cf-doredis database and session writes, so they are not an equal-load capacity test. `first` and `get` are successive 256 B GETs. `get4k` reads 4 KiB. `pipeline` and `pipeline4k` use eight GETs at each size. `setEx` is the last operation. `radish` in JSON means our optimized cf-doredis public API throughout this study.
- A complete [runner](run.ts) pass comprises 3,200 measured Worker invocations, 26,800 timed Upstash commands and 58,800 timed cf-doredis commands, plus fixtures and optional probes. Each of the 800 multi-call invocations contains 20 commands per path. Each pair of single and pipeline invocations contains nine per provider. The measured runs had no missing invocations or failed validations. Deployment readiness checks saw temporary 404 and 500 responses before the routes settled. Those checks, fixture creation and cleanup are outside the samples. One window on one day, small hot datasets, integer milliseconds and 100 observations per case limit precision, especially p99. Treat these numbers as directional.
- For a more representative comparison, repeat over several days with independent accounts, similarly placed endpoints in each region, equivalent replicas and consistency, matched load, more keys, cold starts, realistic request traces and end-user timings. Keep reproduction instructions with any claim under the [Cloudflare benchmarking terms](https://www.cloudflare.com/terms/).

## Reproduce

From the repository root, run `bun install --frozen-lockfile`. Rebuild the [tables](results.md) offline with `bun bench/worker/summary.ts --write`, or verify with `--check`. The live procedure below incurs usage. Use a disposable Cloudflare account or isolated namespace, a unique Worker name, and a disposable Upstash endpoint. Set `CLOUDFLARE_ACCOUNT_ID` and authenticate Wrangler. Supply `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` securely in the shell environment. Use a fresh private directory and never commit the credentials.

```sh
umask 077
export DB="doredis-pair-$(bun -e 'console.log(crypto.randomUUID().slice(0,8))')"
bun bench/worker/config.ts "$DB"
bun -e 'await Bun.write(".bench/edge/db.json",JSON.stringify({DOREDIS_AUTH_TOKEN:crypto.randomUUID()+crypto.randomUUID()}))'
bun run wrangler deploy -c wrangler.bridge.jsonc --name "$DB" --secrets-file .bench/edge/db.json
```

Set `DOREDIS_URL` to the deployed HTTPS origin with no trailing slash. The [config generator](config.ts) writes one disposable client config per target pointing at that one test namespace.

```sh
bun -e 'const {DOREDIS_URL,UPSTASH_REDIS_REST_URL:UPSTASH_URL,UPSTASH_REDIS_REST_TOKEN:UPSTASH_TOKEN}=Bun.env
if(!DOREDIS_URL || !UPSTASH_URL || !UPSTASH_TOKEN) throw Error("Missing endpoints or token")
await Bun.write(".bench/edge/client.json",JSON.stringify({...await Bun.file(".bench/edge/db.json").json(),DOREDIS_URL,UPSTASH_URL,UPSTASH_TOKEN,BENCH_TOKEN:crypto.randomUUID()+crypto.randomUUID(),PREFIX:"cf-doredis-"+crypto.randomUUID()}))'
for target in us-east-1 us-west-2 eu-central-1 ap-southeast-1 sa-east-1 default
do
  bun run wrangler deploy -c ".bench/edge/$target.json" --secrets-file .bench/edge/client.json
done
```

Allow time for propagation. Seed from the Ashburn client first, before other traffic creates the default object. The first DB placement may differ on another run. Check the probe returns the expected placement and all timings. Complete the run inside 30 minutes. Each measured command below overwrites its corresponding raw file. Collect the first and regional windows separately with the [analytics helper](../analytics.ts) and record actual UTC windows. The harness evolved between the original passes as the regional and isolated modes were added. The checked-in code supports all four in one deployment.

```sh
bun bench/worker/run.ts seed --bounded
bun bench/worker/run.ts probe --bounded
bun bench/worker/run.ts run --bounded
bun bench/worker/run.ts pairs --bounded
bun bench/worker/run.ts regional-seed --bounded
bun bench/worker/run.ts regional --bounded
bun bench/worker/run.ts regional-run --bounded
bun bench/worker/summary.ts --write
```

Clean up even if the run is interrupted. Remove only the disposable Workers named by the generated configs. Deleting the database Worker deletes its namespace. Verify removal and discard the temporary secret files. The original trial used unclaimed Upstash credentials with automatic three-day deletion.

```sh
bun bench/worker/run.ts regional-clean --bounded
bun bench/worker/run.ts clean --bounded
for target in us-east-1 us-west-2 eu-central-1 ap-southeast-1 sa-east-1 default
do
  bun run wrangler delete "${DB:?}-$target"
done
bun run wrangler delete "${DB:?}"
```
