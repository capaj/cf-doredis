# One cf-doredis object per Worker location

Both clients run in the same deployed Worker. Times include the current cf-doredis RPC client or Upstash REST client. Each cell gives p50 / p95 / p99 in milliseconds by nearest rank. Δ is the median paired difference in milliseconds, cf-doredis minus Upstash. Wins, ties and losses are from cf-doredis’s perspective. See the [method](README.md).

## Worker in Ashburn (IAD)

| Client | Worker execution | Database location |
| --- | --- | --- |
| cf-doredis RPC | Ashburn (IAD) | Ashburn (IAD) · `us-east-1-3` |
| Upstash REST | Ashburn (IAD) | Northern Virginia (`us-east-1`) · serving member and primary |

[896 invocations](../results/duel-regional-us-east-1.json) from 2026-12-19T20:42:29.415Z to 2026-12-19T20:43:04.798Z. 128 pairs per operation. All 1,024 pairs validated.

| Operation | cf-doredis | Upstash | Δ | Wins | Ties | Losses |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First GET · 256 B | 6 / 10 / 16 | 6 / 16 / 22 | 0 | 33 | 37 | 58 |
| Second GET · 256 B | 2 / 4 / 8 | 5 / 10 / 22 | -3 | 126 | 1 | 1 |
| GET · 1 KiB | 6 / 9 / 12 | 5 / 9 / 46 | 1 | 28 | 30 | 70 |
| GET · 4 KiB | 7 / 10 / 11 | 6 / 13 / 50 | 1 | 36 | 27 | 65 |
| Pipeline · 8 × 4 KiB | 8 / 14 / 15 | 6 / 18 / 22 | 1 | 25 | 18 | 85 |
| Automatic pipeline · 8 × 4 KiB | 8 / 16 / 20 | 6 / 19 / 41 | 1 | 23 | 25 | 80 |
| SET EX · 256 B | 16 / 19 / 22 | 5 / 9 / 36 | 10 | 3 | 0 | 125 |
| Three dependent GETs · three SDK calls | 10 / 19 / 23 | 16 / 36 / 59 | -6 | 119 | 1 | 8 |

For both sequential 256 B GETs together, cf-doredis took 9 / 14 / 19 ms and Upstash took 11 / 26 / 32 ms. cf-doredis won 109 of 128 pairs. Each total sums the two measured durations in the same invocation before computing percentiles.

## Worker in Frankfurt (FRA)

| Client | Worker execution | Database location |
| --- | --- | --- |
| cf-doredis RPC | Frankfurt (FRA) | Frankfurt (FRA) · `eu-central-1-0` |
| Upstash REST | Frankfurt (FRA) | Northern Virginia (`us-east-1`) · serving member and primary |

[896 invocations](../results/duel-regional-eu-central-1.json) from 2026-12-19T20:45:42.351Z to 2026-12-19T20:46:26.771Z. 128 pairs per operation. All 1,024 pairs validated.

| Operation | cf-doredis | Upstash | Δ | Wins | Ties | Losses |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First GET · 256 B | 7 / 12 / 20 | 97 / 101 / 116 | -90 | 128 | 0 | 0 |
| Second GET · 256 B | 2 / 5 / 12 | 97 / 99 / 104 | -94 | 128 | 0 | 0 |
| GET · 1 KiB | 7 / 9 / 12 | 97 / 100 / 101 | -90 | 128 | 0 | 0 |
| GET · 4 KiB | 6 / 10 / 17 | 97 / 100 / 109 | -90 | 128 | 0 | 0 |
| Pipeline · 8 × 4 KiB | 8 / 13 / 20 | 97 / 100 / 101 | -89 | 128 | 0 | 0 |
| Automatic pipeline · 8 × 4 KiB | 8 / 13 / 52 | 97 / 101 / 189 | -90 | 128 | 0 | 0 |
| SET EX · 256 B | 19 / 22 / 27 | 97 / 101 / 204 | -78 | 128 | 0 | 0 |
| Three dependent GETs · three SDK calls | 11 / 17 / 46 | 290 / 298 / 317 | -278 | 128 | 0 | 0 |

For both sequential 256 B GETs together, cf-doredis took 9 / 17 / 23 ms and Upstash took 194 / 200 / 214 ms. cf-doredis won 128 of 128 pairs. Each total sums the two measured durations in the same invocation before computing percentiles.
