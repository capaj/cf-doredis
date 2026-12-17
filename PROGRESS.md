# Prototype journal

## 2026-12-17 · Import and audit

- Pinned [Dhravya/radish](https://github.com/Dhravya/radish/tree/98768e8124ca24ec3f76211daa45290392f6eefa), MIT © 2024 Dhravya Shah. Commit f9bd505 imports the original src, shim and test trees byte-for-byte. The upstream website and Alchemy provisioning target unrelated domains and are excluded.
- Ran untouched upstream Bun 1.4.4 tests. 624 passed, 159,689 assertions. Read through the router, DO, decoder, dispatchers, keyspace, tier engine, shim, test adapter and review. REVIEW.md predates several upstream fixes. The socket now persists transactions, WATCH and subscriptions via attachments and overflow SQL.
- Confirmed unconditional MIN + setAlarm after every message with a pending TTL. Separate str and meta rows, unconditional expiry and eviction indexes, 15 tier triggers and unconditional tier DDL exist even with no bucket. R2 keys lack database namespacing. No deployment should bind a bucket.
- Other risks include catching storage failures outside EXEC with no rollback, invalid UTF-8 glob collisions in command wrappers, unmatched WATCH semantics for expired keys and failed conditions, unbounded sweep and range responses, and using billed rowsWritten for logical delete counts on indexed tables. Bun fake SQLite reports only statement changes and has no read counter. Measure in workerd before deciding.

Next up are instrumented baselines, native Workers bindings, schema and session changes, SDK/REST, differential and deployed verification and optional Lua.

### Baseline established

Ran `bun run baseline` on local workerd with pinned upstream engine, native adapter replicating its alarm path and opt-in metering. See [raw baseline](bench/results/original.json). 1,024 single GETs with one TTL read 3,072 rows, wrote no SQL rows and scheduled 1,024 alarms. Pipelines of 16 scheduled 64. Fresh SET cost 4 rows, overwrite 3, SET PX 6 plus 1 alarm, changing that TTL 7 plus 1, GC 2 plus the next alarm. No production latency claim.
