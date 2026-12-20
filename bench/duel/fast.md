# Ashburn with fast writes

Both clients ran in the same deployed Worker. We timed cf-doredis RPC in fast mode and Upstash REST. Each cell gives p50 / p95 / p99 in milliseconds by nearest rank. Δ is the median paired difference in milliseconds, cf-doredis minus Upstash. Wins, ties and losses are from cf-doredis’s perspective. See the [method](README.md).

All 128 timed SETs used the default fast path. cf-doredis can acknowledge a write before storage confirms it. These times measure the SDK reply.

## Worker in Ashburn (IAD)

| Client | Worker execution | Database location |
| --- | --- | --- |
| cf-doredis RPC | Ashburn (IAD) | Ashburn (IAD) · `shared-0` |
| Upstash REST | Ashburn (IAD) | Northern Virginia (`us-east-1`) · serving member and primary |

[896 invocations](../results/duel-fast-us-east-1.json) from 2026-12-20T16:36:26.680Z to 2026-12-20T16:37:01.413Z. 128 pairs per operation. All 1,024 pairs validated.

| Operation | cf-doredis | Upstash | Δ | Wins | Ties | Losses |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First GET · 256 B | 7 / 10 / 13 | 6 / 9 / 18 | 1 | 26 | 24 | 78 |
| Second GET · 256 B | 2 / 4 / 5 | 5 / 9 / 14 | -3 | 126 | 2 | 0 |
| GET · 1 KiB | 6 / 11 / 15 | 5 / 16 / 62 | 1 | 21 | 32 | 75 |
| GET · 4 KiB | 7 / 11 / 16 | 5 / 14 / 57 | 1 | 27 | 17 | 84 |
| Pipeline · 8 × 4 KiB | 8 / 12 / 15 | 6 / 18 / 41 | 2 | 13 | 16 | 99 |
| Automatic pipeline · 8 × 4 KiB | 8 / 12 / 14 | 6 / 12 / 19 | 2 | 18 | 19 | 91 |
| SET EX · 256 B | 7 / 11 / 12 | 6 / 14 / 18 | 1 | 19 | 31 | 78 |
| Three dependent GETs · three SDK calls | 11 / 20 / 33 | 15 / 29 / 91 | -5 | 117 | 4 | 7 |

For both sequential 256 B GETs together, cf-doredis took 9 / 14 / 19 ms and Upstash took 11 / 19 / 25 ms. cf-doredis won 93 of 128 pairs. Each total sums the two measured durations in the same invocation before computing percentiles.
