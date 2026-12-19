# Embedded cf-doredis vs Upstash from Workers in two regions

## An independent object at each Worker location

The [regional run](regional.md) on 18 December 2026 used one object per location with the same cf-doredis engine, clients, fixture sizes, four lanes and paired operations as the [single-object run](results.md). In each region 896 Worker invocations produced 1,024 valid pairs with no missing responses. The slowest cf-doredis operation was 35 ms in Ashburn and 26 ms in Frankfurt. The earlier multi-second stalls did not recur in this short run. Their cause remains unknown.

| Median time inside the Worker | Ashburn cf-doredis | Ashburn Upstash | Frankfurt cf-doredis | Frankfurt Upstash |
| --- | ---: | ---: | ---: | ---: |
| First GET, 256 B | 7 ms | 6 ms | 5 ms | 95 ms |
| Second GET, another key | 3 ms | 5 ms | 2 ms | 95 ms |
| Both GETs sequentially | 10 ms | 12 ms | 8 ms | 191 ms |
| Eight 4 KiB GETs in a pipeline | 8 ms | 6 ms | 6 ms | 97 ms |
| SET EX, 256 B | 15 ms | 6 ms | 21 ms | 95 ms |

**Ashburn is the closer geographic comparison.** Upstash had lower medians in seven of the eight individual cases. The second GET reused the existing stub or REST client, and cf-doredis won 122 of 128 pairs. Summing both GET times per invocation gave cf-doredis 85 wins out of 128, with p95 of 15 vs 24 ms. Both GETs together are a derived statistic. Their keys were already known so applications could also batch them.

**Frankfurt shows the effect of locality.** cf-doredis won all 1,024 pairs. The first GET fell from 102 ms in the prior shared-object run to 5 ms with a local object. We used one new temporary Upstash endpoint for both regions. Both addresses resolved to EC2 us-east-1 per [AWS ranges](https://docs.aws.amazon.com/vpc/latest/userguide/aws-ip-ranges.html) published 2026-12-18 01:07:05 UTC. The Frankfurt test therefore includes a transatlantic trip for Upstash. No Frankfurt Upstash instance or read replica was tested. The two cf-doredis databases are independent, with no replication or shared write consistency. This topology suits regional keyspaces or independently seeded caches.

### How placement was checked

Every response had the expected `cf-placement` header. Before and after each timed run, the Worker and the actual benchmark object each fetched Cloudflare's `/cdn-cgi/trace` and `workers.cloudflare.com/cf.json`. All four codes matched the Worker placement, saved in the [Ashburn](../results/duel-regional-us-east-1.json) and [Frankfurt](../results/duel-regional-eu-central-1.json) data. These probes indicate matching Cloudflare network locations. They cannot establish a shared machine or rack. Namespace analytics returned no samples for the measured window.

We took the first object with matching codes, before timing any client operations. Ashburn slot 0 reported IAD. Frankfurt slots 0 and 1 reported AMS and slot 2 reported FRA. Even slots use ordinary first access from the placed Worker. Odd slots supply a [location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/) for eastern North America or western Europe. Cloudflare decides placement. The match rate in this tiny sample does not predict the odds of automatic colocation.

## One object shared by both regions

**Upstash had the lower median in every tested case in both locations.** In this 18 December 2026 run, a 256 B GET from Ashburn took 14 ms median via a native cf-doredis binding and 6 ms via Upstash REST. From Frankfurt the medians were 102 and 96 ms. cf-doredis won 9 of 128 and 30 of 128 pairs respectively. The [full results](results.md) include all three percentiles, median paired differences, wins, losses and ties.

### What the single-object comparison covers

One application Worker exported the [embedded Durable Object](../embedded/owner.ts) with cf-doredis engine `4196e4a`, the integer SQLite layout and R2 disabled. Both providers stored the same 48 short-lived fixtures. The application first ran in Ashburn, created a single named object and populated both databases. We redeployed the same application with Frankfurt placement, retained its namespace and read the original data. Both runs used exactly one object and one Upstash endpoint. No regional data copies, cache, public cf-doredis gateway or separate database Worker participated.

- [Worker placement hints](https://developers.cloudflare.com/workers/configuration/placement/) targeted `aws:us-east-1` and `aws:eu-central-1`. Every measured response reported `cf-placement: remote-IAD` or `remote-FRA` respectively. The request ingress in both cases was Vienna. An object's [location](https://developers.cloudflare.com/durable-objects/reference/data-location/) is independent of the calling Worker.
- The [temporary free Upstash service](https://upstash.com/pricing/redis) provided one unclaimed instance. Both IPv4 addresses observed at setup matched EC2 us-east-1 prefixes in the [AWS ranges](https://docs.aws.amazon.com/vpc/latest/userguide/aws-ip-ranges.html) published 2026-12-17 23:03:15 UTC. This identifies the endpoint's network region. The physical storage host was unverified. The test excluded paid regional read replicas.
- The [Worker](app.ts) used [the two clients](../worker/clients.ts) in each request. Most operations used the native binding’s `stub.fetch` and the real cf-doredis JSON dispatcher. The competing path used `@upstash/redis/cloudflare` 1.41.1 over HTTPS with retries, automatic pipelining, telemetry and automatic deserialization disabled. Both used the same deterministic, printable ASCII fixture values. Timers included the lazy stub lookup where applicable. Client object construction and fixture generation happened before timing.
- A single application invocation issued one operation per provider sequentially. Half of each case ran cf-doredis first. The first 256 B GET case also measured a second different key with the same client and stub before switching providers. Every other case started in its own invocation. “First” means first in the handler. Connection pools, the application and the object could be warm.
- GET results and all eight ordered pipeline values were validated byte for byte. Each pipeline used one round trip per provider. SET overwrote one of eight keys and refreshed its 1,800-second expiry. Both replies had to be OK. The extra RPC GET case called the benchmark subclass directly and compared with Upstash GET. For three dependent keys (session → user → profile), cf-doredis used one RPC with three dispatcher calls. Upstash used a single [EVAL](https://upstash.com/docs/redis/sdks/ts/commands/scripts/eval) with the equivalent three GETs. The custom RPC methods are benchmark examples.
- [performance.now()](https://developers.cloudflare.com/workers/runtime-apis/performance/) measured complete operations inside the deployed Worker, through decoded responses. This clock advances across I/O and cannot isolate CPU. Measurements exclude user-to-edge time and the forwarding from ingress to the application. This is a latency comparison under four concurrent invocations, with a small hot dataset. It provides no saturation or sustained throughput estimate.

### Outliers and interpretation

The [Ashburn run](../results/duel-us-east-1.json) and [Frankfurt run](../results/duel-eu-central-1.json) each completed 896 invocations, including 128 repeat reads, for 1,024 paired timings per location. No invocation was missing and no validation failed. A few retrievals on cf-doredis had a lower p99, but at 128 pairs this is only the second-slowest observation. Do not infer generally better tail latency from that percentile.

In Frankfurt the pipeline p95 favored cf-doredis at 135 vs 456 ms. Four cf-doredis operations at indices 121–123 exceeded a second, comprising one binding GET (4,973 ms), two SETs (4,995 and 2,588 ms) and one RPC GET (5,136 ms). The slowest Upstash operation was 560 ms. All these timings are retained. The indices reflect issuance order across lanes. They cannot establish a common cause.

The [namespace analytics query](../results/analytics-duel.json) returned no samples for this window. We could verify Worker execution locations and the namespace ID across deployments. The physical object location and cause of the stalls are unknown.

The two regions ran sequentially in one short window. Repeat over multiple days with independently verified object placement, matched paid service locations and per-request timing before making a general speed claim. A same-deployment binding still takes a trip to the object.

## Reproduce

Run `bun install --frozen-lockfile` at the repository root. Check the saved tables offline with `bun bench/duel/summary.ts --check` or regenerate with `--write`. The [validator](summary.ts) requires every planned sample and rejects missing, failed, duplicate or mixed-placement observations.

Live runs consume Cloudflare and Upstash resources. Use a disposable Upstash database, a new Cloudflare script name and an authenticated Wrangler session with the desired `CLOUDFLARE_ACCOUNT_ID`. Export `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` and `WORKERS_SUBDOMAIN` (the subdomain label before `.workers.dev`). Keep secrets private. These commands create two configurations for one app and allow the [bounded runner](run.ts) to call it. Each region uses 128 iterations of seven trials with four lanes, 1,920 timed Upstash commands including 128 EVAL calls, plus setup and probes. Each run replaces its regional JSON.

```sh
umask 077
export DB="cf-doredis-duel-$(bun -e 'console.log(crypto.randomUUID().slice(0,8))')"
bun bench/duel/config.ts "$DB"
bun -e 'const {DB,WORKERS_SUBDOMAIN,UPSTASH_REDIS_REST_URL:UPSTASH_URL,UPSTASH_REDIS_REST_TOKEN:UPSTASH_TOKEN}=Bun.env
if (!WORKERS_SUBDOMAIN || !UPSTASH_URL || !UPSTASH_TOKEN) throw Error("Missing test configuration")
await Bun.write(".bench/duel/origin","https://"+DB+"."+WORKERS_SUBDOMAIN+".workers.dev")
await Bun.write(".bench/duel/secrets.json",JSON.stringify({
  BENCH_TOKEN:crypto.randomUUID()+crypto.randomUUID(),PREFIX:"duel-"+crypto.randomUUID(),UPSTASH_URL,UPSTASH_TOKEN
}))'
bun run wrangler deploy -c .bench/duel/us-east-1.json --secrets-file .bench/duel/secrets.json
bun bench/duel/run.ts ready us-east-1 --bounded
```

### Regional run

After the setup above, run `bun bench/duel/run.ts locate us-east-1 --bounded --regional=0`. Compare the last three letters of `placement` with both codes in `worker` and `object`. If they differ, increment the slot up to 9. Stop at the first match. If no slot matches, report the mismatch. The runner checks placement again at both ends of a timed run. Substitute your matching slot throughout. Clean each region before changing the deployment. Keys expire after 30 minutes as a fallback.

```sh
export SLOT=0
for action in seed probe run clean
do
  bun bench/duel/run.ts "$action" us-east-1 --bounded --regional="$SLOT" || break
done
bun run wrangler deploy -c .bench/duel/eu-central-1.json --secrets-file .bench/duel/secrets.json
bun bench/duel/run.ts ready eu-central-1 --bounded
bun bench/duel/run.ts locate eu-central-1 --bounded --regional=0
```

Repeat the location check in Frankfurt and set `SLOT` to the first match there. After the run, use the teardown instructions below. The offline validation command is `bun bench/duel/summary.ts --check --regional`.

```sh
export SLOT=2
for action in seed probe run clean
do
  bun bench/duel/run.ts "$action" eu-central-1 --bounded --regional="$SLOT" || break
done
bun bench/duel/summary.ts --write --regional
```

### Shared-object run

For the original experiment start from the Ashburn setup above. Check placement and wait for propagation before seeding. Use only one seed operation. Keep both runs inside the 30-minute fixture expiry. Repeat the readiness check after the location change. The probes exercise every trial once before the measured requests.

```sh
bun bench/duel/run.ts seed us-east-1 --bounded
bun bench/duel/run.ts probe us-east-1 --bounded
bun bench/duel/run.ts run us-east-1 --bounded
bun run wrangler deploy -c .bench/duel/eu-central-1.json --secrets-file .bench/duel/secrets.json
bun bench/duel/run.ts ready eu-central-1 --bounded
bun bench/duel/run.ts probe eu-central-1 --bounded
bun bench/duel/run.ts run eu-central-1 --bounded
bun bench/duel/summary.ts --write
```

### Teardown

Clean up even on interruption, specifying the currently deployed region. For an interrupted regional run include `--regional="$SLOT"` on the clean command. Skip that command if the regional loop already cleaned the data. The cleanup path deletes only the prefixed fixtures. Check both deletion counts. Deleting the temporary script removes its namespace. Remove the temporary secret file too.

```sh
bun bench/duel/run.ts clean eu-central-1 --bounded
bun run wrangler delete "${DB:?}"
rm .bench/duel/secrets.json .bench/duel/origin
```
