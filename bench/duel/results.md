# Embedded cf-doredis and Upstash Redis

Time inside the calling Worker in milliseconds. Each cell gives p50 / p95 / p99 by nearest rank. Δ is the median paired difference in milliseconds, cf-doredis minus Upstash. Wins, ties and losses are from cf-doredis’s perspective. See the [method](README.md).

## IAD · us-east-1

[896 invocations](../results/duel-us-east-1.json) from 2026-12-18T03:00:13.550Z to 2026-12-18T03:00:50.777Z. 128 pairs per operation. All 1024 pairs validated.

| Operation | cf-doredis | Upstash | Δ | Wins | Ties | Losses |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First GET · 256 B | 14 / 19 / 29 | 6 / 17 / 69 | 7 | 9 | 1 | 118 |
| Second GET · 256 B | 10 / 13 / 22 | 6 / 14 / 30 | 3 | 10 | 10 | 108 |
| GET · 1 KiB | 13 / 19 / 26 | 6 / 15 / 71 | 7 | 6 | 3 | 119 |
| GET · 4 KiB | 14 / 20 / 41 | 7 / 21 / 83 | 7 | 9 | 0 | 119 |
| Pipeline · 8 × 4 KiB | 16 / 28 / 58 | 7 / 15 / 57 | 9 | 3 | 0 | 125 |
| SET EX · 256 B | 32 / 39 / 43 | 7 / 17 / 70 | 25 | 4 | 0 | 124 |
| GET · 256 B via RPC vs REST | 14 / 27 / 35 | 6 / 16 / 28 | 7 | 6 | 0 | 122 |
| Three linked GETs · one RPC vs EVAL | 14 / 21 / 26 | 7 / 17 / 63 | 6 | 10 | 1 | 117 |

## FRA · eu-central-1

[896 invocations](../results/duel-eu-central-1.json) from 2026-12-18T03:01:43.864Z to 2026-12-18T03:02:52.960Z. 128 pairs per operation. All 1024 pairs validated.

| Operation | cf-doredis | Upstash | Δ | Wins | Ties | Losses |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First GET · 256 B | 102 / 115 / 118 | 96 / 99 / 374 | 6 | 30 | 5 | 93 |
| Second GET · 256 B | 99 / 112 / 114 | 96 / 118 / 386 | 2 | 47 | 5 | 76 |
| GET · 1 KiB | 102 / 116 / 132 | 96 / 110 / 383 | 6 | 24 | 6 | 98 |
| GET · 4 KiB | 103 / 117 / 183 | 96 / 99 / 111 | 6 | 24 | 11 | 93 |
| Pipeline · 8 × 4 KiB | 120 / 135 / 137 | 98 / 456 / 513 | 17 | 39 | 0 | 89 |
| SET EX · 256 B | 120 / 134 / 2588 | 96 / 374 / 414 | 24 | 8 | 0 | 120 |
| GET · 256 B via RPC vs REST | 101 / 114 / 117 | 96 / 350 / 383 | 5 | 36 | 2 | 90 |
| Three linked GETs · one RPC vs EVAL | 99 / 115 / 117 | 96 / 118 / 414 | 4 | 33 | 9 | 86 |
