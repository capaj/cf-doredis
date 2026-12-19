# Both databases in Northern Virginia

Both clients run in the same deployed Worker. Times include the current cf-doredis RPC client or Upstash REST client. Each cell gives p50 / p95 / p99 in milliseconds by nearest rank. Δ is the median paired difference in milliseconds, cf-doredis minus Upstash. Wins, ties and losses are from cf-doredis’s perspective. See the [method](README.md).

## Worker in Ashburn (IAD)

| Client | Worker execution | Database location |
| --- | --- | --- |
| cf-doredis RPC | Ashburn (IAD) | Ashburn (IAD) · `shared-2` |
| Upstash REST | Ashburn (IAD) | Northern Virginia (`us-east-1`) · serving member and primary |

[896 invocations](../results/duel-us-east-1.json) from 2026-12-19T20:43:16.903Z to 2026-12-19T20:43:52.756Z. 128 pairs per operation. All 1,024 pairs validated.

| Operation | cf-doredis | Upstash | Δ | Wins | Ties | Losses |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First GET · 256 B | 7 / 13 / 17 | 6 / 11 / 14 | 1 | 21 | 19 | 88 |
| Second GET · 256 B | 2 / 5 / 8 | 5 / 10 / 14 | -3 | 119 | 4 | 5 |
| GET · 1 KiB | 7 / 11 / 15 | 5 / 9 / 14 | 1 | 17 | 21 | 90 |
| GET · 4 KiB | 7 / 12 / 15 | 6 / 9 / 17 | 1 | 18 | 18 | 92 |
| Pipeline · 8 × 4 KiB | 8 / 22 / 27 | 6 / 13 / 21 | 3 | 10 | 10 | 108 |
| Automatic pipeline · 8 × 4 KiB | 9 / 22 / 28 | 6 / 13 / 15 | 3 | 9 | 7 | 112 |
| SET EX · 256 B | 27 / 31 / 33 | 6 / 10 / 17 | 21 | 1 | 0 | 127 |
| Three dependent GETs · three SDK calls | 12 / 26 / 30 | 16 / 25 / 43 | -5 | 114 | 5 | 9 |

For both sequential 256 B GETs together, cf-doredis took 9 / 17 / 22 ms and Upstash took 11 / 20 / 26 ms. cf-doredis won 91 of 128 pairs. Each total sums the two measured durations in the same invocation before computing percentiles.

## Worker in Frankfurt (FRA)

| Client | Worker execution | Database location |
| --- | --- | --- |
| cf-doredis RPC | Frankfurt (FRA) | Ashburn (IAD) · `shared-2` |
| Upstash REST | Frankfurt (FRA) | Northern Virginia (`us-east-1`) · serving member and primary |

[896 invocations](../results/duel-eu-central-1.json) from 2026-12-19T20:44:20.438Z to 2026-12-19T20:45:36.575Z. 128 pairs per operation. All 1,024 pairs validated.

| Operation | cf-doredis | Upstash | Δ | Wins | Ties | Losses |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First GET · 256 B | 97 / 112 / 115 | 97 / 125 / 382 | 0 | 56 | 11 | 61 |
| Second GET · 256 B | 93 / 107 / 109 | 97 / 100 / 101 | -4 | 95 | 8 | 25 |
| GET · 1 KiB | 97 / 102 / 111 | 97 / 101 / 103 | 1 | 53 | 10 | 65 |
| GET · 4 KiB | 97 / 104 / 116 | 97 / 105 / 364 | 1 | 51 | 12 | 65 |
| Pipeline · 8 × 4 KiB | 112 / 121 / 129 | 98 / 191 / 506 | 14 | 21 | 0 | 107 |
| Automatic pipeline · 8 × 4 KiB | 111 / 119 / 131 | 98 / 193 / 524 | 14 | 23 | 0 | 105 |
| SET EX · 256 B | 116 / 125 / 132 | 98 / 107 / 421 | 19 | 6 | 0 | 122 |
| Three dependent GETs · three SDK calls | 282 / 296 / 303 | 291 / 315 / 588 | -10 | 94 | 2 | 32 |

For both sequential 256 B GETs together, cf-doredis took 190 / 218 / 222 ms and Upstash took 194 / 220 / 532 ms. cf-doredis won 80 of 128 pairs. Each total sums the two measured durations in the same invocation before computing percentiles.
