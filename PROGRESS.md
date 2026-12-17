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
