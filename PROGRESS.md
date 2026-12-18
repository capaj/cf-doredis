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

- Ran [the deployed head-to-head](bench/duel/README.md) against the current cf-radish engine at `4196e4a`. One application owned its SQLite class and called the binding directly. Seeded the same 48 short-lived fixtures once from Ashburn. Switched the same application to Frankfurt, verified its namespace was unchanged and continued without reseeding. The disposable Upstash endpoint resolved to EC2 us-east-1 ranges. There were no regional copies.
- [Results](bench/duel/results.md) cover 1,792 Worker invocations with 2,048 paired timings, no missing invocations or failed validations. All 16 operation and region combinations had lower Upstash medians. On first 256 B GETs, cf-radish vs Upstash was 14 vs 6 ms in Ashburn and 102 vs 96 ms in Frankfurt. The same-app binding does not establish a general latency advantage. Four cf-radish calls exceeded one second in Frankfurt, concentrated at indices 121–123. Retained all four. Namespace analytics returned no samples. Investigate with per-call telemetry before making claims about location, stalls or tails.
- The [runner](bench/duel/run.ts) has a fixed budget. Verify the tables offline with `bun bench/duel/summary.ts --check`. The two drivers share the same Upstash and native binding clients. TypeScript and 693 tests passed. Both providers acknowledged 48 deletions and Upstash DBSIZE returned zero. Checked removal of the temporary Worker and namespace, then discarded local secrets. The unclaimed Upstash instance expires automatically.
