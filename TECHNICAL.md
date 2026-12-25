# Technical validation · 20 December 2026

**SET and INCR now default to fast acknowledgement.** In [one warm Ashburn deployment](bench/limiter/strings.md) both took 6 ms median by default and 19 ms with confirmation. A fast reply can precede persistence. Local probes counted one KV key write for a new plain SET or INCR. The earlier confirmed SQL version wrote one measured cursor row each on Cloudflare. Reads with a pending TTL scheduled no alarms. Version 0.5.0 extends the default to SETEX, PSETEX and [expiry changes on strings](#write-acknowledgement). Since 0.5.1 reads no longer wait for a pending fast write.

On one European path, four sockets sustained about 2,072 commands/s for 46 seconds with 99% reads of 256 B and eight commands per frame. This is a demonstrated operating point for an earlier build. Production capacity, tail latency under saturation, metering at scale and recovery from service failures remain open.

The [benchmark guide](bench/README.md) describes the environment, limits, commands and evidence files.

The [Ashburn and Frankfurt benchmark](bench/duel/README.md) compares the v0.3.0 embedded RPC client with Upstash REST from deployed Workers. The [local benchmark](#embedded-rpc-sessions) measures the client on workerd. The WebSocket and public REST results below predate the embedded-only default.

## Starting point and audit

[Upstream Radish](https://github.com/Dhravya/radish/tree/98768e8124ca24ec3f76211daa45290392f6eefa) was fetched and pinned at `98768e8`. The MIT notice and upstream source, tests and TCP shim were imported at `f9bd505`. All 624 upstream tests passed before modifications. The website, domain-specific provisioning and unrelated tooling were left upstream. Redis is run as an independent test reference. No Redis server code is linked into this database.

| Area inspected | Consequence | Change |
| --- | --- | --- |
| [Original DO](https://github.com/Dhravya/radish/blob/98768e8124ca24ec3f76211daa45290392f6eefa/src/do.ts) | Every WS message performed a minimum deadline query. Any live expiry caused another billed schedule. Unbounded cleanup could run in one event | Cache the persisted wake time, track earlier deadlines, and collect at most 128 keys per alarm |
| [Schema](src/schema.ts) and [store](src/store.ts) | The split string path touched two tables. A full expiry index, eviction index and 15 tier triggers were installed. Tiering introduced additional fault-in paths | Native schema unifies metadata and string bytes, uses one partial expiry index and installs no tier tables, triggers or access-time maintenance |
| [String operations](src/commands/string.ts) | String replacement, metadata creation and deadline change could be separate writes. Large numeric values exposed precision differences | Use UPSERT for SET, update only the value for existing INCR and retain full signed integer arithmetic. Validate multi-key arguments before changes |
| [Session](bridge/session.ts) | Multi-statement commands could leave a prefix after unexpected SQL errors. An expired WATCH could miss invalidation. Immediate Pub/Sub could reveal a rolled-back EXEC | Use synchronous transactions, preserve watched deadlines, skip common failed conditionals and defer queued publications until commit |
| [RESP](bridge/resp.ts), [types](src/types.ts) and key patterns | Missing bulk terminator validation and unbounded declarations. Some glob arguments underwent lossy UTF-8 conversion. Back-to-back frame handling could combine messages | Validate incoming bounds, keep patterns as bytes, serialize dispatch and frame consumption per socket |
| [Worker](bridge/worker.ts) and [DO](bridge/do.ts) | Application provisioning, R2 and transport concerns were coupled. Authentication and multi-database isolation needed a clear boundary | Use a small native router, WebSocket upgrade or REST entry, and exactly one SQLite object per authorized database name |

The [binding](src/do.ts) exposes 119 [registered commands](src/commands/index.ts), including aliases and three cache and rate-limit extensions. It keeps strings, hashes, lists, sets, sorted sets, keyspace operations, pipelines and atomic batches. The [bridge](bridge/do.ts) adds eight [server and connection commands](bridge/server.ts) and twelve [session commands](bridge/session.ts) with two overlaps, yielding 137 distinct names. Only the bridge implements RESP2/3 negotiation, WATCH and Pub/Sub. A named object always uses database index 0. Server administration, configuration, memory reporting, scan cursors, blocking commands, replication, cluster behavior, eviction and the scripting libraries differ from native Redis.

## Embedded RPC sessions

`Redis.fromBinding(stub)` creates a request-local [SDK channel](sdk/rpc.ts). The first batch calls `RedisDO.openSession()` once by default. [Preconnection](sdk/README.md#opening-a-session-early) starts that same call at client construction. The channel can send a batch through the pending result using [promise pipelining](https://developers.cloudflare.com/workers/runtime-apis/rpc/#promise-pipelining). The returned [RpcTarget](src/do.ts) is bound to the same database. All subsequent operations reuse it until disposal. No client ID, connection state or session table is allocated in SQLite.

The [batch handler](src/rpc.ts) validates structured arrays of byte arguments before dispatch and returns native values, including binary buffers and decimal strings for unsafe integers. It counts argument bytes plus eight bytes per command and argument and retains a RESP2-equivalent reply size limit. [The executor](src/executor.ts) calls the shared synchronous dispatcher, wraps atomic batches in one transaction and flushes expiration scheduling once per batch. This path imports no RESP codec, HTTP handlers, socket sessions or R2 modules. It creates no connection tables. Upgrade both ends of a binding together when switching from RESP-based batches. Only `multi().exec()` provides transactional isolation across several commands. The SDK can send independent batches without awaiting the preceding responses. Each batch has its own reply promise. Closing invalidates pending work and disposes the returned capability. The channel never retries a failed batch.

**Local validation, 19 December 2026.** The [binding benchmark](bench/binding.ts) compares this build with the previous cf-radish commit `dc77af9` on local workerd. Bun 1.5.0 minified the same GET benchmark app to 82,761 bytes (28,306 gzipped), down from 135,309 (46,653 gzipped). This includes the SDK and the database class. The [app integration test](test/embedded-workerd.ts) also checks the import graph, an 8 MB value, collection replies, a 1,024-command pipeline, scoped loopback access and SQLite persistence across switching from the default class to the bridge and back.

| Value | GETs per batch | Batches per run | Previous median, ms per run | Embedded median, ms per run |
| --- | ---: | ---: | ---: | ---: |
| 256 B | 1 | 200 | 7 | 6 |
| 256 B | 16 | 100 | 11 | 10 |
| 4 KiB | 16 | 100 | 14 | 14 |
| 64 KiB | 1 | 100 | 7 | 6 |

Nine warm runs per configuration alternated order on the same host. The interval includes SDK work, RPC, SQLite reads and reply checks. One millisecond is close to the timer resolution. The result supports removing the extra codec and provides no evidence of a deployed latency improvement.

**Deployed 2026-12-19, before the split.** The [mixed SDK case](bench/results/native.json) opened one session and sent nine wire commands in five batches, including the claim and commit of a lazy cache miss. The object counted 18 SQL reads and seven writes. A separate three-step read used one opening, three batches, three SQL reads and zero writes or alarm schedules. With auto-pipelining off, 16 simultaneous increments through one session returned exactly 1 through 16 in submission order. A fourth case called `rateLimit` and `getOrSet` directly on a single returned target. In this earlier test, `rpcSessions` counted openings and `rpcBatches` and `rpcCommands` covered only the binary SDK path. The current counters also include native calls routed through the batch handler.

The [isolated check](bench/results/rpc-sessions.json) validated 512 individual increment replies across 32 separate Worker invocations. [Cloudflare's session pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/#compute-billing) implies 32 request units before allowances for that check. The [namespace query](bench/results/analytics-rpc-sessions.json) returned no samples for the isolated minute, so the billing estimate relies on the documented rule and the observed opening counts. Keeping a session open can incur duration charges. SQL rows, alarm invocations, schedule writes and application costs still apply. See [reproduction steps](bench/README.md#native-rate-limit-and-cache-probe).

## Write acknowledgement

Standalone SET, SETEX, PSETEX and INCR use the [object's KV table](src/fast-strings.ts) by default. The [executor](src/executor.ts) reads the old value synchronously and submits changes before yielding. Cloudflare [commits consecutive puts and deletes atomically](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#automatic-write-coalescing). We await storage backpressure and allow the reply to leave before confirmation. This retains atomic increments on the live object. A machine failure can still roll back an acknowledged update. Never rely on a fast increment for a unique ID.

The [strict option](sdk/README.md#set-and-incr) keeps confirmation for new SQL strings and updates existing KV strings in a confirmed transaction. A strict SET that finds matching bytes and deadline or fails its condition can still need to synchronize an earlier fast write. Default writes that change an existing SQL string move the key to KV in one confirmed transaction. A MULTI that writes, registered WATCH clients and Lua retain the transaction path. Other commands can move a KV string back into SQL, so alternating INCR with INCRBY on a single key can repeatedly pay for conversion.

**Expiry changes.** EXPIRE, PEXPIRE, EXPIREAT, PEXPIREAT, PERSIST and GETEX edit a value where it already lives. On a KV string they rewrite the record, value included, with the new deadline. By default they reply before confirmation and write nothing if the deadline is unchanged. In strict mode, MULTI, Lua or with registered WATCH clients the same edit runs in a confirmed transaction. SQL strings and collections always use a confirmed transaction.

**Reads.** `transactionSync()` holds every reply from the object until earlier fast writes are confirmed, even if it writes nothing. Commands that only read run without it, and so does a MULTI that contains only such commands. They hide expired keys and leave deletion to the cleanup alarm. A read can therefore return a fast write that a failure can still undo. While a confirmed write is pending, Cloudflare holds every reply, so no read shows a strict write early.

Two kinds of read still write to SQL and wait for confirmation:

- SCAN, HSCAN, SSCAN and ZSCAN save their position when another page follows.
- In 0.5.0 and earlier, COPY left out the size of a collection. The first command that needs that size counts the members and saves the result.

GET checks KV first while the object has fast entries. A KV hit avoids a SQL query. SQL hits and misses can require multiple KV probes if the object contains packed strings.

**Packing near 1 KiB.** The [SQLite page boundary](#page-growth-and-schema-tradeoff) also affects the [internal KV table](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). We cannot select its primary key layout. [FastStrings](src/fast-strings.ts) groups up to four new strings of 928–1,088 bytes with keys of at most 64 bytes in one record. They can share an overflow page even with incompressible bytes. In the [deployed test](bench/limiter/strings.md#deployed-1-kib-storage), fast SET used 68% less space and getOrSet with a TTL used 67% less. Sparse groups, different key lengths and deletion patterns can change those ratios.

Each level has twice as many possible records as the previous one, from 16 to 2²². The low bits of the same stable hash used for SQL select one candidate per level. Each record stores the full binary-safe key IDs, bytes and individual deadlines. A miss checks for an existing key at every possible level before using a hole. Filling a group never splits or moves its neighbors. If all 19 candidates are full the new key uses the individual format. Recovery finds the highest level with one reverse prefix lookup, without a persistent directory, background pass or poll.

A 256 KiB array hints at the last successful level. A hit always verifies the full key. Up to 2,032 full groups in the first seven levels can cache their member IDs to skip unnecessary probes. A mutation invalidates the affected group and rollback clears the membership cache. An uncached lookup can read one individual entry and up to 19 groups. The first pass through 1,024 entries with a fresh reader averaged 3.21 KV lookups per GET. A warm pass averaged one. Reading one value can deserialize up to three neighbors per group.

Each ordinary insert or same-size overwrite submits one data key. Updating a member rewrites its group. A smaller value can stay in place. Growing past 1,088 bytes moves the member to an individual key, which can require two data mutations plus any TTL changes. The writes and deletes are submitted together before yielding. Cleanup checks each member's own marker. SCAN resumes by group name and encoded key, so changes to a neighboring entry do not shift the cursor.

Existing individual KV records stay individual on overwrite. Deleting and reinserting makes a key eligible for packing. New code reads both formats. Downgrading a populated database to code without packed-key support can hide data or create duplicate keys. Restore a compatible snapshot or export to a fresh object before downgrading.

An expiring string keeps its exact deadline for reads. The KV marker uses the same rounded second as the alarm. Within that second, changing the deadline only updates the value. Moving to a different second inserts a new marker and removes the old marker alongside the value update. INCR and SET KEEPTTL preserve the marker. Older entries without `gcAt` keep their exact marker until the deadline changes. Expired data stays invisible even if the alarm runs late.

The [Ashburn write probe](bench/writes/README.md) measured a 21 ms median wait inside `storage.sync()` in a 27 ms diagnostic update. Production SQL relies on Cloudflare's [output gate](https://blog.cloudflare.com/sqlite-in-durable-objects/#fast-writes-with-output-gates). Neither `sql.exec()` nor `transactionSync()` exposes the [key-value API's `allowUnconfirmed` option](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). A separate HTTP experiment let the Worker return the origin value before confirmation. See [background cache fills](sdk/README.md#background-cache-fills) for its failure and ordering tradeoffs.

On the confirmed SQL path, when a live string keeps its exact deadline, including no expiry, [the store](src/store.ts) updates only the value. The SQL predicate compares the BLOB against the same bound parameter and skips identical bytes. This keeps the partial expiry index untouched. Redis replies and WATCH invalidation still follow the logical SET. A different deadline takes the existing full upsert path. The tiered store retains its own implementation.

## Native rate limits and cache fills

The [binding](src/do.ts), WebSocket and REST paths execute the same [string commands](src/commands/string.ts) against the same keys. The first accepted request opens a fixed window. Subsequent admissions update only the count. Denials and cache hits perform no mutation. See the [API guide](sdk/README.md#native-rate-limits-and-cache-fills) for units and failure behavior.

**Fast by default.** The [limiter](src/fast-strings.ts) uses the [KV API of the same SQLite-backed object](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#asynchronous-kv-api). The object reads synchronously, validates the requested cost and submits a single atomic `storage.put(entries, {allowUnconfirmed: true})` before yielding. The reply waits for backpressure. A failure before confirmation can roll back recently granted units. In the [Ashburn SDK benchmark](bench/limiter/README.md) the median was 6 ms versus 22 ms with confirmation. Wrapping the same unconfirmed write in `transactionSync()` also took 22 ms.

**Strict mode.** New windows with `strict: true` use the original SQL path. On an existing fast counter a strict admission updates the same KV record with confirmation. A strict denial waits for pending writes via `storage.sync()`. The [executor](src/executor.ts) preserves the normal transaction around MULTI, WATCH bookkeeping, cache leases on the same key, long keys and existing SQL records. A SQL counter created by an older release needs no migration. If a default call renews an expired SQL key before cleanup, one confirmed transaction replaces it with a KV window. Subsequent admissions can take the fast path. Use strict mode consistently for hard quotas.

**Cache fills.** Both ready values and loader commits use a single atomic KV put by default. A fill with a TTL writes the bytes and deadline marker together. A fill without a TTL stores only the bytes and schedules no alarm. A storage failure can lose a fast fill after the caller received the value. With `strict: true`, a miss uses confirmed SQL, and a hit on a fast record waits for [`storage.sync()`](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#sync) without rewriting the value. The SDK sends `STRICT` on both claim and commit because either can find a concurrent fill. See [deployed cache measurements](bench/limiter/cache.md).

**Keyspace and expiry.** All four operations share the original prefix `cf-doredis:limit:v1:` in the object's internal KV storage. Existing counters keep their on-disk representation. Cached strings carry bytes and a nullable deadline. Binary Redis keys up to 1,500 bytes encode to at most 2,000 base64 characters, leaving room for the prefix and a sorted 16-digit deadline in a 2 KiB key. Longer keys use SQL. A read checks the deadline immediately. The existing alarm handles both SQL and KV with one shared batch of up to 128 entries. A marker deletes its entry only when the scheduled cleanup times match, so delayed cleanup cannot erase a later fill or window. Startup checks both indexes for pending expiry. If KV has no deadline markers, it also checks for persistent entries. There is no polling.

The [store](src/store.ts) exposes counters and cache entries as Redis strings. Edits such as APPEND or INCRBY move the value to SQL in the same transaction. SCAN visits SQL keys, individual KV keys and then packed KV keys. DBSIZE, KEYS, RANDOMKEY and INFO can read every KV value internally to check its deadline. Large cache payloads can make these operations expensive. The [local probe](bench/native.ts) tracks KV key reads and writes separately from SQL cursor counters. KV uses the [same SQLite billing](https://developers.cloudflare.com/durable-objects/platform/pricing/#sqlite-storage-backend) but does not expose a SQL cursor. These counts describe the calls and keys involved, without measuring hidden row mutations or the actual bill.

A lazy fill has two short critical sections. First the object checks the key and reserves a miss with a random per-key token. The app supplies the value asynchronously outside the transaction. On commit the object reads the key again, returns a concurrent live value if present and otherwise checks ownership and deadline before inserting. Direct binding callers wait for a notification with a timeout. SDK callers repeat the claim with bounded backoff while busy. A successful fast put invalidates the lease and wakes waiters. Confirmed writes and deletions invalidate pending claims after the enclosing transaction commits. A rollback preserves ownership. A cache hit or rate denial leaves WATCH clean.

The [lease map](src/cache.ts) lives in memory. It has no heartbeat or alarm. Expiry is enforced on access and abandoned records can be reclaimed on demand. A lost lease may require reloading after hibernation, restart or timeout. This design trades exactly-once computation for zero coordination writes. Use loaders safe to run again. A slow binding callback can keep the object active while it waits. For a slow origin, measure duration alongside the extra request costs of an SDK claim and commit.

**Deployed 2026-12-19, before fast mode.** The [earlier Cloudflare probe](bench/results/native.json) used confirmed SQL counters in a fresh integer-layout database. Counts are totals across each row. The first call includes the session's initial WATCH check. A two-minute limiter deadline was scheduled first. Cache TTLs of four minutes shared that earlier wake. See [current local counts](README.md#cache-hits-and-rate-limits) for both modes.

| Binding operation | SQLite rows read | SQLite rows written | Alarm schedules |
| --- | ---: | ---: | ---: |
| Open window | 4 | 2 | 1 |
| Accept in existing window | 2 | 1 | 0 |
| Deny | 1 | 0 | 0 |
| 24 concurrent checks on a fresh key, 7 accepted | 32 | 8 | 0 |
| Insert supplied value with TTL | 3 | 2 | 0 |
| Hit on supplied value | 1 | 0 | 0 |
| 16 concurrent misses, one loader invocation | 34 | 2 | 0 |
| 16 subsequent hits, no loader invocations | 16 | 0 | 0 |

These are request-path counters. A new earliest TTL can require a schedule. Later collection, connection setup, WATCH bookkeeping, object duration and the app's origin work are additional costs. The probe does not establish a monthly bill or a throughput limit. For a typical counter key the accepted count plus one estimates the window's SQL writes before cleanup. For a cache key the number of actual fills matters more than the number of callers.

## Storage and expiration

The SQL path uses `meta(id INTEGER PRIMARY KEY, key BLOB NOT NULL, type TEXT NOT NULL, expire_at INTEGER, card INTEGER, val BLOB)` in fresh databases. The [lookup code](src/meta.ts) uses the integer primary key and compares the full Redis key. The earlier cf-doredis layout uses `key BLOB PRIMARY KEY` with `WITHOUT ROWID`. Only expiring rows enter `meta_expire`. Collection members use separate tables. Sorted sets need a score index in addition to the member key. Aggregate cardinality is maintained or computed on demand. A cardinality lookup can therefore write. Replacing a large collection with a short string can delete many rows. The measured one-row SQL cost applies to simple strings without such cleanup, session spills, WATCH bookkeeping or TTL index changes.

SQLite UPSERT changes a row in place on key conflict. An [INSERT OR REPLACE](https://www.sqlite.org/lang_conflict.html) conflict can delete the prior row and reinsert it. We avoid that semantic dependency even where a cursor reports identical units. Use [cursor counters](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) to measure the actual schema. Deleting one member from an indexed sorted set returned one logical removal and the expected remaining cardinality in the deployed probe. Billed writes also include cardinality maintenance. The Bun fake adapter exposes statement changes only and cannot establish billing.

### Measured storage units per operation before the layout change

All latency and throughput runs below used the previous cf-doredis layout. For current cursor costs see the [new comparison](#page-growth-and-schema-tradeoff). Here R/W are observed cursor totals. S counts `setAlarm` calls separately. The [upstream adapter](bench/results/original.json) and [optimized build](bench/results/optimized.json) ran locally under workerd. [Cloudflare](bench/results/deployed.json) reproduced the optimized operation counts below in the same sequence. Initial schema creation and the session ID are included only in the first row.

| Operation | Original R/W/S | Optimized R/W/S |
| --- | --- | --- |
| New database, WS open and PING | 22 / 42 / 0 | 19 / 24 / 0 |
| First SET | 2 / 4 / 0 | 1 / 1 / 0 |
| Overwrite SET | 4 / 3 / 0 | 1 / 1 / 0 |
| GET hit with a TTL outstanding | 3 / 0 / 1 | 1 / 0 / 0 |
| GET missing before any TTL | 1 / 0 / 0 | 0 / 0 / 0 |
| INCR existing | 6 / 1 / 0 | 2 / 1 / 0 |
| INCR missing | 1 / 4 / 0 | 0 / 1 / 0 |
| First SET PX | 2 / 6 / 1 | 0 / 2 / 1 |
| New SET PX with later deadline | 2 / 6 / 1 | 0 / 2 / 0 |
| Overwrite a later TTL | 5 / 7 / 1 | 1 / 2 / 0 |
| INCR existing with TTL | 6 / 1 / 1 | 2 / 1 / 0 |
| Collect one expired key, another deadline remains | 8 / 2 / 1 | 4 / 1 / 1 |
| ZADD three members | 3 / 11 / 1 | 1 / 7 / 0 |

In the controlled local GET run with one pending TTL, 1,024 single frames caused 1,024 schedules upstream and zero in this fork. Groups of 16 produced 64 and zero. Connection establishment, cold initialization and closing are separate events.

### Scheduler invariants

1. The authoritative expiry is an integer UTC millisecond deadline in SQLite. Dispatch holds a consistent time for an event or transaction. At or after the deadline, reads treat the key as missing without mutating storage. A write that finds the expired value deletes it first. No stale aggregate members can be reused as a new key.
2. On creation, the [scheduler](src/expiry.ts) loads the persisted alarm and earliest SQL or KV deadline under `blockConcurrencyWhile`. It reconciles them on the first regular command or upgrade. It avoids setting a new alarm in the constructor because the object may be waking to [deliver an alarm](https://developers.cloudflare.com/durable-objects/api/alarms/). Missing or later schedules are repaired. A rollback reloads pending deadlines from both indexes.
3. TTL mutations record the earliest requested deadline in memory. At the end of the request or frame, schedule only if the physical wake needs to move earlier or no wake exists. The physical deadline rounds **up** to the next second. A removed or extended TTL can leave one harmless earlier wake, including after FLUSHDB. No periodic task runs. Scheduling failures propagate and retain recovery state. Without another event, an unscheduled key remains logically expired and may still occupy storage.
4. An alarm sweeps up to 128 due SQL keys or KV deadline markers and arms the next indexed deadline if one remains. Due work can be rearmed immediately. Redeliveries are safe because the query rechecks stored deadlines. The cap applies to keys and markers, so a large collection can still exceed an event budget. Collection cleanup needs a separate bound before public access.
5. Cleaning up KV entries does not hold other replies. Their deletions and the next alarm use `allowUnconfirmed`. Opening `transactionSync` makes everything written in that turn wait for confirmation, so the alarm opens it only when SQL rows are due. Those rows still hold replies until their deletion is confirmed. With no deadline left, the handler calls `deleteAlarm()` itself, because otherwise Cloudflare clears the finished alarm with a confirmed write. It then awaits `storage.sync()`, so a failed cleanup fails the alarm and is retried. Reads already hide expired keys, so repeating a lost cleanup is safe.

A [deployed 257-key burst](bench/results/pilot.json) incurred 514 SQL writes and one schedule to admit the keys. Three deliveries removed all 257 with 257 further SQL writes and two schedules. The final database count was zero and the persisted alarm was null. The 518 reads include the final size check. A separate 30-second idle check exercised hibernation with a pending alarm. [Fault-injection tests](test/expiry.test.ts) cover reconstruction, lost or failed schedules, stale wakes and batch continuation. No forced physical host outage was tested.

### Page growth and schema tradeoff

**For 1 KiB values, the new default saved 67% of physical space with one SQL write per ordinary SET.** On 18 December we deployed both cf-doredis layouts to Cloudflare and ran the same [binary WebSocket workload](bench/storage.ts). The ratio below is growth of [sql.databaseSize](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#databasesize) divided by bytes of value data. Each sample started with a fresh object, 61,440 bytes of initial storage and 17-byte keys. The first five used increasing keys. The last permuted the insertion order.

| Value | Keys | [Previous blob layout](bench/results/storage-blob.json) | [Default integer layout](bench/results/storage-integer.json) |
| --- | ---: | ---: | ---: |
| 64 B | 1,024 | 1.69× | 2.06× |
| 256 B | 1,024 | 1.23× | 1.55× |
| 1 KiB | 1,024 | 4.57× | 1.52× |
| 4 KiB | 1,024 | 1.14× | 1.15× |
| 64 KiB | 64 | 1.01× | 1.01× |
| 1 KiB, shuffled | 4,096 | 4.58× | 1.51× |

For the shuffled 4 MiB payload, growth fell from 19,193,856 to 6,340,608 bytes. All 4,096 values were replaced with different same-size bytes, then read back and checked. Neither layout grew during these replacements. Each recorded 4,096 insert writes, 4,096 overwrite writes, 4,096 GET reads, zero GET writes and zero alarm schedules. Inserts recorded 1 versus 8,193 total reads including first-mutation overhead. Overwrites recorded 4,096 versus 8,192 reads.

| Single operation | Blob reads / writes | Integer reads / writes | Alarm schedules in both |
| --- | ---: | ---: | ---: |
| GET hit with a deadline outstanding | 1 / 0 | 1 / 0 | 0 |
| GET miss | 0 / 0 | 1 / 0 | 0 |
| First SET after PING | 1 / 1 | 3 / 1 | 0 |
| SET overwrite | 1 / 1 | 2 / 1 | 0 |
| INCR existing | 2 / 1 | 2 / 1 | 0 |
| SET PX introducing earliest expiry | 0 / 2 | 2 / 2 | 1 |
| Replace later expiry | 1 / 2 | 2 / 2 | 0 |
| Collect one key with another expiry outstanding | 4 / 1 | 5 / 1 | 1 |

**Why the size changed.** [WITHOUT ROWID](https://www.sqlite.org/withoutrowid.html) stores records in an index B-tree. With 4,096 usable bytes, [SQLite's inline payload limits](https://www.sqlite.org/fileformat2.html#b_tree_pages) are 1,002 bytes in an index and 4,061 in a table leaf. A 1 KiB value plus the key and metadata spills into a separate overflow page in the index. Local workerd denied `PRAGMA page_size=8192` with `SQLITE_AUTH`. The [earlier ordinary rowid experiment](bench/results/layout.json) needed a unique key index and charged two writes for fresh SET. The new schema uses the table's integer primary key directly, with no second key index or compression. The partial deadline index remains.

**How keys stay distinct.** FNV-1a over the original bytes selects a range using the high 32 bits of a nonnegative 63-bit row ID. The low 31 bits identify a slot. SQL assembles IDs from two exactly representable integers. The synchronous dispatcher searches the range by primary key, compares full BLOBs and checks beyond deleted slots before reusing a hole. UPSERT checks the key again. A collision can cost additional reads and maliciously selected keys can cause long scans. Keep access restricted and address hash flooding before accepting untrusted input. All writers must use the dispatcher because raw SQL has no unique constraint on the key. SCAN follows primary key order and persists the exact ID as decimal text to avoid JavaScript rounding.

Both [deliberately colliding keys](test/semantics.test.ts) survived replacement, a deletion gap and reuse on Cloudflare. Reading both together cost three rows. A separate 31-second idle check observed a changed object boot ID, a cleared alarm, a successful cursor resume and exact binary data on the surviving key. This checks reconstruction across an observed restart. Physical host failure remains untested.

**Layout choice and capacity.** Existing objects retain their layout without a data rewrite. Set `DOREDIS_META_LAYOUT=blob` before first use for short values if storage or miss traffic dominates. The default consumed 22% more space at 64 B and 25% more at 256 B. Moving data between layouts requires a verified export into a new database. With the shuffled ratio, a [10 GB paid object](https://developers.cloudflare.com/durable-objects/platform/limits/) would fit roughly 6.6 GB of 1 KiB payload versus 2.2 GB previously. This extrapolates from 4 MiB of payload. Reserve headroom for fragmentation, expiry indexes, different key lengths and other tables. Neither a full 10 GB run nor sustained performance with the new layout has been measured.

The legacy split tables and [R2 engine](src/tier/engine.ts) remain available for research through an explicit tiered Store and bucket in tests. No deployed binding enables them. R2 keys need database isolation, migration, crash recovery and quota validation before reactivation. A legacy namespace requires an export and verified restore into a fresh object. There is no in-place converter.

## Transport, durability and isolation

The embedded deployment uses a trusted binding with no database HTTP handler. The optional [bridge router](bridge/worker.ts) accepts a global secret for local testing. The scoped secret map restricts database selection to an exact allowlist. The router validates the database name and rejects conflicting selectors before looking up an object. It strips credentials before forwarding. Disconnect existing clients when rotating tokens. Keep credentials out of URLs and redact WebSocket subprotocols. There's no open TCP socket on a Worker. The loopback [shim](shim/tcp-shim.ts) bridges a Redis client to authenticated WebSockets.

The [bridge DO](bridge/do.ts) accepts sockets using [Cloudflare's Hibernation API](https://developers.cloudflare.com/durable-objects/best-practices/websockets/). An attachment restores protocol, client ID, pending RESP input, MULTI, subscriptions and watch state. Larger snapshots spill to SQLite. Snapshot spill writes, watch rows and the client ID counter are real costs. No timers, periodic sweeps or access-time touches run on ordinary reads. Per-connection delivery is ordered. State is local to the socket, so reconnecting creates a new session. Close/error handling cleans up session rows. Test orphan cleanup after failed close delivery before production use.

The [SDK](sdk/README.md) coalesces calls at a microtask boundary, preserves submission order across explicit and automatic batches, and rejects affected pending work on loss. An ambiguous mutation is never automatically resubmitted. `TransportError.executionUnknown` refers to one transport batch. A split pipeline may already have executed other batches. Keep related atomic work in `multi().exec()`. Exact integer input accepts bigint or decimal strings. Large integer replies are returned as decimal strings. WebSockets support opaque byte arrays. REST supports JSON commands, binary path bodies, base64 results, pipelines and multi-exec. Connection commands need a dedicated socket. A stock `@upstash/redis` 1.41.1 client was tested with retries disabled.

[SQLite transactionSync](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#transactionsync) provides the SQL boundary for commands that can mutate SQL state, including lazy cleanup, and a single synchronous boundary around an EXEC that writes. A queue-time error aborts EXEC. Ordinary command errors are returned as values so successful siblings commit. Unexpected exceptions cause rollback. The session snapshots connection state and stages publications until success. WATCH records absolute deadlines and tracks writes without writing a per-key version for every mutation. Some compound commands conservatively mark all referenced keys dirty, including unchanged sources. This can cause extra aborts. The implementation is a single serial database with no cross-object transaction protocol or global replica reads.

The [optional Lua proof](lua/README.md) embeds the original interpreter compiled to Wasm with a small C bridge. It supports EVAL, EVALSHA, SCRIPT LOAD/EXISTS/FLUSH, KEYS, ARGV, redis.call and redis.pcall. Earlier writes commit when a script returns an ordinary error. The VM has a 100,000-instruction stop, 4 MiB allocation growth budget, 8 MiB linear-memory maximum, explicit key and command restrictions, and no WASI imports. Local workerd and Redis integration verified those semantics, 64 concurrent script increments and enforced limits. The Wasm instruction guard does not cap SQL or host work. Source is cached in SQLite and compiled per invocation. Keep Lua disabled for untrusted callers until independent review and deployment-level quotas.

## Performance evidence

### Local machine

The full [matrix](bench/README.md) completed 424 cases per target, 1,000 commands per case and zero recorded errors across 1,696,000 commands. This includes all requested sizes, ratios and concurrency levels. Probes and fixtures are excluded. The following example uses 256 B GET hits, ten concurrent callers and one connection. Rates are commands per second. Timing of small samples, runtime startup, local proxies, server configuration and memcopies all affect the result.

| Local target | Single | Pipeline of 8 | Auto | Single p50 / p95 / p99 ms |
| --- | ---: | ---: | ---: | --- |
| [Upstream Bun](bench/results/matrix-upstream-bun.csv) | 213,651 | 353,910 | 189,633 | 0.038 / 0.060 / 0.128 |
| [Upstream engine on workerd](bench/results/matrix-original.csv) | 5,659 | 30,186 | 24,186 | 1.74 / 1.94 / 2.32 |
| [Optimized workerd](bench/results/matrix-optimized.csv) | 5,075 | 35,121 | 23,622 | 1.86 / 2.48 / 3.31 |
| [Redis 7.4.11](bench/results/matrix-redis.csv) | 614,683 | 1,415,592 | 439,808 | 0.015 / 0.020 / 0.041 |

The optimized workerd pipeline used 125 frames and automatic batching used 100. Singles used 1,000. The original engine was faster in parts of this sample. The dependable improvement is in billed work. Over all 360,000 mixed point commands, the adapters counted 893,260 vs 360,000 reads and 298,800 vs 99,600 writes. Across 12,000 session commands, schedules fell from 5,630 to zero and SQL writes from 4,200 to 1,200. The repeated expiring SET cases reduced 83,000 SQL writes and 5,630 schedules to 24,000 and one. They do not include eventual reclamation.

The optimized local runtime used about 67.6 CPU seconds over the whole run, with up to 743 MB summed workerd process RSS at case boundaries. The original used 70.3 seconds and up to 771 MB. RSS includes local runtime and proxy overhead. The Redis server used about 1.24 CPU seconds and up to 33 MB with persistence disabled. The Bun reference used about 5.96 seconds and up to 188 MB. These process measures cannot predict isolate memory or billed Cloudflare duration.

### Deployed Cloudflare and Upstash

The bounded tests ran on 17 December 2026 using synthetic traffic, a European client, one temporary Cloudflare Worker and separate new database names. Each timed case used one DO. The health request entered VIE, while namespace analytics show multiple placements including FRA, MXP and VIE. The [main run](bench/results/deployed.json), [capacity and TTL pilot](bench/results/pilot.json) and [controlled run](bench/results/steady.json) used core commit `7d8ec18`. The [Upstash sample](bench/results/upstash.json) used a temporary free endpoint with unknown placement. Upstash writes used SET EX, while the main Cloudflare writes overwrote a persistent key. Treat remote timing as observations of those routes. Neither deployment was a controlled multi-region comparison.

| Route and workload | Clients | Group | Commands | Commands/s | p50 / p95 / p99 ms per group |
| --- | ---: | ---: | ---: | ---: | --- |
| CF WS GET 256 B | 1 | 1 | 80 | 38.7 | 25.68 / 27.08 / 31.49 |
| CF WS SET 256 B | 1 | 1 | 40 | 40.0 | 24.69 / 26.98 / 27.61 |
| CF REST GET 256 B | 1 | 1 | 30 | 27.5 | 35.54 / 43.07 / 43.39 |
| CF WS auto GET | 1 | 16 | 1,280 | 597 | 24.93 / 28.23 / 146.65 |
| CF WS pipeline GET | 1 | 16 | 1,280 | 629 | 25.04 / 28.49 / 29.72 |
| CF WS GET | 6 | 1 | 2,892 | 240 | 24.66 / 27.02 / 30.37 |
| CF WS pipeline GET | 6 | 16 | 45,040 | 3,751 | 25.08 / 28.52 / 38.22 |
| CF WS 99% GET, 4 KiB, 1,024 keys | 4 | 8 | 24,000 | 1,155 | 26.47 / 29.43 / 35.39 |
| CF WS 99% GET, 256 B, one key | 4 | 8 | 96,000 | 2,072 | 14.73 / 19.42 / 28.78 |
| Upstash REST GET 256 B | 1 | 1 | 80 | 8.8 | 113.57 / 114.59 / 117.32 |
| Upstash REST SET EX | 1 | 1 | 40 | 8.8 | 113.93 / 115.45 / 116.78 |
| Upstash REST pipeline GET | 1 | 16 | 1,280 | 139 | 114.45 / 115.46 / 155.72 |
| Upstash REST auto GET | 1 | 16 | 1,280 | 140 | 114.14 / 115.08 / 118.06 |

No timed client error was recorded across 170,642 Cloudflare commands and 2,680 Upstash commands. An earlier Cloudflare setup attempt received a transient 404. One adaptive analytics sample reported a disconnected alarm event, discussed below. The automatic WS p99 spike is the slowest of only 80 groups. Repeat at higher volume before attributing it to a transport. The local matrix used one client with multiple logical callers. The deployed concurrency column counts distinct clients.

**Cold and idle observations.** Creating two new database names and opening a socket took 926 ms through first PING and 424 ms through first SET. These include client connection, routing, possible placement, initialization and first command. The first Upstash SET took 371 ms. Reopening a closed Cloudflare connection and reading took 136 ms. After 30 seconds idle the same socket had a new DO constructor ID, retained its CLIENT ID and queued GET, and returned EXEC in 29.36 ms. The alarm time was unchanged with zero new scheduling calls. This is hibernation evidence for one trial. A new process boot identifier alone cannot identify the precise eviction mechanism.

**Throughput.** During the 46.33-second controlled run the first four complete ten-second intervals delivered 20,400, 21,248, 21,008 and 20,528 commands. Four sockets generated about 259 incoming messages/s and 2,072 commands/s. Six sockets in the shorter pipeline test generated about 234 messages/s. The [20-to-1 ratio](https://developers.cloudflare.com/durable-objects/platform/pricing/) reduces request charges only. A 100M-command 30-day month averages 38.6 commands/s and 1B averages 386. A tenfold peak on the latter would exceed the best observed sample. These short, closed-loop, network-limited tests neither locate saturation nor justify a production SLO. Test bursts with open-loop arrivals, p99 and queue growth over hours before promising throughput.

### Cloudflare telemetry and reconciliation

[Metrics](src/meter.ts) use actual cursor deltas after execution and consumption. The bridge's diagnostic endpoint is opt-in and boot-local. It reports messages, requests, cold identifier, database bytes and scheduled alarm time. It does not write a counter per command. The deployed synchronous JS clock showed zero for many calls. Use [namespace analytics](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/) instead. Windows include setup and cleanup. Active and CPU time come from microseconds, duration from GB-seconds and memory from sampled shared-isolate bytes.

| UTC window | Active s | CPU s | GB-s | Memory p50 / p99 MB | SQL reads / writes |
| --- | ---: | ---: | ---: | ---: | --- |
| [14:03–14:08](bench/results/analytics-main.json) | 4.192 | 2.184 | 0.537 | 2.12 / 40.61 | 51,082 / 279 |
| [14:09–14:12](bench/results/analytics-pilot.json) | 5.214 | 2.905 | 0.667 | 6.05 / 19.79 | 24,114 / 6,611 |
| [14:15–14:17](bench/results/analytics-steady.json) | 9.272 | 7.118 | 1.187 | 29.02 / 29.02 | 96,033 / 989 |

The controlled window's 960 measured writes, 28 setup writes including connections and one cleanup DEL account for all 989. Its pre-delete cursor snapshot had 96,023 reads. The ten additional reads include work outside the timed interval.

Some counts remain unresolved. The pilot periodic total is lower than summing application counts across all objects and cleanup. For example, 24,000 timed reads plus 518 observed GC and size-check reads exceed the aggregate 24,114. The pilot adaptive result includes an alarm with status `clientDisconnected`. The client saw three successful sweeps and no outstanding deadline. The namespace also contained earlier stale alarms. The data cannot isolate the cause. The periodic inbound WebSocket counter was zero despite the controlled application's 12,000 measured incoming frames. Adaptive invocation totals varied across repeated queries. Use direct frame and schedule counts for modeling. Do not equate adaptive counts, summed connection wall time or delayed telemetry with an invoice. No window showed CPU or memory limit errors. The test Worker and its namespace were removed after collection.

## Correctness evidence and next decisions

- **Automated checks.** 679 tests passed across 20 files, plus integrated workerd checks with the stock Upstash client, named database authorization, reconnect, scoped metrics and the alternative Wasm build. [Transport tests](test/sdk.test.ts) drop responses deliberately and check for duplicate increments. [Session tests](test/session.test.ts) cover failed storage, saved partial requests, transactional Pub/Sub and WATCH across reconstruction.
- **Redis reference.** [Ten deterministic seeds](bench/results/differential.json) passed 20,246 generated and final-state comparisons. The [comparator](test/differential.ts) normalizes unordered replies, accepts shape for nondeterministic commands and scan cursors and tolerates clock skew for TTLs. It excludes random destructive SPOP and implementation internals. Another 33 byte-exact checks cover non-UTF-8 keys, all byte values, signed integer overflow, numeric formatting, two-connection WATCH, execution errors and expiration. In the first run, INCRBYFLOAT diverged when adding 0.1 near the signed 64-bit minimum. Defaulting to a 64-bit significand matched this x86-64 Redis build. Other architectures can use binary128. Native floating-point equivalence over every value remains unproved.
- **Concurrency.** Eight deployed sockets returned 128 distinct INCR results and a final value of 128. The optional Lua build passed 64 concurrent increments locally. Run longer randomized schedules with crashes between execution, acknowledgment and attachment restoration before storing critical data.
- **Resource risks.** RPC batches, WebSocket messages and HTTP bodies each allow 8 MiB including framing. RESP allows 8,192 arguments per command and 8,000,000 bytes per argument. String keys and values share 8,388,352 bytes per row. The same budget applies to a serialized session including partial input. Fragmented commands can write session state to SQLite on every fragment. Send a large value in one message where possible. MULTI retains its 1,024-command and 512 KiB limits. Responses have an 8 MiB RESP budget. Some range, aggregate and set operations materialize intermediate data before that check. Slow receivers, fanout, repeated scripts, state spills, many small commands and large collection deletes still need independent CPU, bytes and row limits. A pipeline may have partially executed on rejection. No blanket automatic retry is safe.
