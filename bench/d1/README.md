# Embedded cf-doredis vs D1 read replication

**A colocated cf-doredis object had the lowest median read latency in both regions.** In Frankfurt, when the alternative was a single cf-doredis database in Ashburn, D1's Amsterdam replica won all 128 paired GETs, with medians of 17 ms vs 94 ms. That is the case for evaluating D1 as a global cache for reads that tolerate staleness.

## Deployed measurements on 18 December 2026

Each row here pairs an application Worker with an independent cf-doredis object at the same network location and a D1 database whose primary was on the other continent. All reads in these rows hit D1 replicas. The [full tables](results.md) include primary controls, writes, additional operations, tails, paired differences and routing counts for both primary placements.

| Operation | Ashburn DO | Newark D1 replica | Frankfurt DO | Amsterdam D1 replica |
| --- | ---: | ---: | ---: | ---: |
| 256 B first GET, p50 / p95 | 6 / 16 ms | 16 / 27 ms | 6 / 9 ms | 17 / 26 ms |
| Different key in same invocation, p50 | 3 ms | 17 ms | 3 ms | 18 ms |
| 1 KiB GET, p50 | 6 ms | 18 ms | 6 ms | 17 ms |
| 4 KiB GET, p50 | 6 ms | 15 ms | 6 ms | 17 ms |
| Eight 4 KiB values in one call, p50 | 7 ms | 16 ms | 7 ms | 19 ms |
| Read following a successful SET, p50 | 3 ms | 18 ms | 3 ms | 19 ms |

- Of 256 first GET pairs, cf-doredis won 247, D1 won eight and one tied. D1 median SQL execution for the point query was 0.1010 ms in Newark and 0.1324 ms in Amsterdam. Most of the time the Worker observed was outside SQL execution. Each D1 point lookup read one row, and the eight-key query read 16. The timed insert statements reported one row written per SET.
- **Replication mattered.** With the Chicago primary, Frankfurt's D1 first GET fell from 123 ms when forced to the primary to 17 ms with replica routing. With the Paris primary, the Ashburn equivalent was 89 ms vs 16 ms. A SET still reached the remote primary, taking 142 or 139 ms respectively. All reads immediately following those writes in the same D1 session returned the expected values from replicas. Their latency excludes the write. This doesn't measure replication lag or prove freshness for unrelated sessions.
- **Enabling replication did not guarantee replica use.** With the Chicago primary, Ashburn's first GETs all went to Chicago at 37 ms median. With the Paris primary, Frankfurt's first GETs all went to Paris at 17 ms median. We timed both placements and report both. D1 routing and network distance are part of these results. We did not colocate D1 and the Worker within a single city.
- **Tail risk remains.** Across both accepted Frankfurt runs, ten local cf-doredis reads exceeded 200 ms. The longest took 1,297 ms for a 4 KiB GET. The highest D1 replica read across the four runs was 160 ms. We retained the slow samples. Their cause remains unknown. With 128 observations per case, p99 is only the second slowest observation.

Keep single-object cf-doredis for local access, atomic operations and reads that require the latest committed data. For an application with one US database and users in Europe, direct D1 replica reads look useful. This benchmark uses independently seeded data. It measures neither a DO-to-D1 synchronization system nor its costs, failure modes or freshness. A mirror would need ordered durable updates and an explicit fallback for fresh reads. The two regional cf-doredis objects here have no synchronization either.

## Method and exclusions

One deployed [Worker](app.ts) used the cf-doredis SQLite engine from `f4b00e5` through a native binding, with R2 disabled, and the D1 Workers binding. We used one shared D1 database per primary placement. Both databases had [read replication](https://developers.cloudflare.com/d1/best-practices/read-replication/) enabled and independently verified as `auto` via Cloudflare's API. We queried with `withSession("first-unconstrained")` except for the `first-primary` control. We saved [query metadata](https://developers.cloudflare.com/d1/worker-api/return-object/) including region, colo, primary flag, row counts, SQL duration and total attempts.

- Each application invocation timed both providers sequentially using `performance.now()` around the binding calls through decoded results. Each provider ran first 64 times per case. Handlers reused the session or stub for the second lookup. First means first for that provider in a new invocation after warmup. This experiment excludes the incoming user's network latency and any placement forwarding. Cloudflare's [Worker clock](https://developers.cloudflare.com/workers/runtime-apis/performance/) advances across I/O and cannot isolate CPU.
- [Placement hints](https://developers.cloudflare.com/workers/configuration/placement/) targeted `aws:us-east-1` and `aws:eu-central-1`. Each response had the expected placement header. We also [probed](../duel/location.ts) the Worker and actual objects before and after timing using two Cloudflare endpoints. We took the first matching location before measuring. IAD slot 0 matched. Frankfurt slots 0 and 1 reported AMS and LHR, then slot 2 matched FRA. This indicates matching network locations. It cannot establish physical host identity. The shared US control used that same IAD object from Frankfurt.
- Eight hot ASCII values each at 256, 1,024 and 4,096 bytes. The [direct client](../worker/clients.ts) used the real JSON command path via `stub.fetch`. The RPC case used the [benchmark subclass](../embedded/owner.ts) with the same synchronous dispatcher. D1 ran prepared SQL on a two-column `WITHOUT ROWID` table keyed by text. The batch compared one ordered pipeline to one `IN` query ordered by key. The eight keys were already sorted and unique. No TTLs. The SET comparison used a fresh key per index and region with a D1 upsert. Both providers had to return the expected value on immediate readback. Fixtures were checked in full, including order.
- Four concurrent lanes, 128 pairs per operation. The four accepted runs contained 3,840 Worker invocations, 4,864 timing pairs and no misses. They ran sequentially over a short window. This is a latency sample for a small working set, without a saturation test. Initial probes in each region sometimes contacted a distant primary before switching to a replica. The published figures are warm measurements.
- We kept two additional attempts out of the comparison. The [first Frankfurt run with the European primary](../results/d1-weur-first-eu-central-1.json) still saw a Chicago primary for one SET at index 1. The subsequent primary count was one key short. The [first Ashburn run with the European primary](../results/d1-weur-first-us-east-1.json) missed one 4 KiB pair at index 11 with HTTP 500, cause unknown. These attempts had first GET medians of 6 vs 18 ms and 6 vs 20 ms respectively. We repeated both full runs with fresh write keys and retained the original JSON. One additional untimed Frankfurt probe returned HTTP 502 on the embedded side during deployment propagation. The driver now checks deployment phase and the summary rejects mixed primary regions, missing samples and inconsistent placement.

## Reproduce

From the repository root, install with `bun install --frozen-lockfile`. Check the recorded data offline with `bun bench/d1/summary.ts --check` and `bun test test/d1-bench.test.ts`. Regenerate [results.md](results.md) with `bun bench/d1/summary.ts --write`.

Live reproduction creates one temporary Worker, its object namespace and two temporary D1 databases. It requires an authorized Wrangler session and `CLOUDFLARE_ACCOUNT_ID` set for a workers.dev account. Use a disposable checkout, since each timed run replaces its regional JSON. Four runs issue at most 3,840 timed requests plus setup, probes and location checks. Each `run` stops issuing after ten failures. No application retries. Each run of `probe` adds one untimed invocation per trial. Individual result files include resource-free location codes and sample data.

```sh
umask 077
bun bench/d1/setup.ts --bounded
bun run wrangler deploy -c .bench/d1/us-east-1.json --secrets-file .bench/d1/secrets.json
bun bench/d1/run.ts ready us-east-1 0 0 --bounded
bun bench/d1/run.ts locate us-east-1 0 0 --bounded
```

Wait for propagation after each deploy. Repeat `ready` until the expected region is active. The two slot arguments are the local and US slot. In Ashburn, increment both together through 9 until both codes for each of the Worker and object match IAD. Use the first match as `US`. Even slots use ordinary placement, odd ones include a location hint. Stop if none matches. Check the primary region on `seed` and verify all probes before timing. Stop on errors throughout.

```sh
US=0
for action in seed probe run
do
  bun bench/d1/run.ts "$action" us-east-1 "$US" "$US" --bounded || break
done
bun run wrangler deploy -c .bench/d1/eu-central-1.json --secrets-file .bench/d1/secrets.json
bun bench/d1/run.ts ready eu-central-1 0 "$US" --bounded
bun bench/d1/run.ts locate eu-central-1 0 "$US" --bounded
```

In Frankfurt increment only the local slot until both Worker and object codes match FRA. Keep the US object unchanged. Run the same deployment in reverse order for the second primary placement. The second setup binds a fresh database and reuses the original objects.

```sh
EU=2
for action in seed probe run
do
  bun bench/d1/run.ts "$action" eu-central-1 "$EU" "$US" --bounded || break
done
bun bench/d1/setup.ts --bounded --weur
bun run wrangler deploy -c .bench/d1/weur-eu-central-1.json --secrets-file .bench/d1/secrets.json
bun bench/d1/run.ts ready eu-central-1 "$EU" "$US" --bounded --weur
for action in seed probe run
do
  bun bench/d1/run.ts "$action" eu-central-1 "$EU" "$US" --bounded --weur || break
done
bun run wrangler deploy -c .bench/d1/weur-us-east-1.json --secrets-file .bench/d1/secrets.json
bun bench/d1/run.ts ready us-east-1 "$US" "$US" --bounded --weur
for action in seed probe run
do
  bun bench/d1/run.ts "$action" us-east-1 "$US" "$US" --bounded --weur || break
done
bun bench/d1/summary.ts --write
```

For a failed run, preserve the failed file before repeating. The optional `--rerun` suffix for `probe` and `run` uses a second set of write keys. Skip `seed` on repeats. The driver and validator require matching placement and the expected primary region. Location hints are best effort.

Delete only the temporary resources created for this run, even after interruption. Check names against the generated configs, use the deployed config for the Worker and skip any resources that were never created.

```sh
bun run wrangler delete -c .bench/d1/weur-us-east-1.json
bun run wrangler d1 delete "$(cat .bench/d1/weur-name)"
bun run wrangler d1 delete "$(cat .bench/d1/name)"
rm .bench/d1/secrets.json .bench/d1/origin .bench/d1/name .bench/d1/weur-name
rm .bench/d1/us-east-1.json .bench/d1/eu-central-1.json .bench/d1/weur-us-east-1.json .bench/d1/weur-eu-central-1.json
```
