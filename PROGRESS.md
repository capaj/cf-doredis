# Prototype journal

## 2026-12-17 · Import and audit

- Pinned [Dhravya/radish](https://github.com/Dhravya/radish/tree/98768e8124ca24ec3f76211daa45290392f6eefa), MIT © 2024 Dhravya Shah. Commit f9bd505 imports the original src, shim and test trees byte-for-byte. The upstream website and Alchemy provisioning target unrelated domains and are excluded.
- Ran untouched upstream Bun 1.4.4 tests. 624 passed, 159,689 assertions. Read through the router, DO, decoder, dispatchers, keyspace, tier engine, shim, test adapter and review. REVIEW.md predates several upstream fixes. The socket now persists transactions, WATCH and subscriptions via attachments and overflow SQL.
- Confirmed unconditional MIN + setAlarm after every message with a pending TTL. Separate str and meta rows, unconditional expiry and eviction indexes, 15 tier triggers and unconditional tier DDL exist even with no bucket. R2 keys lack database namespacing. No deployment should bind a bucket.
- Other risks include catching storage failures outside EXEC with no rollback, invalid UTF-8 glob collisions in command wrappers, unmatched WATCH semantics for expired keys and failed conditions, unbounded sweep and range responses, and using billed rowsWritten for logical delete counts on indexed tables. Bun fake SQLite reports only statement changes and has no read counter. Measure in workerd before deciding.

The subsequent entries record the baseline, optimization and verification.

### Baseline established

Ran `bun run baseline` on local workerd with pinned upstream engine, native adapter replicating its alarm path and opt-in metering. See [raw baseline](bench/results/original.json). 1,024 single GETs with one TTL read 3,072 rows, wrote no SQL rows and scheduled 1,024 alarms. Pipelines of 16 scheduled 64. Fresh SET cost 4 rows, overwrite 3, SET PX 6 plus 1 alarm, changing that TTL 7 plus 1, GC 2 plus the next alarm. No production latency claim.

### Core implementation and online experiment

- Replaced Alchemy/Effect with native SQLite DO bindings, fail-closed routing, scoped tokens and Hibernation WebSockets. The default table stores string value, type, optional expiry and cardinality in one WITHOUT ROWID row. A partial expiry index excludes persistent keys. The inactive split schema and R2 engine remain tested. Use a fresh namespace, no automatic conversion from legacy split tables.
- Rounded only physical collection to 1 s. Serve reads against exact deadlines, sweep at most 128 keys per alarm and advance a persistent alarm only if needed. Reconcile getAlarm with SQL on revival. WATCH saves deadlines. Wrap standalone writes and EXEC in transactionSync. Preserved binary patterns and fixed pipelined input ordering.
- [Optimized local](bench/results/optimized.json) and [deployed](bench/results/deployed.json) probes agree on point reads (1 read, no write), inserts/overwrites and existing INCR (1 write), SET PX (2 SQL writes) and later GC (1 write). Count scheduling separately. Across 1,024 GETs with a TTL the optimized local run scheduled zero alarms. The original implementation scheduled 1,024.
- First Redis 7.4.11 x86-64 seed failed on a large INCRBYFLOAT and diverged thereafter. Verified reference results directly. Default to the 64-bit x87 significand, retain binary128 tests. Ten seeds now pass with upstream comparison rules over the actual local workerd WS route. Built Redis 7.4.11 privately, avoiding the host Redis service.
- Deployed temporary isolated Worker with a generated secret. Early instrumentation request returned a transient 404. Subsequent full run succeeded. 6 WS clients over 12 s each measured 240 GET/s individually and 3,751/s at 16 per pipeline. A new boot after 30 s idle kept queued EXEC, ID and alarm. The later telemetry entry covers aggregate analytics. Handler clock stayed at 0 in synchronous code and cannot represent billable time. No invoice or capacity guarantee.

### Recovery and transaction hardening

Added executable tests for lost schedules, missing or earlier persisted alarms, recreation during alarm delivery, read-only expired GET, burst cleanup, WATCH deadlines, ambiguous transport failures, legacy schema rejection and standalone MSET rollback. A final audit found that EXEC could send a publication before a later SQL failure. Delivery now waits for transaction success and restores subscription state on rollback. Bound repeated MGET/HMGET, validate bulk terminators, and check reply sizes before final allocation. Local integration tests pass after these changes. The deployed data use engine 7d8ec18 before this hardening.

The differential runner now owns both disposable servers and no longer defaults to arbitrary local Redis ports for FLUSHALL. [The recorded run](bench/results/differential.json) passed 20,246 seeded and final-state comparisons plus 33 exact raw RESP edge checks against x86-64 Redis 7.4.11, including 64 KiB binary values, overflow, WATCH, expiry and EXEC. Relaxed comparisons are documented in the runner.

### Benchmark evidence and teardown

- Ran the full 1,000-command local matrix after hardening. The two workerd targets, unchanged upstream Bun reference and private Redis completed 424 cases each and 1,696,000 total commands with no case errors. Initial 64 KiB pipelines at concurrency 100 exceeded the client backpressure limit. Capped those groups at four and recorded the same dimensions for every target. [Methodology](bench/README.md).
- A free temporary Upstash REST instance completed 2,680 timed commands and the synthetic key was deleted. Its region was not controlled. Do not rank providers by latency from these runs.
- Deployed 4 KiB cache workload completed 24,000 commands at 99% reads, 1,155/s. Measured 240 writes and 24,000 reads. The 257-expiry burst drained in three alarms. A controlled 256 B test on a single object reached the 96,000-command cap in 46.33 seconds. Cloudflare reported 1.1868 GB-s, 7.118 CPU seconds and 989 writes including setup and deletion. The wider pilot had an adaptive clientDisconnected alarm sample and its periodic totals did not fully reconcile. No timed client errors. No invoice or saturation test.
- Deployed SQLite grew 4.57× for 1 KiB values. Local rowid reduced growth to 1.36× but added a billed insert. Test with representative value sizes.
- Confirmed deletion of the isolated benchmark Worker and disappearance of its namespace. Removed local temporary tokens. The unclaimed Upstash instance has automatic expiry.

### Optional scripting and client validation

The opt-in [Lua 5.1.5 Worker](lua/README.md) runs isolated fresh Wasm instances with only quota and command imports. Tested redis.call, redis.pcall, SHA caching, binary values, committed writes before Lua errors, rollback on storage failure and instruction/memory limits. Local workerd matched eight script replies, a write followed by an error and a digest with Redis. Sixty-four concurrent calls returned all expected counter values. Keep it disabled for untrusted users pending independent review and resource limits.

The [SDK](sdk/README.md) and stock Upstash 1.41.1 client passed local workerd checks. Verified both transports, connection loss without mutation replay, typed replies, binary buffers, transaction isolation, conflicting selectors and scoped tokens across WS, REST and metrics. The default Worker and optional build both pass Wrangler dry runs.

### Reproducing the results

Reproduce with the [quick start](README.md) and [benchmark guide](bench/README.md). The last local checks passed 679 tests across 20 files, TypeScript, stock client and Lua integration, all ten Redis seeds and both Worker dry runs. The README example worked over the SDK and redis-cli. A shared workload generator allows bounded reproduction of any matrix cell against remote services. The new single-case driver was tested via local REST. The actual provider samples used the separate bounded drivers. A clean checkout needs the pinned Redis test build or a compatible binary.

### Further testing

1. Investigate the disconnected alarm sample, stale alarms and incomplete multi-object periodic telemetry.
2. Run an approved longer, region-matched trial with arrival-rate control, a larger working set, p99 and queue monitoring. Test representative value sizes. Verify actual SQLite occupancy, point-in-time restore, export and deletion after failure.
3. Enforce quotas before expensive deletes, range materialization, script calls, Pub/Sub fanout and reconnect churn. Limit session spills, close revoked sockets, test orphan cleanup and refine WATCH invalidation on multi-key no-ops. Keep legacy R2 and Lua off by default. There is no migration from legacy split storage.

## 2026-12-17 · Deployed Worker clients

- Benchmarked our optimized cf-radish server from revision `3367514` against a temporary Upstash endpoint resolving to AWS us-east-1. Six deployed Worker clients completed 3,200 measured invocations. The two providers handled 58,800 and 26,800 timed logical commands respectively. No timed validation failures or missing invocations. See the [method, limitations and commands](bench/worker/README.md) and [generated results](bench/worker/results.md).
- With one database per provider the cf-radish DO landed in Newark. In one public request per endpoint per invocation, cf-radish won 100 of 600 paired 256 B GETs and 63 of 600 eight-key 4 KiB pipelines. Only Seattle had a lower median GET. The default Worker in Vienna saw 134 ms vs 104 ms. Avoid a general Workers speed claim.
- With a separate cf-radish DB initialized per region, four of six locations won the median GET against the same single Upstash endpoint. Vienna saw 16 vs 105 ms. This result is sensitive to data location and does not model global replication. Ashburn repeat socket GETs measured 3 ms median and 15 ms p95 vs 6 and 12 ms for Upstash REST. Opening the socket and reading took 32 ms median. Ordinary Worker invocations cannot share open sockets.
- Confirmed deletion of seven temporary Workers and the test DO namespace. Upstash DBSIZE returned zero. Discarded temporary local credentials. The unclaimed Upstash database expires automatically. Regenerate the summary with `bun bench/worker/summary.ts --write` and verify with `--check`. The full suite now has 684 tests.
- A publishable comparison still needs an independent account, custom domain, multiple days and matched local Upstash regions or paid read replicas.

## 2026-12-18 · Same app, native binding and in-object lookups

- Deployed two temporary Workers with identical application logic. Both invoked the same SQLite-backed cf-radish database. The owning Worker exported the class, and the second used a direct cross-script binding. See the [experiment and integration example](bench/embedded/README.md) and [raw pairs](bench/results/embedded.json). Recalculate with `bun bench/embedded/summary.ts`.
- Both callers ran in Vienna. All 200 pairs passed. A direct GET via the binding took 16 ms median and 18 ms p95 in both deployments. Public GET medians were 20 and 22 ms. Packaging alone gave no median improvement. For a dependent session → user → profile lookup, calling a single method on the object reduced the owning Worker's median from 44 to 16 ms. The benchmark subclass uses the real dispatcher and makes no changes to the production command API. Consider a small trusted, typed interface for application-specific logic, with explicit isolation and consistency rules for writes.
- The deployed test exposed the Worker compatibility date's lack of support for `redirect: "error"`. Updated the SDK to reject manual redirects without forwarding the token. Verified a GET and pipeline from both deployed Workers and a redirect regression test locally. Passed 685 tests, TypeScript and local workerd integration. Removed all 24 test keys, both Workers and their test namespace.

## 2026-12-18 · One-write storage for 1 KiB values

- Supersedes the earlier recommendation to always use WITHOUT ROWID. Local workerd rejected a larger page size. Fresh cf-radish databases now use an integer primary key and a partial expiry index. The [lookup implementation](src/meta.ts) uses 32 hash bits and 31 collision-slot bits, compares whole binary keys, and assembles IDs in SQL. SCAN follows primary key order and saves decimal text for full precision. Existing unified tables are detected at boot and left in place. The optional split R2 layout is unchanged.
- [Paired storage test](bench/storage.ts) on deployed Cloudflare with 4,096 shuffled 1 KiB values, 17-byte keys and byte-checked replacements. [Blob keys](bench/results/storage-blob.json) grew by 19,193,856 bytes versus [integer keys](bench/results/storage-integer.json) by 6,340,608 bytes, down 67.0%. Both recorded 4,096 writes to insert and 4,096 to overwrite, no writes on 4,096 GETs and no schedules. One additional row read per overwrite, two per insert. Single SET PX still measured two SQL writes plus any alarm change. No compression. The smaller sorted sample went from 4.57× to 1.52×. A 10 GB physical cap implies about 6.6 GB logical with this distribution, extrapolated from small samples.
- For new databases with predominantly 64 or 256 B values, consider setting RADISH_META_LAYOUT=blob before first use. Integer storage consumed 22% and 25% more space there. Existing data needs a verified export into a fresh object to change layout. No automatic migration or extra initialization writes. See [measurements and limitations](TECHNICAL.md#page-growth-and-schema-tradeoff). A deliberate FNV collision flood can consume reads and CPU. Address this before untrusted access. Recheck sustained performance with the new layout, larger populations and fragmented or mixed-size data.
- Checked colliding keys user:162383 and user:379598 on both deployments, including overwrite, removal, slot reuse and SCAN. In an additional integer-layout test with one 4-second TTL and a 31-second idle interval, the object boot ID changed. The cursor resumed, the alarm cleared, the second binary value survived and the gap could be reused. Verified deletion of the temporary Worker and namespace and discarded temporary credentials.
- Run `bun bench/storage.ts` locally. See the [benchmark instructions](bench/README.md#comparing-cf-radish-storage-layouts) for bounded remote reproduction. The previous timing benchmarks used blob keys.
- Passed 690 tests, typecheck, local SDK and Lua integration, 20,246 seeded comparisons plus 33 protocol edge checks against Redis 7.4.11, both Worker dry runs and local layout checks.

## 2026-12-18 · Embedded cf-radish and Upstash in two regions

- Ran [the deployed head-to-head](https://github.com/capaj/cf-doredis/blob/v0.3.0/bench/duel/README.md) against the current cf-radish engine at `4196e4a`. One application owned its SQLite class and called the binding directly. Seeded the same 48 short-lived fixtures once from Ashburn. Switched the same application to Frankfurt, verified its namespace was unchanged and continued without reseeding. The disposable Upstash endpoint resolved to EC2 us-east-1 ranges. There were no regional copies.
- [Results](https://github.com/capaj/cf-doredis/blob/v0.3.0/bench/duel/results.md) cover 1,792 Worker invocations with 2,048 paired timings, no missing invocations or failed validations. All 16 operation and region combinations had lower Upstash medians. On first 256 B GETs, cf-radish vs Upstash was 14 vs 6 ms in Ashburn and 102 vs 96 ms in Frankfurt. The same-app binding does not establish a general latency advantage. Four cf-radish calls exceeded one second in Frankfurt, concentrated at indices 121–123. Retained all four. Namespace analytics returned no samples. Investigate with per-call telemetry before making claims about location, stalls or tails.
- The [runner](https://github.com/capaj/cf-doredis/blob/v0.3.0/bench/duel/run.ts) has a fixed budget. Verify the tables offline with `bun bench/duel/summary.ts --check`. The two drivers share the same Upstash and native binding clients. TypeScript and 693 tests passed. Both providers acknowledged 48 deletions and Upstash DBSIZE returned zero. Checked removal of the temporary Worker and namespace, then discarded local secrets. The unclaimed Upstash instance expires automatically.

## 2026-12-18 · Embedded objects matched to each Worker location

- Repeated [the two-region comparison](https://github.com/capaj/cf-doredis/blob/v0.3.0/bench/duel/regional.md) with one independent cf-radish database per region and one temporary Upstash endpoint resolving to EC2 us-east-1. Retained all 2,048 paired timings across 1,792 Worker invocations. No missed invocations or validation failures. The previous shared-object evidence remains available separately.
- Verified the Worker placement header on every response. Worker and object probes of Cloudflare trace and cf.json matched IAD and FRA before and after timing. Chose the first matching location before measuring. Ashburn slot 0 matched. Frankfurt slots 0 and 1 reported AMS and slot 2 matched. These checks indicate the same network location. They do not prove a shared physical host. Namespace analytics again yielded no samples.
- Ashburn medians for the first 256 B GET were 7 ms cf-radish and 6 ms Upstash. On the second GET cf-radish won 122 of 128 at 3 vs 5 ms. The two measured durations summed per invocation gave 10 vs 12 ms p50 and 15 vs 24 ms p95. Frankfurt first GETs were 5 vs 95 ms. That advantage includes placement. No local Upstash replica was tested. The regional data is independent and requires separate population. The next comparison for a local speed claim needs a Frankfurt Upstash endpoint and a longer sample.
- Follow the [regional instructions](https://github.com/capaj/cf-doredis/blob/v0.3.0/bench/duel/README.md#regional-run) to reproduce. Both summaries passed offline verification, along with TypeScript and 695 tests. Removed 48 keys from each provider in each region and verified Upstash DBSIZE was zero. Confirmed deletion of the temporary Worker and namespace and discarded local credentials. The unclaimed Upstash instance expires automatically.

## 2026-12-18 · D1 read replicas vs local and shared cf-radish

- [Deployed benchmark and instructions](bench/d1/README.md) with [full latency and route tables](bench/d1/results.md). Two Worker locations, two primary placements. The same embedded cf-radish engine and native binding as the Upstash duel. Verified IAD and FRA Worker and object codes before and after each run. Shared the location probes between harnesses. No production changes.
- Enabled and verified D1 replication mode auto on two temporary databases. The first US database served the Ashburn Worker from its Chicago primary. Reversed the primary placement to obtain replica timings in both Worker regions. Saved per-query region, colo, primary flag, row counts, attempts and SQL time. The four clean runs have 4,864 validated pairs in 3,840 invocations.
- First 256 B GET medians from Ashburn were 6 ms for the local DO and 16 ms for the Newark replica. From Frankfurt they were 6 and 17 ms using the Amsterdam replica. Local DO won 247 of 256. Amsterdam beat the US object from Frankfurt 128 of 128 at 17 vs 94 ms. All immediate reads after writes returned the expected values within D1 sessions. No cross-session lag measurement. A single D1 point read used one billed row, the ordered eight-key SQL query used 16, and SET used one row written.
- Ten local DO reads over 200 ms in Frankfurt across accepted runs, max 1,297 ms. Instrument the long tail before reliability claims. Kept two excluded European-primary attempts in bench/results/d1-weur-first-*.json. Frankfurt had a Chicago primary write during rollout, Ashburn had one HTTP 500. Repeated both with fresh write keys. Enforced deployment phase, added side-specific error reporting and validated the primary region offline. A separate untimed Frankfurt probe failed on the embedded side during rollout.
- Keep one DO as the default. Consider optional replicated D1 for distant stale-tolerant reads. Independent fixture sets only. No replication code, delivery cost or staleness guarantee between cf-radish and D1. Next useful test would measure synchronization lag, retries and write amplification under concurrent mutations.
- Verified with `bun bench/d1/summary.ts --check`, both existing duel summary checks, typecheck, 698 tests and Wrangler dry runs of both benchmark Workers. Confirmed both D1 resources and the temporary Worker returned 404 and the namespace was removed. Discarded local secrets and temporary configs.

## 2026-12-19 · Native rate limiting and cache fills

- Added `rateLimit(key, {limit, windowMs, cost?})` and `getOrSet(key, valueOrLoader, {ex?, px?})` to the [embedded binding](README.md#native-rate-limiting-and-caching) and [TypeScript SDK](sdk/README.md#native-rate-limits-and-cache-fills). The WebSocket and REST paths use the same commands and SQLite keys. The two ready-value operations work in automatic batches, pipelines and MULTI. No schema change or new dependency.
- Chose first-admission fixed windows. Approved calls update only the counter in a live window. A denial preserves the deadline, budget and WATCH state. Cache hits preserve the existing TTL. Lazy fills use a bounded, per-object in-memory lease with ownership checked at commit. A newer value wins. Explicit deletion and flush invalidate pending owners, including when a key is absent. Rollback preserves the previous claim. No work runs while idle.
- [Bounded deployed probe](bench/README.md#native-rate-limit-and-cache-probe) and [raw counters](bench/results/native.json) on an isolated Cloudflare Worker. One new window cost 2 SQL writes and 1 schedule, another accepted call 1 write and a denial 0. Seven of 24 concurrent requests succeeded at a limit of 7. A group of 16 simultaneous TTL cache misses ran one loader with 2 SQL writes total. Sixteen hits used 16 reads and 0 writes. Eight separate Worker requests also shared a single loader. Verified callback failure recovery, a competing write, binary data and mixed SDK clients. Removed the test Worker, confirmed HTTP 404 from its settings endpoint and absence of the namespace, then discarded local credentials.
- Passed TypeScript, 717 tests, local workerd integration including Lua, Wrangler dry run, 33 exact checks and 20,246 seeded Redis 7.4.11 comparisons with zero divergences. The new extensions have their own tests. Redis differential coverage is for shared commands.
- Remaining tradeoffs include fixed-window boundary bursts, duplicated loader work after lease loss, SDK retries of busy claims, and object duration during slow binding callbacks. A lease is temporary. Completed entries and counters persist. No automatic replay after ambiguous commits. Measure distinct windows, denials, hit ratio, callback duration and expiry cleanup for representative keys. See [the report](TECHNICAL.md#native-rate-limits-and-cache-fills).

## 2026-12-19 · Request-scoped RPC sessions

- Added `Redis.fromBinding(stub)` for typed Worker bindings and `stub.openSession()` for direct native calls. The SDK opens one returned RpcTarget on first use and pipelines the first call through the pending promise. Multiple batches may be in flight on the same target. Use `using` or close in `finally`. No global connection pool, new schema, secrets, or persistent session writes. The current [SDK guide](sdk/README.md#embedded-worker-sessions) supersedes the earlier benchmark-only binding examples.
- Binary batches use the existing executor and alarm scheduler. The SDK splits non-transactional RPC and REST batches at the argument budget. Transactions stay atomic. Timeout, disposal and transport errors terminate the binding client. Uncertain mutations are never retried. Added tests for target cleanup, late opening, out-of-order replies, malformed packets, transaction errors, cache coordination and binary and large integer values.
- [Deployed checks](bench/results/native.json) confirmed one opening for nine commands across five batches and one opening for three dependent reads with zero writes. Also tested 16 simultaneous increments and native rate limiting plus a cache loader on the returned target. An initial workers.dev attempt returned 404 during propagation. Started again with a fresh keyspace. The [isolated accounting check](bench/results/rpc-sessions.json) completed 32 sessions with 512 increment results in sequence. [Namespace analytics](bench/results/analytics-rpc-sessions.json) returned no samples for that minute. The 32 request units follow Cloudflare's documented billing model. Actual invoice impact and long-lived session duration still need verification.
- Removed the temporary Worker, verified its settings returned 404 and the namespace was absent, and discarded credentials. Passed TypeScript, 727 tests, integration including workerd RPC and Lua, the sessions-only local probe, Wrangler dry run, and 20,246 seeded Redis comparisons with zero divergences. The final SDK argument splitting change was checked locally. Next measure sessions per application request, alarm frequency and duration on real traffic.

## 2026-12-19 · 8 MB string values

- Raised the bulk and string limit to 8,000,000 bytes. RPC batches, WebSocket messages and REST bodies now allow 8 MiB including framing. Replies retain their 8 MiB budget and MULTI retains 512 KiB. No migration or extra row for large strings. The optional Lua bridge keeps its own smaller limits.
- A local workerd SQLite probe accepted an 8,000,000-byte value plus key and TTL and rejected 8,388,608 bytes with SQLITE_TOOBIG. Reserved 256 bytes for SQLite record metadata. Both integer and blob layouts passed a local TTL round trip at 8,000,000 bytes with a 388,352-byte key and rejected a key one byte longer. Added checks before growth, multi-key writes and string transfers.
- TypeScript, 729 tests and local workerd integration passed. The integrated RPC and WebSocket SET plus GET tests each counted one SQL row written. REST handled full-size UTF-8 input and base64 binary output. A simulated session revival restored a fragmented 8 MB SET. Large fragments can incur repeated SQLite spill writes, so prefer one complete frame.
- No remote deployment. Measure deployed memory, CPU and peak concurrency before using many near-limit values together. The aggregate response budget can reject two large reads in one batch.

## 2026-12-19 · cf-doredis and the optional Redis bridge

- Renamed the repository and package to [cf-doredis](https://github.com/capaj/cf-doredis). Preserved the upstream MIT notice and attribution. No registry release or Cloudflare deployment was made. Keep an existing owner Worker name, class, migration history and object name when upgrading.
- The [example](examples/worker.ts) uses the package root and a trusted binding. [RedisDO](src/do.ts) and its [executor](src/executor.ts) retain 119 commands including collections, TTLs, rate limits, cache fills, pipelines and atomic batches. The [binding SDK](sdk/index.ts) exchanges validated byte arrays and native replies over the request-scoped target. Upgrade both ends together. The embedded example excludes RESP framing, socket state, the router, Lua and tiering.
- The [bridge](wrangler.bridge.jsonc) opts into 137 command names, hibernating WebSockets, authenticated REST, WATCH and Pub/Sub. Its network client is a separate import. Old headers, secrets and the original WebSocket subprotocol still work. [Local debugging](shim/README.md) starts a loopback-only Wrangler instance using the app's config and one database-scoped temporary token. Stop the app before using the same local state. The TCP port has no authentication. Deployed binding-only objects have no remote debugging endpoint.
- [Local benchmark](bench/binding.ts) against the previous commit dc77af9 on Bun 1.5.0. The same minified app went from 46,653 to 28,306 bytes gzipped, a 39% reduction. [GET timings](TECHNICAL.md#embedded-rpc-sessions) were close at millisecond resolution. No production speed or billing inference. The repository retains optional code and tests. The reduction applies to the deployed embedded bundle.
- Passed TypeScript, 736 tests, local workerd integration including Lua, Redis 7.4.11 differential checks via the TCP bridge (33 exact and 20,246 seeded comparisons with zero divergences) and generated benchmark summary checks. [Binding integration](test/embedded-workerd.ts) verifies collections, an 8 MB round trip, 1,024-command pipeline, excluded modules and SQLite state across switching to the local bridge and back. Wrangler dry runs passed for the class alone, example and bridge. A separate local consumer installed a packed tarball, bundled the example and got PONG from redis-cli via the installed command.
- Next deployment work would measure the new RPC format using a bounded deployed benchmark, including memory at large payloads and active session duration. Historical remote measurements predate this split. Keep the optional bridge restricted to trusted callers.

## 2026-12-19 · npm packaging and Worker initialization

- [Installation](README.md#install-in-an-existing-worker) now uses `npx cf-doredis init` in an existing Wrangler project. The [initializer](cli/init.ts) registers a local SQLite-backed `RedisDO` and adds its class re-export to the Worker. It preserves the handler, comments, other bindings and migrations. An existing local binding name is reused, otherwise the default is `REDIS`. The CLI accepts `--dry-run`, `--config`, `--binding` and `--env`. Run `npx wrangler types` to refresh generated application types.
- [Configuration handling](cli/config.ts) covers JSONC, JSON and TOML, including named environments. New projects use [Wrangler exports](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/). Projects with migrations retain that format. Conflicting bindings, classes, storage or migration history fail before writing. The CLI requires a source entrypoint and leaves dependency files alone. Generated entrypoints and custom build systems may require manual registration.
- The [package build](scripts/build.ts) emits native ESM with explicit relative extensions and declarations for all five public entrypoints. The Node CLI bundles three development-only parsers and ships their licenses. The Worker has no npm runtime dependencies. The optional TCP bridge still needs Bun. The package now allows publication and rebuilds on `npm pack`.
- Fixed the generated Worker type failure by supplying the decoder's explicit default options and referencing the disposable library from the client declaration. [Consumer test](test/package.ts) runs `npm pack`, installs the tarball offline with install scripts disabled, exercises the actual CLI and verifies a second run makes no edits. A fresh Worker compiled against Wrangler-generated types with strict TypeScript and the ES2022 library, without Bun ambient types or skipLibCheck. Local workerd returned 1 and 2 for consecutive increments. The installed bridge then read 2 from the same SQLite database.
- Passed frozen install, both TypeScript projects, 747 tests, local integration including Lua and the optional bridge, and Redis 7.4.11 differential checks with 33 exact and 20,246 seeded comparisons with zero divergences. `npm publish --dry-run --access public` succeeded for cf-doredis 0.3.0 with 103 files and 136.7 kB compressed. The dry run verifies packaging. It does not reserve the npm name or confirm registry permission to release. Use `bun run test:package` to repeat the isolated consumer check before publishing.

## 2026-12-19 · Database lifetime

- Added [a lifecycle explanation](README.md#how-long-does-the-database-live) to the quickstart. It follows the visits counter across requests, idle time and a code deploy. Checked Cloudflare's lifecycle and namespace documentation and ran `bun test/embedded-workerd.ts` to verify local SQLite persistence across restarts. No runtime changes.

## 2026-12-19 · Durable Object placement

- Added [a placement guide](README.md#where-does-the-database-run) covering first access, colocation, cross-region latency and independent databases. Linked the existing Frankfurt placement tests and verified Cloudflare's placement rules. The `weur` hint in the quickstart passed strict TypeScript checks with Cloudflare Worker types. No runtime or deployment changes.

## 2026-12-19 · Backups and recovery

- Added [backup guidance](README.md#do-i-need-backups) for caches, rate limits and data that needs an independent copy. Verified the recovery window against Cloudflare's documentation and the export flags against the installed CLI. No database was exported or restored.

## 2026-12-19 · Open-source verification

- Verified the benchmark revision pins, the embedded Worker and the optional bridge. The current checkout passed TypeScript, 735 tests across 24 files, local workerd integration, the installed package check and the binding benchmark. Regenerated the Worker, regional and D1 summaries in check mode. No live benchmarks or deployments were needed.

## 2026-12-19 · GitHub prerelease

- Added [motivation](README.md#why-cf-doredis), a direct installation command for the GitHub package and [benchmarks](README.md#benchmarks). Checked both tables against the stored measurements. The deployed regional timings use the earlier fetch binding. The current RPC timings come from a separate local workerd run with Bun 1.5.0. The native operation counters matched the deployed cache and rate-limit samples.
- For the next release, update the version in the install URL and local package example, run `bun run test:package`, then attach the output of `npm pack` to the matching GitHub release. The registry and GitHub release are independent.

## 2026-12-19 · Deployed RPC comparison with Upstash

- Reran the [Ashburn and Frankfurt benchmark](bench/duel/README.md) with the SDK and database from `v0.3.0` (`d6c5dc4`). Both clients now perform the three dependent GETs in ordinary SDK calls. The cf-doredis client uses one RPC session per handler. The harness verifies opening and batch counts and checks both clients' automatic pipelines.
- Recorded each Worker's execution header, plus two location probes from the Worker and Durable Object and the Upstash serving, primary and member regions before and after timing. We chose the first matching objects before starting. All 4,096 pairs passed validation across 3,584 invocations. Setup probes and propagation checks were outside the timed runs.
- With [both databases in Virginia](bench/duel/results.md), first GET medians from Frankfurt were 97 ms each. With [a Frankfurt object](bench/duel/regional.md), the first GET took 7 ms versus 97 ms for Upstash in Virginia. These regional objects are independent. An Upstash replica in Europe remains untested.
- In both Ashburn runs, cf-doredis took 2 ms median for the second GET versus 5 ms for Upstash. Three dependent reads took 10–12 ms versus 16 ms. Upstash had lower medians for the pipeline and SET EX. This small, warm dataset leaves cold starts and sustained throughput open.
- Verified TypeScript, 739 tests, both generated reports, both main README tables and the existing D1 and six-location reports. Removed all three 48-key datasets from both providers, confirmed Upstash DBSIZE was zero and verified deletion of the test Worker and namespace. Discarded the local credentials. The disposable Upstash database expires automatically. Earlier fetch measurements remain in the [v0.3.0 archive](https://github.com/capaj/cf-doredis/tree/v0.3.0/bench/duel).

## 2026-12-19 · Write confirmation and background cache fills

- Ran [two 70-round probes](bench/writes/README.md) with the Worker and SQLite object both in Ashburn. The v0.3.0 engine measured 30 ms median for both raw SQL and SET EX. A diagnostic update spent 25 ms inside storage sync. The second run measured 26 ms for raw SQL, 27 ms for SET EX and 21 ms for the diagnostic sync wait. The control changed between runs, so there is no evidence of a faster single durable write from the patch.
- Kept confirmed writes as the default. When an existing string keeps its exact expiry, the new value-only update avoids index maintenance and skips byte-identical replacements. Deployed SQL rows written fell from two to one for SET KEEPTTL and from one to zero for repeated identical plain SET. SET EX with a new deadline still wrote two rows. Neither run scheduled alarms during timing.
- Eight expiring writes in the second run took 186 ms median sequentially and 28 ms together with automatic batching or MULTI. For [replaceable cache fills](sdk/README.md#background-cache-fills), measured 159 ms median HTTP response time waiting for the SET versus 130 ms with the calling Worker's waitUntil. All 64 pairs read back successfully. Completion after cancellation or failure is not guaranteed. Continue awaiting rate-limit decisions and authoritative state changes.
- Verified TypeScript, 745 tests, the installed package, local workerd integration, both storage layouts, and 20,246 differential commands plus 33 edge checks against Redis 7.4.11. The benchmark report reproduces from the committed observations. Removed the temporary Worker, verified its namespace was gone and discarded credentials. No release was published.

## 2026-12-20 · Unconfirmed DO KV rate limiting

- Built a [fixed-window prototype and controlled benchmark](bench/limiter/README.md) using the existing SQLite-backed class. It reads through synchronous `storage.kv.get` and submits `storage.put` with `allowUnconfirmed` before yielding. Production `rateLimit()` and the SDK remain unchanged.
- In 64 rounds with both Worker and object in Ashburn, confirmed SQL and KV took 14 ms median to admit a request. Unconfirmed KV took 5 ms, with a further 7 ms median inside a separate sync check. Waiting for sync within the decision or combining the admission with a confirmed SQL mutation took 14 ms. Denials took 5 ms on both paths.
- Eight bursts of 32 calls each admitted eight, denied 24 and persisted the correct final count. A local simulation shows how a lost pending write can grant the last slot twice. No remote failures were induced. Treat this as a soft throttle only. Any production option would need a separate keyspace contract and bounded cleanup for inactive counters.
- Verified TypeScript, 749 tests, local workerd behavior and the report against [raw observations](bench/results/limiter.json). Verified deletion of the temporary Worker and namespace and removed local credentials.

## 2026-12-20 · Default fast rate limits

- Changed `rateLimit()` to allow early acknowledgement for soft throttling. Pass `strict: true` on every call for hard quotas. Binding RPC, sessions, the SDK and the optional bridge share the same command and keyspace. The wire form accepts a trailing `STRICT`. Ordinary writes, transactions and cache fills still require confirmation.
- The [limiter](src/fast-strings.ts) uses the existing SQLite-backed object's KV API and a sorted deadline marker. New windows submit both entries together before yielding. An accepted increment updates one key and a denial writes nothing. The shared alarm reclaims up to 128 SQL keys or markers at a time. Recovery checks both deadline indexes. A delayed marker cannot delete a newer window.
- Existing SQL counters retain their usage and reset time. A busy key can switch to KV at renewal even before the old SQL row is swept. Redis string edits move the counter back into SQL atomically. Keys over 1,500 bytes, MULTI, registered watchers and competing cache leases retain the transaction path. An unrelated cache load can proceed alongside a fast check.
- The first deployed integration showed that wrapping even an unconfirmed write in `transactionSync()` removed the speedup. The [final run](bench/limiter/README.md) measured the actual SDK in Ashburn with an Ashburn object. Over 64 warm rounds default admissions took 6 ms p50 and 9 ms p95, versus 22 ms p50 and 25 ms p95 for strict. The separate follow-up sync took another 14 ms median inside the object for default admissions. Eight bursts each admitted exactly eight of 32 requests. Both temporary benchmark Workers and namespaces were deleted and local credentials removed.
- TypeScript, 757 tests, local workerd integration, package installation and 20,246 differential comparisons with Redis 7.4.11 passed. The [local probe](bench/native.ts) verifies KV and SQL operation counts, mixed modes, binary keys, WATCH, transaction rollback, SCAN and FLUSHDB. The embedded test switches from the binding to a local Redis connection across process restarts.
- Open questions include loss frequency under real storage failure and sustained throughput. A simulated failure demonstrates how a pending grant can be issued again. Counts of KV operations are separate from SQLite cursor metrics. This change targets latency and makes no claim of lower write charges. Document the new default when publishing the next package.

## 2026-12-20 · Default fast cache fills

- Both ready values and loaders now use fast `getOrSet()` fills by default. Pass `strict: true` to wait for confirmation. A strict hit on a fast entry synchronizes pending writes without changing the value or deadline. Loaders should be safe to repeat because an acknowledged fast fill can be lost before confirmation. The [SDK guide](sdk/README.md#native-rate-limits-and-cache-fills) covers the API and wire changes.
- The [shared KV implementation](src/fast-strings.ts) preserves the existing counter format and keeps cache entries visible to ordinary Redis commands. New expiring fills submit the value and deadline marker together. Persistent fills need one KV entry and no alarm. MULTI, registered WATCH clients, keys over 1,500 bytes and replacements of expired SQL rows still use confirmed transactions. Regular Redis writes retain their previous durability.
- In the [deployed benchmark](bench/limiter/cache.md) both Worker and object ran in Ashburn. Across 64 warm rounds with 1 KiB values, median ready-value misses took 6 ms by default and 13 ms in strict mode. Loader misses took 8 and 15 ms with no origin I/O. Both hit paths took 5 ms. An independent verification RPC waited another 6 ms median inside storage sync on fast misses. It checked the bytes and deadline after every trial. Deleted the temporary Worker and namespace and discarded local credentials.
- TypeScript, 764 tests, local workerd integration, package installation and 20,246 differential comparisons with Redis 7.4.11 passed. Sixteen simultaneous misses ran one loader. The next 16 hits made no writes. Verified a binary 8 MB round trip and a confirmed, non-expiring cache entry across a local process restart.
- The benchmark covers one warm placement. Failure frequency, sustained throughput and actual billed KV row counts remain open. Large cache entries can make full keyspace scans expensive. No package was published. Include both fast defaults and the strict opt-in in the next release notes.

## 2026-12-20 · Default fast SET and INCR

- Standalone `set()` and `incr()` now allow early acknowledgement on the binding and bridge. Opt in to confirmation with `strict: true` or trailing `STRICT` on the wire. See the [API guide](sdk/README.md#set-and-incr). Use strict mode consistently when losing an update or issuing the same counter value twice would matter. Other Redis commands, MULTI, registered WATCH clients and Lua retain confirmed writes.
- [Fast strings](src/fast-strings.ts) share one keyspace with SQL strings, cache entries and limits. A default mutation moves an existing SQL string to KV in a confirmed transaction. A strict mutation on KV updates it in place. Keys over 1,500 bytes use SQL. GET probes KV first when active. Signed 64-bit increments, conditional SET, GET, KEEPTTL and binary values retain Redis behavior.
- TTL reads remain millisecond-precise. New byte strings can share the same marker for successive deadlines in the same cleanup second. A refresh into another second puts the value and new marker and deletes the old marker before yielding. This costs up to three KV key mutations. Verified exact-marker compatibility with entries from before the change.
- The [deployed benchmark](bench/limiter/strings.md) ran in Ashburn with an Ashburn object. In 64 warm rounds default SET, SET EX and INCR took 6, 5 and 6 ms median respectively. All three strict medians were 19 ms. The separate sync check took 12 ms median after a fast reply. Eight bursts of 32 clients on fresh counters each produced 1 through 32 and a confirmed count of 32. Removed the temporary Worker, verified namespace deletion and removed local credentials.
- [Local storage measurements](bench/results/strings-storage-local.json) show 1 KiB values cost about three times the space in KV as in integer SQL. Use strict writes from the first insert for that workload when capacity matters. This is a local page-growth observation. Deployed capacity, billed KV rows, sustained load and failure frequency remain unmeasured for the new path.
- TypeScript, 774 tests, local workerd integration, the installed package, 34 optimized benchmark cases, both SQL layouts plus KV, and 20,246 differential comparisons with Redis 7.4.11 plus 33 edge checks passed. The package is still at 0.3.0. Include all four fast defaults and the upgrade warning in the next release.

## 2026-12-20 · Compact fast storage around 1 KiB

- [FastStrings](src/fast-strings.ts) packs up to four new 928–1,088 byte strings with keys up to 64 bytes into one KV record. Separate logical keys, per-key deadlines and the existing unconfirmed/strict behavior are preserved. Recovery uses a reverse prefix lookup. There is no directory write, compression, rewrite of old data or background task. See the [routing and downgrade notes](TECHNICAL.md#write-acknowledgement).
- [Deployed storage experiment](bench/limiter/strings.md#deployed-1-kib-storage) against 8c3dc98 with fresh SQLite-backed objects and 1,024 values of 1 KiB. Fast SET growth fell from 4.56 to 1.47 MiB (−67.8%). Fast getOrSet with a 15-minute TTL fell from 4.68 to 1.56 MiB (−66.7%). Strict integer SQL stayed at 1.52 MiB. Both engines submitted one KV data write per plain insert and overwrite, one additional marker per TTL fill and zero writes per GET. [Cloudflare's Atlanta row counters](bench/results/packing-rows.json) reported 2,064 writes including 16 for setup, matching exactly 2,048 plain SET mutations. Delayed telemetry left other objects unverified. Use `bun bench/analytics.ts <from> <to> --rows` for per-object checks.
- Insert probes increased from 1.00 to 2.59 per key. GET averaged 1.00 warm and 3.21 with a fresh reader. The latter resets in-memory state on the same live object. Local workerd with 4,096 shuffled keys used 1.42× the payload and 1.02 probes per warm GET. A large miss-heavy database may incur additional lookup cost. Group occupancy after long-running churn, full-database capacity and billed rows still need measurement.
- The [new colocated Ashburn cache run](bench/limiter/cache.md) reported 9 ms median for a ready value and 12 ms for a loader, compared with 22 and 26 ms in strict mode. Hits took 8 ms in either mode. A separate sync RPC after the fast miss waited another 11–12 ms median. Verified deletion of the temporary Worker and namespace and discarded local credentials.
- TypeScript, 782 tests, local workerd integration, package installation, both storage layouts, 34 optimized benchmark cases and Redis 7.4.11 differential checks (20,246 comparisons and 33 edge checks) passed. The binding test concurrently updates packed members and verifies 128 binary values, SCAN and DBSIZE across a process restart. A separate seeded in-memory check verified 20,000 mixed edits across pack boundaries and 53 fresh-reader scans.
- No package release. Existing individual records remain individual on overwrite. Growth beyond 1,088 bytes can cost an extra data mutation. Older versions cannot see packed keys. Include the downgrade restriction and fast acknowledgement tradeoff in the next release notes.

## 2026-12-20 · Guides for choosing a database

- Linked [Upstash Redis](docs/vs-upstash.md) and [Radish](docs/vs-radish.md) comparisons from the README. The Upstash guide uses published prices and the paired v0.3.0 measurements. Recheck prices and write durability when updating the comparison.
- Run `bun bench/duel/chart.ts` to regenerate the [latency chart](assets/ashburn-latency.svg) from the Ashburn samples. The benchmark tests check the chart and its link in the Upstash guide.
- Repeated the local expiry check against Radish `98768e8` and the cf-doredis bridge at `917daa8`. With a pending TTL, 1,024 GETs scheduled 1,024 alarms upstream when sent individually and 64 in groups of 16. The bridge scheduled zero in both fast and strict mode. Both guides' examples passed strict TypeScript checks and ran on local workerd with a freshly packed client.

## 2026-12-20 · Fast writes versus Upstash in Ashburn

- Reran the [paired benchmark](bench/duel/fast.md) with the engine and SDK at `b80cd23`. Worker and object both reported IAD, and Upstash reported `us-east-1`. All 1,024 pairs validated across 896 invocations. The benchmark object's fast write count increased from 49 to 177 for 128 timed SETs. With expiry, the median and p95 reply times were 7 and 11 ms for cf-doredis versus 6 and 14 ms for Upstash.
- The [graph](assets/ashburn-latency.svg) now uses the [fast run](bench/results/duel-fast-us-east-1.json) exclusively. Run `bun bench/duel/summary.ts --write --fast` and `bun bench/duel/chart.ts` to regenerate. The two-region results remain historical v0.3.0 measurements. Different deployments prevent attributing the entire change to fast writes. Frankfurt was not rerun.
- TypeScript and 784 tests passed. Both providers deleted 48 keys. Upstash DBSIZE returned zero. The unclaimed test database expires automatically. Confirmed removal of the temporary Worker and namespace and discarded local credentials.

## 2026-12-20 · First GET and RPC preconnection

- Added [`preconnect: true`](sdk/README.md#opening-a-session-early) to the embedded client on `main`. It opens the same request-scoped session during construction and sends no Redis commands by itself. Lazy opening remains the default. An unused preconnection can consume a billed request and duration. No package release.
- [Ashburn tests](bench/duel/first.md) paired 1,408 calls with Upstash in Northern Virginia across two runs. First GET was 7 ms median via the SDK, a combined opening, direct RPC and stub fetch. The storage-free echo took 6 ms. Kept the session transport. In the second run, immediate first GET measured 6 ms with either opening strategy versus 5 ms for Upstash.
- With a simulated 5 ms wait before GET, total medians were 11 ms by default, 7 ms with preconnection and 10 ms for Upstash. With a 10 ms wait the corresponding totals were 16, 12 and 15 ms. The advantage requires independent work. Real handler performance, other locations and cold starts remain unverified. Run `bun bench/duel/first.ts` to reproduce the tables.
- TypeScript, 789 tests, local workerd integration, package installation and the benchmark Worker dry run passed. Both providers acknowledged deletion of 48 test keys. Upstash DBSIZE returned zero. The unclaimed database expires automatically. Confirmed deletion of the Worker and its namespace and removed local credentials.

## 2026-12-20 · cf-doredis 0.4.0

- Prepared the first [npm release](https://www.npmjs.com/package/cf-doredis/v/0.4.0) and [GitHub release](https://github.com/capaj/cf-doredis/releases/tag/v0.4.0). The [quickstart](README.md#install-in-an-existing-worker) uses `npm install cf-doredis`. Preconnection stays opt-in. The SDK and bridge default to fast SET, INCR, rate limits and cache fills. Use strict mode for confirmed writes. Older versions cannot see packed keys.
- Frozen install, strict TypeScript, 789 tests, local Worker integration and the packed consumer test passed. The CLI and bridge both reported 0.4.0. Redis 7.4.11 differential tests passed 20,246 seeded comparisons and 33 edge checks. The release archive also passed a clean install, init, Wrangler types, dry run and two local increments with the default lazy client.

## 2026-12-21 · Read cost comparison

- Replaced the table in the [Upstash guide](docs/vs-upstash.md#what-10-million-reads-could-cost) with a [monthly cost chart](assets/monthly-read-cost.svg). The chart uses the guide's 20 December estimates. Update the labels, bar lengths and text together when prices change.

## 2026-12-25 · Expiring writes without waiting for cleanup

- An older chart showed 27 ms for SET with expiry. That was 0.3.0 waiting for storage confirmation. Fast mode removed the wait in 0.4.0. Setting an expiry adds no measurable time: in one Ashburn run, SET with and without it both took 7 ms median, and moving the alarm on every SET made no measurable difference. An RPC call that touches no storage takes 6 ms, so the connection accounts for nearly all of the rest.
- `setex()` and `psetex()` still waited for confirmation. They now share the fast path with `set()` and accept `strict: true`. This changes their default durability to match `set()`.
- The cleanup alarm held every reply from the object while its deletions were confirmed. It now deletes KV entries without holding replies and awaits durability itself. See the [scheduler invariants](TECHNICAL.md#scheduler-invariants). Expired SQL rows still hold replies, because `sql.exec()` has no unconfirmed option.

Deployed on Cloudflare, with the Worker, objects and Upstash in Northern Virginia. Times are p50 / p95 / p99 in ms.

| Test | cf-doredis | Upstash | Samples each |
| --- | ---: | ---: | ---: |
| `setex()`, first command, before | 24 / 37 / 41 | 6 / 11 / 19 | 64 |
| `setex()`, first command, after | 6 / 9 / 10 | 5 / 23 / 67 | 128 |
| SET with expiry, first command | 6 / 11 / 17 | 6 / 18 / 49 | 128 |
| SET with expiry after a GET in the same request | 2 / 4 / 5 | 6 / 11 / 15 | 128 |
| Separate `expire()`, 0.4.0 | 10 / 12 / 13 | 5 / 7 / 10 | 128 |
| Next `set()` after `expire()`, 0.4.0 | 10 / 13 / 13 | 5 / 8 / 9 | 128 |

Upstash won 74 of the 128 pairs for SET as the first command, by 2 ms at the median. Its tail varied between runs, with p95 from 9 to 18 ms. Do not read the p95 gap as a stable advantage.

| Reads around a cleanup of 20 keys | p50 / p95 / p99 | Slower than 10 ms |
| --- | ---: | ---: |
| No cleanup | 2 / 4 / 5 | 0.0% |
| New cleanup | 2 / 4 / 5 | 0.0% |
| New cleanup inside `transactionSync()` | 2 / 16 / 20 | 14.2% |
| New cleanup, Cloudflare clears the alarm | 2 / 13 / 16 | 7.7% |

- The cleanup variants ran interleaved on four objects, with 32 bursts and 1,056 reads each. A burst read one key every 2 ms or so, from 6 ms before the expiry second to 60 ms after it. 0.4.0 measured 2 / 14 / 18 ms in a separate run. The delay lasted one confirmation for each batch of up to 128 expired keys. A steady load of 800 SETs with a 2 second expiry showed no clear difference overall.
- The temporary harness and raw samples are not in the repository. These are warm objects in one location. Lost cleanups and retries were tested with simulated failures, without a forced host outage.
- `expire()` moved a fast value to SQL and the next default write moved it back, both confirmed. Fixed in the [next entry](#2026-12-25--expiry-changes-without-waiting).
- Rejected by the project owner: a prototype kept one RPC session open per isolate and ran later requests through it. SET with expiry took 4 / 9 / 15 ms versus 6 / 8 / 18 for Upstash over 128 pairs. If the request that owns the session dies, the other requests' commands have an unknown result. The object also stays awake while the session is idle.
- The workerd test now waits for a real alarm and checks that nothing is left after a restart. Deleted the temporary Worker, confirmed its namespace was gone and removed local credentials. The disposable Upstash database expires automatically. Released in [0.5.0](#2026-12-25--cf-doredis-050).

## 2026-12-25 · Expiry changes without waiting

- The project owner chose fast mode as the default for EXPIRE, PEXPIRE, EXPIREAT, PEXPIREAT, PERSIST and GETEX on strings in KV. These commands now edit the deadline in place, so they no longer move a value between KV and SQL. `strict: true` or a trailing `STRICT` waits for confirmation. See [write acknowledgement](TECHNICAL.md#write-acknowledgement).
- TTL and PTTL skip the transaction for the same strings and for missing keys. Before that, `ttl()` right after a fast `set()` took 15 ms median because the empty transaction waited for the pending write.
- Strings in SQL, hashes, lists, sets and sorted sets still wait for confirmation. One `multi()` with `hset()` and `expire()` waits once. Two separate calls wait twice.
- A failure before confirmation leaves the previous deadline, or none.

Deployed on Cloudflare with the Worker, objects and Upstash in Northern Virginia. 0.4.0, the new build and Upstash ran in rotating order inside each request. Each cell shows p50 / p95 / p99 in ms from 128 samples on four pairs of objects, with 256 B values and no failures.

| Step | 0.4.0 | New | Upstash |
| --- | ---: | ---: | ---: |
| `expire()` after `set()` | 23 / 27 / 29 | 3 / 4 / 5 | 5 / 9 / 12 |
| Next `set()` with expiry | 23 / 27 / 30 | 2 / 4 / 6 | 5 / 9 / 12 |
| `expire()` after `incr()` | 23 / 26 / 28 | 3 / 5 / 9 | 5 / 10 / 13 |
| Next `incr()` | 23 / 26 / 34 | 2 / 5 / 8 | 5 / 9 / 14 |
| `getex()` with a new expiry | 23 / 28 / 32 | 3 / 5 / 8 | 5 / 9 / 11 |
| `ttl()` after `expire()` | 3 / 17 / 21 | 2 / 4 / 6 | 6 / 11 / 13 |
| `expire()` on a missing key | 3 / 23 / 25 | 2 / 4 / 6 | 5 / 7 / 8 |
| `exists()` after the fast calls | 2 / 6 / 21 | 13 / 18 / 20 | 6 / 9 / 12 |
| `expire()` on a hash | 22 / 25 / 29 | 21 / 24 / 25 | 5 / 8 / 11 |
| `hset()` and `expire()` in one `multi()` | 23 / 27 / 28 | 22 / 26 / 27 | 6 / 7 / 8 |
| `set()` as the first command | 7 / 16 / 51 | 7 / 10 / 15 | 5 / 8 / 42 |

- The new `expire()` after `set()` beat Upstash in 126 of 128 pairs. Upstash still led on the first command of a request. A strict `expire()`, run separately, took 22 / 26 / 28 ms.
- Confirmation time depends on the object. Medians per object ranged from 9 to 24 ms, so 0.4.0's `expire()` took 10 ms in the previous entry and 23 ms here. Compare only interleaved runs.
- The deployed objects counted four KV writes for SET, EXPIRE and another SET, and the same for INCR, EXPIRE and another INCR. 0.4.0 also used three SQL row writes for each sequence.
- **Renewals cost one more write.** Moving a deadline to a different second takes three KV writes: the record, the new cleanup marker and the removal of the old one. Within the same second it takes one. Once 0.4.0 had moved a string to SQL, each renewal took two row writes.
- About 50 read commands, such as EXISTS and HGET, still opened a transaction to clean up expired keys. If a fast write was pending they waited for it and held other replies from that object. That explains the `exists()` row. In 0.4.0 the `expire()` call had already waited. Fixed in 0.5.1 by [reads without waiting](#2026-12-25--reads-without-waiting).
- The random Redis comparison now covers GETEX and all EXPIRE flags. Its new mix exposed a flaw in the test: Redis leaves ZRANGEBYLEX unspecified when scores differ. The 0.4.0 code failed the same way on other seeds. The generator now queries a set with equal scores.
- Sixteen deliberately broken copies of the new code each failed at least one test. The temporary harness and raw samples are not in the repository. Deleted the Worker, confirmed that no namespaces remained and removed local credentials.

## 2026-12-25 · cf-doredis 0.5.0

- Prepared the [npm release](https://www.npmjs.com/package/cf-doredis/v/0.5.0) and [GitHub release](https://github.com/capaj/cf-doredis/releases/tag/v0.5.0) of the two changes above. This is a minor version because `setex()`, `psetex()`, `expire()`, `getex()` and `persist()` now reply before confirmation by default.
- The storage format is unchanged, so a database can move between 0.4.0 and 0.5.0 in either direction. A simulation restarted its databases 30,000 times on a random mix of both versions and ran 345,359 commands. Every reply matched databases that only used 0.5.0, and a cleanup alarm was always set in time.
- Frozen install, strict TypeScript, 802 tests, local workerd integration, the Lua comparison and the packed consumer test passed. Redis 7.4.11 comparisons found no differences over 20,273 commands with the standard seeds and 100,567 with seeds 201 to 220, plus 33 exact checks each. The release archive also passed a clean npm install, init, Wrangler types, strict typecheck, dry run and local requests using the new options.

## 2026-12-25 · Reads without waiting

- All 55 read commands now run without a transaction, and so does a MULTI that only reads. They hide expired keys and leave deletion to the cleanup alarm. See [write acknowledgement](TECHNICAL.md#write-acknowledgement). In 0.5.0 their empty `transactionSync()` waited for a pending fast write and held every other reply from the object. A plain `SELECT` does neither, according to the workerd source.
- Reads can now return a fast write before storage confirms it, as GET already did. If the object fails at that moment, the value can be lost after a caller has seen it.
- Strict writes still never show early. On Cloudflare a second client sent `exists()` during a strict `set()` and `hget()` during an `hset()`, 128 times each. All 256 reads saw the new value and none replied before the write did.
- SINTER, SUNION, SDIFF and SINTERCARD now ignore expired sets themselves. COPY keeps the size of a collection, so reading a copy no longer has to count and save it.

Deployed on Cloudflare with the Worker, objects and Upstash in Northern Virginia. 0.5.0, the new build and Upstash ran in rotating order inside each request. The two builds then swapped databases, so each of the eight objects ran both. Every read directly followed a fast 256 B `set()` with an expiry. Collections held ten items of about 95 B. Each cell shows p50 / p95 / p99 in ms from 256 samples, with no failures.

| Read after a fast `set()` | 0.5.0 | New | Upstash |
| --- | ---: | ---: | ---: |
| `exists()` | 17 / 23 / 25 | 3 / 5 / 6 | 5 / 7 / 15 |
| `type()` | 16 / 21 / 22 | 2 / 4 / 5 | 5 / 7 / 12 |
| `strlen()` | 16 / 22 / 23 | 2 / 4 / 6 | 5 / 7 / 12 |
| `get()` and `exists()` in one `multi()` | 16 / 21 / 23 | 2 / 4 / 8 | 5 / 8 / 12 |
| `hget()` | 17 / 22 / 24 | 2 / 4 / 7 | 5 / 8 / 16 |
| `hgetall()` | 17 / 21 / 23 | 2 / 4 / 6 | 5 / 8 / 13 |
| `lrange()` | 16 / 22 / 23 | 2 / 4 / 6 | 5 / 8 / 9 |
| `smembers()` | 16 / 22 / 23 | 2 / 4 / 5 | 5 / 8 / 9 |
| `zrange()` | 16 / 21 / 23 | 2 / 5 / 6 | 5 / 7 / 9 |
| HSCAN that fits one page | 17 / 22 / 23 | 2 / 4 / 7 | 5 / 7 / 10 |
| All ten | 16 / 22 / 24 | 2 / 4 / 6 | 5 / 7 / 11 |

- The new build beat Upstash in 2,445 of the 2,560 pairs. With no write pending, both builds read in 2 to 3 ms median.
- **Still waits:** SCAN, HSCAN, SSCAN and ZSCAN save their position in SQL when another page follows. Such a `scan()` took 20 ms median in both builds and 7 ms with Upstash, whose p95 was 94 ms. It also holds other replies from the object. An earlier run mixed these scans with the reads above, which raised the p99 of several reads to 16 to 20 ms. Keeping positions in KV would avoid the wait but changes the storage format.
- Confirmation time depends on the object. In the first arrangement the new build's `scan()` looked 7 ms slower, and after the swap 6 ms faster. Swap builds between objects before comparing anything that waits for confirmation.
- The storage format is unchanged. A random comparison ran 27 million command executions with moving time, restarts and late cleanup on 0.5.0, the new build and a database that switched between them at restarts. It found no differences in replies, alarms or stored contents. Expired strings now stay in KV until the alarm, so a strict SET that reuses the key updates it there. 0.5.0 could store it in SQL instead.
- Each of 23 deliberately broken copies failed at least one test. 809 tests, the workerd, native and Lua checks, and the Redis 7.4.11 comparison over 20,273 commands pass. The temporary harness and raw samples are not in the repository. Deleted both Workers, confirmed that no namespaces remained and removed local credentials. Released in [0.5.1](#2026-12-25--cf-doredis-051).

## 2026-12-25 · cf-doredis 0.5.1

- Prepared the [npm release](https://www.npmjs.com/package/cf-doredis/v/0.5.1) and [GitHub release](https://github.com/capaj/cf-doredis/releases/tag/v0.5.1) of [reads without waiting](#2026-12-25--reads-without-waiting). The API and storage format are unchanged, so a database can move between 0.5.0 and 0.5.1 in either direction.
- Frozen install, strict TypeScript, 809 tests, local workerd integration, the Lua comparison and the packed consumer test passed. Redis 7.4.11 comparisons found no differences over 20,273 commands with the standard seeds and 100,567 with seeds 201 to 220, plus 33 exact checks each. The release archive also passed a clean npm install, init, Wrangler types, strict typecheck, dry run and local requests that read right after fast writes.
