# cf-doredis RPC vs Upstash REST from Cloudflare Workers

[First GET and preconnection](first.md) · [Fast writes in Ashburn](fast.md) · [Shared Virginia databases](results.md) · [Regional Durable Objects](regional.md) · [Worker source](app.ts) · [Runner](run.ts)

Each comparison timed both providers inside the same deployed Worker invocation. The full runs below had four concurrent requests, 896 Worker invocations and 128 pairs per operation. The second GET shares a handler with the first. The [first GET experiments](first.md) separately tested transport overhead and opening a session while waiting for the key.

## Fast writes in Ashburn

On 20 December 2026 we ran the [current engine and SDK](https://github.com/capaj/cf-doredis/tree/b80cd23) against a fresh Upstash database. The first object (`shared-0`, no location hint) and Worker both reported Ashburn (IAD). Upstash reported `us-east-1` for the serving member, primary and all members. The [raw observations](../results/duel-fast-us-east-1.json) cover every operation in the [comparison chart](../../assets/ashburn-latency.svg).

SET with expiry took 7 ms median and 11 ms p95 with cf-doredis, versus 6 ms and 14 ms with Upstash. These are SDK reply times. [Fast writes](../../README.md#write-durability) can be lost after acknowledgement. The earlier confirmed-write runs used different deployments, so the change in latency does not isolate the effect of durability.

## Earlier two-region tests with confirmed writes

We ran four short tests with v0.3.0 on 19 December 2026. The object names below identify separate SQLite databases within the same namespace.

| Test | Worker for both clients | cf-doredis database | Upstash serving and primary region |
| --- | --- | --- | --- |
| [Shared, US](../results/duel-us-east-1.json) | Ashburn (IAD) | Ashburn (IAD) · `shared-2` | Northern Virginia · `us-east-1` |
| [Shared, Europe](../results/duel-eu-central-1.json) | Frankfurt (FRA) | Ashburn (IAD) · `shared-2` | Northern Virginia · `us-east-1` |
| [Regional, US](../results/duel-regional-us-east-1.json) | Ashburn (IAD) | Ashburn (IAD) · `us-east-1-3` | Northern Virginia · `us-east-1` |
| [Regional, Europe](../results/duel-regional-eu-central-1.json) | Frankfurt (FRA) | Frankfurt (FRA) · `eu-central-1-0` | Northern Virginia · `us-east-1` |

The shared run used one database on each side. We seeded both in Ashburn, then moved the application to Frankfurt without reseeding. The regional run used two independently populated cf-doredis databases with no synchronization. The same temporary Upstash instance served every test. **The regional Frankfurt comparison measures the advantage of local data over a transatlantic call.** A Frankfurt Upstash deployment or replica could give different results.

## What changed with distance

In Ashburn, two sequential 256 B GETs together took 9 ms median with cf-doredis and 11 ms with Upstash in both runs. Three dependent reads took 10–12 ms versus 16 ms. Upstash led on the eight-key pipeline (6 vs 8 ms) and SET EX (5–6 vs 16–27 ms). The variation between the two Ashburn runs shows why a single short run is a poor predictor of write latency.

From Frankfurt, both Virginia databases took 97 ms median for the first GET. A Frankfurt object reduced that to 7 ms. We retained all timed observations, including a 1,184 ms Upstash read chain from Frankfurt to Virginia and a 222 ms cf-doredis SET EX within Frankfurt. The samples alone don't explain those outliers.

## How placement was checked

- **Worker.** Cloudflare placement targeted `aws:us-east-1` and `aws:eu-central-1`. Every timed response carried the expected [`cf-placement` header](https://developers.cloudflare.com/workers/configuration/placement/#cf-placement-header). Vienna (VIE) was the ingress point for the test driver. The measured code ran in Ashburn or Frankfurt.
- **cf-doredis.** The application and the exact database object each queried Cloudflare's `/cdn-cgi/trace` and `workers.cloudflare.com/cf.json` before and after each run. Both probes had to agree with the planned location. These are network location signals. They cannot establish that two processes share a machine or rack.
- **Upstash.** The deployed application called `INFO` on the same REST endpoint before and after timing. We retained the region prefixes from `local_member`, `primary_member` and `all_members`. The serving member, primary and both listed members all reported [`us-east-1` (Northern Virginia)](https://upstash.com/docs/redis/features/globaldatabase). The measurements establish the region at the boundaries of each run, without identifying a specific Upstash data center or checking every command's route.

We took the first matching object **before** timing. Even slots use ordinary first access. Odd slots supply an [eastern North America or western Europe location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint). The Ashburn regional candidates reported EWR, ORD, EWR and IAD. The shared candidates reported EWR, MIA and IAD. The first Frankfurt regional candidate reported FRA. These deliberately matched placements don't measure the likelihood of automatic colocation.

## What was measured

- The [application](app.ts) imports `Redis` and `RedisDO` from the checkout. Timed operations use `Redis.fromBinding()` with the default SQLite layout and one request-scoped RPC session. The first command includes session opening. Every response includes observed session, batch and command counts. The bridge and custom lookup methods are absent.
- For the fast run the benchmark subclass counts string puts dispatched with mode `fast`. The two untimed location probes recorded 49 fast puts after setup and warmup and 177 after timing. SET is the only timed mutation. The runner and chart require the difference to match all 128 SETs. The earlier v0.3.0 runs had no fast path.
- Upstash uses [`@upstash/redis/cloudflare` 1.41.1](../worker/clients.ts) over HTTPS. Both clients disable automatic deserialization and use a five-second timeout. There are no command retries. Upstash auto-pipelining is enabled for the automatic pipeline trial. Both clients have automatic batching available for that trial and we check that each sent one batch.
- Setup seeded 48 keys per dataset with a 30-minute expiry. Values are [deterministic printable ASCII](../worker/cases.ts). The first GET reads 256 B and the second reads a different 256 B key with the same client. The 1 KiB and 4 KiB reads start separate invocations. Each pipeline reads eight 4 KiB values in order. SET EX overwrites a 256 B value. Three dependent reads follow session → user → profile through three ordinary GETs on each SDK.
- Provider order alternates evenly for each operation. [Worker timers](https://developers.cloudflare.com/workers/runtime-apis/performance/) include command submission, decoding and reply validation. They exclude fixture generation, client construction, placement probes, driver-to-Worker transit and cleanup. The handlers, objects and connection pools could already be warm. The first GET is the first call in a handler. This test measures latency with a small hot dataset. It provides no cold-start or saturation estimate.
- [The validator](summary.ts) rejects missing, duplicate, incorrectly placed or failed observations, unexpected RPC counts and split automatic pipelines. Percentiles use nearest rank. At 128 pairs, p99 is only the second-slowest result. Full prior measurements using the fetch binding remain [in the v0.3.0 archive](https://github.com/capaj/cf-doredis/tree/v0.3.0/bench/duel).

## Reproduce

Run `bun install --frozen-lockfile`. Check the committed results offline with `bun test test/duel.test.ts`. Regenerate the fast report with `bun bench/duel/summary.ts --write --fast` and its graph with `bun bench/duel/chart.ts`. For the earlier two-region reports use `bun bench/duel/summary.ts --write` and `bun bench/duel/summary.ts --write --regional`. See the [earlier harness](https://github.com/capaj/cf-doredis/tree/b80cd23/bench/duel) for confirmed writes.

One live run uses 896 timed Worker invocations and 3,072 Redis commands per provider. Setup, probes and cleanup are extra. Use a disposable Upstash database in `us-east-1` with no other regions and an authenticated Wrangler session with the desired `CLOUDFLARE_ACCOUNT_ID`. Export `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` and `WORKERS_SUBDOMAIN` (the label before `.workers.dev`). Use a fresh Worker name and a clean, ignored `.bench/duel` directory. Keep secrets private.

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

Wait for the requested placement before using each deployment. A 404 or a stale region on the readiness check can occur during propagation. Repeat only the readiness check until it reports the expected Worker.

### Reproduce the fast chart only

Run `bun bench/duel/run.ts locate us-east-1 --bounded --shared=0`. Use the first slot from 0 to 9 with IAD on both Worker and object probes and `us-east-1` on all Upstash members. Stop if none match. Substitute the selected slot below. Verify 48 keys seeded, successful probes and 48 deletions per provider. On failure, stop and follow [teardown](#teardown).

```sh
export SHARED_SLOT=0
bun bench/duel/run.ts seed us-east-1 --bounded --shared="$SHARED_SLOT"
bun bench/duel/run.ts probe us-east-1 --bounded --shared="$SHARED_SLOT"
bun bench/duel/run.ts run us-east-1 --bounded --shared="$SHARED_SLOT"
bun bench/duel/run.ts clean us-east-1 --bounded --shared="$SHARED_SLOT"
bun bench/duel/summary.ts --write --fast
bun bench/duel/chart.ts
```

Continue directly to [teardown](#teardown). The following sections describe an optional larger experiment. New runs write `duel-fast-*.json` separately from the historical datasets. Only the shared Ashburn run feeds the fast report and chart.

### Select the Ashburn objects

Run both commands below. Look for `remote-IAD` or `local-IAD`, IAD on both Worker and object probes and `us-east-1` for every Upstash member. Increment the slot independently for each mode until the first match. Stop after slot 9 if none match.

```sh
bun bench/duel/run.ts locate us-east-1 --bounded --regional=0
bun bench/duel/run.ts locate us-east-1 --bounded --shared=0
```

### Regional run in Ashburn and shared run in both regions

Substitute your matching slots for the ones below. Stop on any failure and follow the cleanup instructions. Check for 48 inserted keys per dataset, then 48 deletions on each provider. Finish the shared run in both locations within the 30-minute expiry. The shared object name and Worker deployment name must stay the same.

```sh
export US_SLOT=3 SHARED_SLOT=2
duel_step() {
  bun bench/duel/run.ts "$1" "$2" --bounded "$3"
}

duel_step seed us-east-1 --regional="$US_SLOT"
duel_step probe us-east-1 --regional="$US_SLOT"
duel_step run us-east-1 --regional="$US_SLOT"
duel_step clean us-east-1 --regional="$US_SLOT"

duel_step seed us-east-1 --shared="$SHARED_SLOT"
duel_step probe us-east-1 --shared="$SHARED_SLOT"
duel_step run us-east-1 --shared="$SHARED_SLOT"

bun run wrangler deploy -c .bench/duel/eu-central-1.json --secrets-file .bench/duel/secrets.json
bun bench/duel/run.ts ready eu-central-1 --bounded
```

After the Frankfurt Worker is ready, verify the shared object still reports IAD while the Worker reports FRA. Do not reseed.

```sh
duel_step locate eu-central-1 --shared="$SHARED_SLOT"
duel_step probe eu-central-1 --shared="$SHARED_SLOT"
duel_step run eu-central-1 --shared="$SHARED_SLOT"
duel_step clean eu-central-1 --shared="$SHARED_SLOT"
```

### Regional run in Frankfurt

Run `duel_step locate eu-central-1 --regional=0`. Use the first slot through 9 with FRA on both the Worker and object, and the same Virginia Upstash region. Substitute your slot below.

```sh
export EU_SLOT=0
duel_step seed eu-central-1 --regional="$EU_SLOT"
duel_step probe eu-central-1 --regional="$EU_SLOT"
duel_step run eu-central-1 --regional="$EU_SLOT"
duel_step clean eu-central-1 --regional="$EU_SLOT"
```

### Teardown

If interrupted, clean any outstanding dataset with its matching region and slot. The cleanup command only deletes the 48 keys under the generated prefix. Keys also expire automatically. Delete only the temporary Worker created for this test and remove the local secrets. Deleting the script removes the test namespace.

```sh
bun run wrangler delete "${DB:?}"
rm .bench/duel/secrets.json .bench/duel/origin
```
