# Region-local cf-doredis objects and one Upstash endpoint

Time inside the calling Worker in milliseconds. Each cell gives p50 / p95 / p99 by nearest rank. Δ is the median paired difference in milliseconds, cf-doredis minus Upstash. Wins, ties and losses are from cf-doredis’s perspective. See the [method](README.md).

## IAD · us-east-1

The Worker and the object both reported IAD before and after timing. Each region used independent data. The Upstash endpoint resolved to US East.

[896 invocations](../results/duel-regional-us-east-1.json) from 2026-12-18T03:11:33.290Z to 2026-12-18T03:12:07.234Z. 128 pairs per operation. All 1024 pairs validated.

| Operation | cf-doredis | Upstash | Δ | Wins | Ties | Losses |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First GET · 256 B | 7 / 11 / 14 | 6 / 15 / 38 | 1 | 28 | 31 | 69 |
| Second GET · 256 B | 3 / 5 / 7 | 5 / 11 / 17 | -2 | 122 | 4 | 2 |
| GET · 1 KiB | 7 / 10 / 18 | 6 / 15 / 21 | 1 | 25 | 28 | 75 |
| GET · 4 KiB | 7 / 12 / 15 | 6 / 13 / 26 | 1 | 29 | 17 | 82 |
| Pipeline · 8 × 4 KiB | 8 / 13 / 19 | 6 / 11 / 66 | 1 | 19 | 24 | 85 |
| SET EX · 256 B | 15 / 18 / 20 | 6 / 13 / 64 | 10 | 5 | 0 | 123 |
| GET · 256 B via RPC vs REST | 7 / 12 / 16 | 6 / 15 / 73 | 1 | 25 | 23 | 80 |
| Three linked GETs · one RPC vs EVAL | 7 / 10 / 11 | 6 / 16 / 53 | 1 | 33 | 26 | 69 |

For both sequential 256 B GETs together, cf-doredis took 10 / 15 / 18 ms and Upstash took 12 / 24 / 43 ms. cf-doredis won 85 of 128 pairs. Each total sums the two measured durations in the same invocation before computing percentiles.

## FRA · eu-central-1

The Worker and the object both reported FRA before and after timing. Each region used independent data. The Upstash endpoint resolved to US East.

[896 invocations](../results/duel-regional-eu-central-1.json) from 2026-12-18T03:13:06.322Z to 2026-12-18T03:13:44.689Z. 128 pairs per operation. All 1024 pairs validated.

| Operation | cf-doredis | Upstash | Δ | Wins | Ties | Losses |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First GET · 256 B | 5 / 7 / 12 | 95 / 101 / 380 | -90 | 128 | 0 | 0 |
| Second GET · 256 B | 2 / 3 / 5 | 95 / 100 / 385 | -93 | 128 | 0 | 0 |
| GET · 1 KiB | 5 / 7 / 8 | 95 / 100 / 444 | -90 | 128 | 0 | 0 |
| GET · 4 KiB | 5 / 7 / 10 | 95 / 99 / 104 | -90 | 128 | 0 | 0 |
| Pipeline · 8 × 4 KiB | 6 / 11 / 13 | 97 / 194 / 488 | -91 | 128 | 0 | 0 |
| SET EX · 256 B | 21 / 23 / 25 | 95 / 111 / 390 | -75 | 128 | 0 | 0 |
| GET · 256 B via RPC vs REST | 5 / 6 / 11 | 95 / 377 / 416 | -91 | 128 | 0 | 0 |
| Three linked GETs · one RPC vs EVAL | 5 / 7 / 9 | 95 / 99 / 132 | -90 | 128 | 0 | 0 |

For both sequential 256 B GETs together, cf-doredis took 8 / 10 / 22 ms and Upstash took 191 / 459 / 487 ms. cf-doredis won 128 of 128 pairs. Each total sums the two measured durations in the same invocation before computing percentiles.
