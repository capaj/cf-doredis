# Reproducing the experiments

[Technical interpretation and limitations](../TECHNICAL.md) · [Raw results](results/)

Run from the root of a Git checkout. Local benchmarks require no cloud credentials. The recorded host ran Linux x86-64 on a Ryzen 9 9900X, Bun 1.4.4, Node 24.2.0, Wrangler 4.175.0 and Miniflare 5.20261210.1. The Worker compatibility date is 2026-12-01. Use the lockfile. Do not mix local loopback latency with deployed latency.

For **cf-doredis RPC versus Upstash REST from deployed Cloudflare Workers**, start with the [Ashburn and Frankfurt benchmark](duel/README.md). It records Worker execution, the Durable Object location and the Upstash serving and primary regions for [shared](duel/results.md) and [regional](duel/regional.md) databases. The [earlier six-location benchmark](worker/README.md) covers the bridge.

The [SET and INCR benchmark](limiter/strings.md) compares fast and strict SDK calls on an Ashburn Worker and object. It also checks concurrent increments and reports a separate local storage comparison. The [earlier confirmed write benchmark](writes/README.md) compares raw SQLite, storage confirmation, SET EX, automatic batching and transactions on the same object. It separately measures HTTP response latency with an awaited or background cache fill.

The [rate-limit benchmark](limiter/README.md) compares default and strict SDK decisions on one SQLite-backed object, alongside direct SQL and KV controls. It measures the decision and the remaining time to confirm storage separately, then checks eight bursts against the same fixed-window policy. The [getOrSet benchmark](limiter/cache.md) uses the same harness for cache fills and hits.

The [same-app benchmark](embedded/README.md) compares two deployed Workers calling one shared cf-doredis object. It isolates the effect of packaging, public REST, direct bindings and moving dependent reads into a single method.

The [D1 read replication benchmark](d1/README.md) compares the local cf-doredis binding with D1 sessions from Ashburn and Frankfurt. [Timing tables](d1/results.md) include the database region, colo and primary or replica status reported for each group of queries.

## Embedded bundle and RPC

Run `bun bench/binding.ts` from a checkout containing commit `dc77af9`. It extracts only that revision's SDK and engine into a temporary directory. Each version runs the same checked GET loop on an isolated local Wrangler instance. The script prints Bun's minified and gzipped bundle sizes, then median elapsed milliseconds for nine alternating runs after warmup. Timing starts inside the Worker after seeding. Both versions use one RPC session per request. See the [local results](../TECHNICAL.md#embedded-rpc-sessions).

Use `bun test/embedded-workerd.ts` to check the default bundle and exercise the binding and local TCP bridge across restarts. Other historical WebSocket and REST runs use the bridge build. Their deployed results predate the change to structured RPC batches.

## Native rate-limit and cache probe

Run `bun bench/native.ts` locally. This starts an isolated copy of the [probe Worker](native-worker.ts), drives the bridge subclass of `RedisDO` over binding RPC and checks the same keys through the SDK. It verifies one target per used client, compares SDK batches and commands against object-side counters and checks for unintended socket or REST traffic. It records counts for both limiter modes and verifies WATCH, rollback and key visibility. Wrangler can log the deliberately triggered `test origin failure` and `EXEC response exceeds 8 MiB` exceptions. The runner asserts recovery and exits nonzero on any failed assertion.

Run `bun bench/native.ts --sessions-only` for a separate, bounded accounting check. Each of 32 Worker invocations sends 16 concurrent increments on its own SDK session with automatic batching off. The driver validates every reply against one increasing counter and checks the opening, batch and command counts. This mode avoids metrics probes, other database calls and TTLs. The [deployed run](results/rpc-sessions.json) records the UTC interval and client counts.

The [deployed measurements](results/native.json) are explained in the [technical report](../TECHNICAL.md#native-rate-limits-and-cache-fills). To repeat on a paid account, use a unique temporary name and your own workers.dev label in `SUBDOMAIN`. Set `CLOUDFLARE_ACCOUNT_ID` and authenticate Wrangler. Check the name is unused. Run the deployment block only once. The runner uses one fresh database per invocation, 24 concurrent limiter calls, two groups of 16 concurrent loader calls and eight separate Worker requests sharing one fill. It has no timed load loop. Use the record flag only to replace the saved sample.

```sh
umask 077
mkdir -p .bench/native
export DB="cf-doredis-native-$(bun -e 'console.log(crypto.randomUUID().slice(0,8))')"
printf 'https://%s.%s.workers.dev' "$DB" "${SUBDOMAIN:?}" > .bench/native/origin
bun -e 'console.log(JSON.stringify({ DOREDIS_AUTH_TOKEN: crypto.randomUUID()+crypto.randomUUID() }))' > .bench/native/secrets.json
bun run wrangler deploy -c bench/native.jsonc --name "$DB" --var DOREDIS_METRICS:1 --secrets-file .bench/native/secrets.json
```

Allow the new route to propagate. Check `/health` returns JSON. Run the isolated check first. Keep other traffic out of the namespace until the next UTC minute so the [analytics query](analytics.ts) can isolate that window. Give Cloudflare time to populate the results. Pass the namespace ID as `DOREDIS_NAMESPACE_ID`, and the beginning and end UTC timestamps as the two positional arguments. The adaptive counts can be sampled or absent.

```sh
bun bench/native.ts --bounded --sessions-only --record
```

Then run the full probe.

```sh
bun bench/native.ts --bounded --record
```

After testing, including on failure, remove only the temporary deployment you created. Verify the Worker and its namespace are gone.

```sh
bun run wrangler delete "${DB:?}"
rm .bench/native/origin .bench/native/secrets.json
```

## Local reference and probes

```sh
bun install --frozen-lockfile
bun run build:redis
bun run typecheck
bun run test
bun run integration
bun run diff --record
bun run baseline
bun run baseline --optimized
bun bench/layout.ts
bun run bench
N=1000 bun run bench --full
```

- [Build](build-redis.ts) downloads [Redis 7.4.11](https://download.redis.io/releases/redis-7.4.11.tar.gz), checks SHA-256 and compiles a private binary with make, libc malloc, no TLS and `-O2`. Redis has its own licensing and is used only for testing. A system binary can be selected with `REDIS_SERVER`. The saved Redis version banners omit the local Git hash. The source archive hash identifies the reference.
- [Differential test](differential.ts) starts disposable Redis and workerd processes plus the Bun TCP shim. It runs FLUSHALL on those private endpoints. There is no shared-service target. Override with `SEEDS=1,2 COMMANDS=10000 bun run diff`. Use a Redis 7.4 x86-64 build for the reference floating-point behavior. The [comparison logic](../test/differential.ts) includes 33 additional exact comparisons and a final key sweep. The [recorded result](results/differential.json) lists uses of the relaxed rules when bytes differ. Warm-loop timing can change the number of TTL relaxations.
- [Baseline](baseline.ts) writes [original](results/original.json) or [optimized](results/optimized.json) snapshots. It starts a fresh local Wrangler runtime, opens a WebSocket and captures cursor deltas between operations. The timed GET probe uses 1,024 commands with 256 B values, once without and once with a live expiry, singly and in groups of 16. The [layout probe](layout-worker.ts) compares only the metadata table and expiry index in fresh local SQLite objects. Both overwrite their own result files.
- [Matrix runner](run.ts) defaults to a smoke test under `.bench`. The full run replaces the four CSVs and their summary JSON files. Set `TARGET` to one of the names below for a single target. `N` is the minimum commands per case and must be a positive multiple of 100. The runner uses at least one full group per concurrent task. The recorded run uses 1,000 per case. The short default for `--full` is 200.
- [Local launch helper](local.ts) verifies the engine and test trees of the original import, then uses Git archive to materialize the required paths in `.baseline`. A shallow checkout can fetch the pinned upstream commit. A full checkout can run offline after installing tools and the reference binary. Free loopback ports 18421–18424, 18428, 18627 and 19385 for the relevant runners. The Redis and shim ports are ephemeral. Temporary Wrangler state and private Redis working directories are removed on exit.

### Targets and comparability

| Target | Implementation | What it measures |
| --- | --- | --- |
| [upstream-bun](results/matrix-upstream-bun.csv) | Original [upstream](https://github.com/Dhravya/radish/tree/98768e8124ca24ec3f76211daa45290392f6eefa) Bun local server and source, unmodified. Preload constrains the bind address | WS loopback, in-memory Bun SQLite adapter, mock R2. No Cloudflare alarms or durable commit path |
| [original](results/matrix-original.csv) | Pinned unmodified command, session and storage code behind a native [measurement adapter](original.ts) | Local workerd, same unconditional scheduling and tier schema, in-memory bucket below eviction thresholds. Excludes Alchemy deployment and R2 I/O |
| [optimized](results/matrix-optimized.csv) | Fork via the real router, opt-in telemetry, R2 off | Local workerd and SQLite, identical client and instrumentation approach |
| [redis](results/matrix-redis.csv) | Private Redis over loopback TCP using Bun.RedisClient, snapshots and AOF disabled | In-memory reference. Bun groups outstanding sends in pipeline and auto modes. TCP packet boundaries are uncontrolled |

Each target has 360 hot-key cases covering 64, 256, 1,024, 4,096 and 65,536 bytes, 100/99/95/90/50/0% reads, 1/10/50/100 concurrent tasks and three submission modes. The deterministic mix repeats every 100 commands. GET hits and SET overwrites use 16 preloaded keys. For each profile and size, fixtures carry across cases to expose steady overwrites. Each mode gets one warm persistent client. Concurrency is closed-loop logical work on that client. The remote runners below instead use independent clients.

- `single` disables SDK batching. `auto` submits individual commands concurrently and lets microtasks coalesce them. A single sequential caller has nothing to combine. `pipeline` explicitly groups eight commands, or four at 64 KiB to stay within the SDK's 32 MiB in-flight request cap at concurrency 100. The initial wider 64 KiB run triggered that cap. The limiter always uses two commands in one transaction.
- 64 additional cases cover 4 KiB API caching with 99% reads, 256 B sessions with 95% reads, an atomic fixed-window limiter with INCR and EXPIRE NX, single-key increments, SET PX across a rotating key set and repeated 1 KiB overwrites. Cache and session TTLs are 900 seconds, churn TTLs 300 seconds. These measure admission and refresh. Cleanup is exercised separately. The limiter's `n` counts the two logical commands per transaction and excludes MULTI and EXEC.
- Each CSV row reports workload shape, logical group `size`, total `n`, erroneous commands, successful commands/s, nearest-rank p50/p95/p99 in milliseconds per call or group, elapsed ms, process CPU ms, RSS bytes, SQL reads and writes, schedules, deliveries, inbound frames and handler clock milliseconds. New runs also count KV key reads and writes separately from SQL cursor totals. Divide event totals by `n` for per-command counts. Empty fields mean unavailable. Group latency includes queueing and response decoding. Never divide it by batch size to infer the latency a caller saw.
- Linux process CPU comes from `/proc` and is quantized to kernel ticks. RSS is sampled at case end. Wrangler samples sum the workerd subprocesses, including local proxy/runtime overhead. These values cannot be compared to the Workers isolate limit. `handlerMs` can remain zero while work is executing. Summary JSON includes time to the initial PING with connection and process totals. The suite does not model open-loop arrivals, loss of a region or capacity under saturation.

## Embedded cf-doredis vs Upstash

The [two-region test](duel/README.md) runs the application and cf-doredis in one deployment. Compare the [shared object](duel/results.md) with [independent objects in each Worker location](duel/regional.md). Regenerate with `bun bench/duel/summary.ts --write` and `bun bench/duel/summary.ts --write --regional` respectively.

## Comparing cf-doredis storage layouts

Run `bun bench/storage.ts` to test both layouts on local workerd. Results go to `.bench/storage-{blob,integer}.json`. The [driver](storage.ts) uses the SDK against the authenticated Worker. It measures the change in `sql.databaseSize` after inserts, the cursor totals for each phase, and the original command and expiry probes. It checks every returned byte. A failed write budget, alarm on a plain operation, unexpected layout or interrupted measurement fails the run.

The layout and collision cases use `strict: true` so they test the selected SQL schema. The local integer run repeats all six size cases on fresh keys with the default KV path and records them under `fast`. See the [local capacity comparison](limiter/strings.md#local-storage-footprint). The bounded deployed layout test retains its original command budget. The [binding storage test](limiter/strings.md#deployed-1-kib-storage) separately measures packed strings on Cloudflare with and without TTLs.

Each layout gets six fresh objects, plus a hash collision case and a command probe. Five use increasing 17-byte keys with 64 B, 256 B, 1 KiB, 4 KiB and 64 KiB binary values. The last uses 4,096 1 KiB values with keys permuted by multiplying the index by 2,063 modulo 4,096. Xorshift32 seeds differ per value and between phases. Each run inserts 8,256 keys, overwrites 5,320 and reads those 5,320 back, plus the small probes, setup and cleanup. The initial SQLite size, including connection setup, is excluded from expansion. The metrics include the first mutation's initialization reads. Hibernation and propagation can interrupt a measurement.

To reproduce the deployed measurements, use the isolated account and token setup below, with a single disposable Worker. Wait for each deployment to propagate before running its driver. Each command with `--bounded` saves one [blob](results/storage-blob.json) or [integer](results/storage-integer.json) result. These are storage tests. Earlier throughput and latency evidence used the blob layout.

```sh
bun run wrangler deploy -c wrangler.bridge.jsonc --name your-unique-doredis-bench --var DOREDIS_METRICS:1 --var DOREDIS_META_LAYOUT:blob --secrets-file .dev.vars
export DOREDIS_URL=https://your-unique-doredis-bench.your-subdomain.workers.dev
bun --env-file=.dev.vars bench/storage.ts --bounded blob
bun run wrangler deploy -c wrangler.bridge.jsonc --name your-unique-doredis-bench --var DOREDIS_METRICS:1 --var DOREDIS_META_LAYOUT:integer --secrets-file .dev.vars
bun --env-file=.dev.vars bench/storage.ts --bounded integer
bun run wrangler delete your-unique-doredis-bench
```

## Bounded remote runs

Use an isolated, authenticated Worker on a paid account you control. The following commands provision a new test Worker and may incur charges. Use an unused name and an ignored `.dev.vars` with a fresh `DOREDIS_AUTH_TOKEN` only. Keep the token away from source control and process arguments. Deploy the bridge Worker with R2 and observability disabled, metrics enabled and the generated URL in `DOREDIS_URL`. The recorded runs used core revision `7d8ec184be8010bd1195e0fa910cae86770032fa` and a European client. Reproduce that revision's server separately from the benchmark drivers if comparing exact release behavior.

```sh
bun run wrangler deploy -c wrangler.bridge.jsonc --name your-unique-doredis-bench --var DOREDIS_METRICS:1 --secrets-file .dev.vars
export DOREDIS_URL=https://your-unique-doredis-bench.your-subdomain.workers.dev
bun --env-file=.dev.vars bench/remote.ts --bounded
bun --env-file=.dev.vars bench/pilot.ts --bounded
bun --env-file=.dev.vars bench/steady.ts --bounded
```

Check the health endpoint and allow deployment propagation before starting. Use separate time windows for cleaner analytics. Each run creates fresh randomly named databases, mutates synthetic keys and deletes the fixtures. The API token must allow the generated database names. Each runner replaces only its corresponding result JSON.

| Driver | Bound and purpose |
| --- | --- |
| [remote](remote.ts) | At most 69,010 timed commands plus setup, the row probe, 128 concurrent INCRs, reconnect and a 30-second idle check. Six-socket cases stop after 12 seconds or 650 groups per socket. Values are 256 B. The idle check uses a live MULTI, CLIENT ID and a pending alarm |
| [pilot](pilot.ts) | 4,160 inserted values across five fresh databases, a 24,000-command 99% read workload on the 4 KiB set, then a 257-key simultaneous TTL probe on the 256 B object. Four sockets each issue 750 batches of eight |
| [steady](steady.ts) | One 256 B key with 99% reads and four sockets, stopping at 96,000 commands or 60 seconds plus in-flight work. Counts completions per ten-second interval. The last interval can be partial |
| [upstash](upstash.ts) | 2,680 timed REST commands plus creation and deletion of one UUID key with a ten-minute fallback TTL. Uses the SDK with fetch, 256 B values and one logical client. No account provisioning in the runner |

For the optional Upstash test set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` for a disposable database and run `bun bench/upstash.ts --bounded`. The included sample used a temporary free endpoint obtained from [Upstash](https://upstash.com/pricing/redis). No customer data or credentials are recorded. The Upstash and Cloudflare paths were not region-matched. The full Cartesian grid runs locally only.

### Select a single case

The [single-case runner](remote-case.ts) shares the local [workload generator](workloads.ts). It takes a target, workload, value bytes, read percentage, concurrency and mode from any of the 424 rows. Use a disposable database. It generates unique key names, never flushes the database and tries to delete those keys on exit. An interrupted run can leave synthetic data. This runner prints results to stdout. Only the local REST route was exercised with this additional driver.

```sh
bun bench/remote-case.ts local-rest mix 256 99 10 auto --bounded
bun bench/remote-case.ts upstash api 4096 99 10 pipeline --bounded
bun bench/remote-case.ts cloudflare mix 1024 90 50 single --bounded
```

Use the corresponding environment variables above. `local-rest` launches a disposable local Worker on port 18429. `upstash` uses REST and `cloudflare` uses WebSockets. The maximum is 1,000 timed logical commands plus at most 100 client pings, 16 seed writes and one cleanup DEL. Allow for transaction controls on the wire. Set `N` to a multiple of 100 between 100 and 1,000 to request a smaller case, subject to the same minimum for concurrency as the local matrix. REST single and manual modes use one SDK client per concurrent caller to avoid serializing HTTP requests. Automatic mode uses one shared client. The Cloudflare case uses one socket. Keep deployment location and client geography consistent for comparisons.

### Analytics and cleanup

Before deletion, record the test namespace ID from Cloudflare. Query only that namespace using `CLOUDFLARE_ACCOUNT_ID` and `DOREDIS_NAMESPACE_ID` with a read-capable `CLOUDFLARE_API_TOKEN` or a Wrangler login. The [analytics helper](analytics.ts) accepts inclusive start and exclusive end timestamps and omits credentials and identifiers from output.

Append `--rows` for up to 100 per-object, per-minute row counts including the object's location. Multiple objects in the same location and minute can produce separate rows with identical labels. Run workloads in separate minutes if you need to distinguish them.

```sh
bun bench/analytics.ts 2026-12-17T14:15:00Z 2026-12-17T14:17:00Z
bun run wrangler delete your-unique-doredis-bench
```

Use your own UTC interval and delete **only** the disposable Worker created for these tests. Analytics ingestion can lag. Wait until sockets close and periodic data appears. The adaptive dataset is sampled. The stored snapshots give exact query windows. See [Cloudflare's analytics guide](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/). The original test Worker and namespace were removed.
