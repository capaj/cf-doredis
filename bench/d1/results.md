# Replicated D1 and embedded cf-doredis

Time inside the calling Worker in milliseconds. Each latency cell gives p50 / p95 / p99 by nearest rank. Δ is median paired D1 time minus cf-doredis time. Wins, ties and losses are from D1’s perspective. D1 SQL is the median internal SQL duration in ms. See [method and interpretation](README.md).

## IAD Worker · ENAM primary hint

[896 invocations](../results/d1-us-east-1.json) from 2026-12-18T08:22:46.512Z to 2026-12-18T08:23:29.000Z. 1152 validated timings per provider, 128 pairs per operation.

| Operation | cf-doredis | D1 | Δ | Wins | Ties | Losses | D1 SQL | D1 route |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| First GET · 256 B | 7 / 20 / 23 | 37 / 54 / 57 | 29 | 0 | 1 | 127 | 0.1987 | ENAM ORD primary × 128 |
| Second GET · 256 B | 3 / 18 / 21 | 34 / 45 / 53 | 31 | 0 | 0 | 128 | 0.1939 | ENAM ORD primary × 128 |
| GET · 1 KiB | 6 / 19 / 24 | 32 / 44 / 54 | 25 | 1 | 0 | 127 | 0.2185 | ENAM ORD primary × 128 |
| GET · 4 KiB | 6 / 12 / 16 | 31 / 43 / 51 | 25 | 0 | 0 | 128 | 0.2301 | ENAM ORD primary × 128 |
| Eight 4 KiB GETs · one call | 7 / 11 / 17 | 34 / 48 / 51 | 27 | 0 | 0 | 128 | 0.4969 | ENAM ORD primary × 128 |
| GET · 256 B via DO RPC | 6 / 9 / 12 | 31 / 44 / 57 | 25 | 0 | 0 | 128 | 0.2097 | ENAM ORD primary × 128 |
| GET · forced D1 primary | 6 / 15 / 27 | 32 / 42 / 49 | 26 | 1 | 0 | 127 | 0.1993 | ENAM ORD primary × 128 |
| SET · 256 B | 24 / 27 / 29 | 50 / 62 / 67 | 26 | 0 | 0 | 128 | 0.2194 | ENAM ORD primary × 128 |
| GET immediately after SET | 3 / 5 / 5 | 34 / 43 / 45 | 32 | 0 | 0 | 128 | 0.19 | ENAM ORD primary × 128 |

## FRA Worker · ENAM primary hint

[1024 invocations](../results/d1-eu-central-1.json) from 2026-12-18T08:24:11.369Z to 2026-12-18T08:24:41.211Z. 1280 validated timings per provider, 128 pairs per operation.

| Operation | cf-doredis | D1 | Δ | Wins | Ties | Losses | D1 SQL | D1 route |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| First GET · 256 B | 6 / 9 / 17 | 17 / 26 / 32 | 11 | 1 | 1 | 126 | 0.1324 | WEUR AMS replica × 128 |
| Second GET · 256 B | 3 / 4 / 6 | 18 / 31 / 38 | 16 | 0 | 0 | 128 | 0.1333 | WEUR AMS replica × 128 |
| GET · 1 KiB | 6 / 8 / 14 | 17 / 31 / 35 | 11 | 0 | 1 | 127 | 0.1443 | WEUR AMS replica × 128 |
| GET · 4 KiB | 6 / 10 / 19 | 17 / 31 / 46 | 11 | 3 | 0 | 125 | 0.1501 | WEUR AMS replica × 128 |
| Eight 4 KiB GETs · one call | 7 / 14 / 18 | 19 / 35 / 92 | 11 | 0 | 1 | 127 | 0.3568 | WEUR AMS replica × 128 |
| GET · 256 B via DO RPC | 6 / 20 / 415 | 17 / 32 / 59 | 12 | 8 | 1 | 119 | 0.1331 | WEUR AMS replica × 128 |
| GET · forced D1 primary | 6 / 13 / 21 | 123 / 133 / 141 | 114 | 1 | 0 | 127 | 0.2134 | ENAM ORD primary × 128 |
| SET · 256 B | 21 / 23 / 25 | 142 / 152 / 174 | 121 | 0 | 0 | 128 | 0.2273 | ENAM ORD primary × 128 |
| GET immediately after SET | 3 / 4 / 16 | 19 / 32 / 50 | 17 | 0 | 0 | 128 | 0.1262 | WEUR AMS replica × 128 |
| GET · US object from Frankfurt | 94 / 99 / 106 | 17 / 27 / 39 | -76 | 128 | 0 | 0 | 0.1262 | WEUR AMS replica × 128 |

## IAD Worker · WEUR primary hint

[896 invocations](../results/d1-weur-us-east-1.json) from 2026-12-18T08:27:42.397Z to 2026-12-18T08:28:25.170Z. 1152 validated timings per provider, 128 pairs per operation.

| Operation | cf-doredis | D1 | Δ | Wins | Ties | Losses | D1 SQL | D1 route |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| First GET · 256 B | 6 / 16 / 21 | 16 / 27 / 32 | 9 | 7 | 0 | 121 | 0.101 | ENAM EWR replica × 128 |
| Second GET · 256 B | 3 / 4 / 19 | 17 / 28 / 40 | 14 | 3 | 0 | 125 | 0.0976 | ENAM EWR replica × 128 |
| GET · 1 KiB | 6 / 8 / 9 | 18 / 26 / 30 | 13 | 0 | 0 | 128 | 0.1117 | ENAM EWR replica × 128 |
| GET · 4 KiB | 6 / 10 / 24 | 15 / 25 / 29 | 9 | 5 | 0 | 123 | 0.125 | ENAM EWR replica × 128 |
| Eight 4 KiB GETs · one call | 7 / 17 / 25 | 16 / 30 / 43 | 9 | 6 | 1 | 121 | 0.2552 | ENAM EWR replica × 128 |
| GET · 256 B via DO RPC | 5 / 9 / 17 | 15 / 28 / 37 | 9 | 1 | 1 | 126 | 0.1035 | ENAM EWR replica × 128 |
| GET · forced D1 primary | 6 / 10 / 19 | 89 / 93 / 94 | 82 | 0 | 0 | 128 | 0.1484 | WEUR CDG primary × 128 |
| SET · 256 B | 23 / 26 / 29 | 139 / 153 / 174 | 113 | 0 | 0 | 128 | 0.1575 | WEUR CDG primary × 128 |
| GET immediately after SET | 3 / 5 / 5 | 18 / 28 / 32 | 14 | 0 | 0 | 128 | 0.1082 | ENAM EWR replica × 128 |

## FRA Worker · WEUR primary hint

[1024 invocations](../results/d1-weur-eu-central-1.json) from 2026-12-18T08:29:13.008Z to 2026-12-18T08:29:35.673Z. 1280 validated timings per provider, 128 pairs per operation.

| Operation | cf-doredis | D1 | Δ | Wins | Ties | Losses | D1 SQL | D1 route |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| First GET · 256 B | 6 / 24 / 42 | 17 / 25 / 26 | 10 | 17 | 2 | 109 | 0.1453 | WEUR CDG primary × 128 |
| Second GET · 256 B | 3 / 6 / 24 | 18 / 22 / 26 | 15 | 4 | 0 | 124 | 0.1525 | WEUR CDG primary × 128 |
| GET · 1 KiB | 6 / 19 / 87 | 17 / 24 / 29 | 11 | 6 | 0 | 122 | 0.1498 | WEUR CDG primary × 128 |
| GET · 4 KiB | 6 / 12 / 17 | 17 / 22 / 27 | 11 | 1 | 2 | 125 | 0.1623 | WEUR CDG primary × 128 |
| Eight 4 KiB GETs · one call | 7 / 11 / 17 | 18 / 22 / 27 | 11 | 1 | 0 | 127 | 0.3224 | WEUR CDG primary × 128 |
| GET · 256 B via DO RPC | 5 / 8 / 21 | 17 / 21 / 24 | 12 | 1 | 0 | 127 | 0.1515 | WEUR CDG primary × 128 |
| GET · forced D1 primary | 6 / 23 / 26 | 17 / 24 / 26 | 11 | 13 | 0 | 115 | 0.1408 | WEUR CDG primary × 128 |
| SET · 256 B | 27 / 30 / 32 | 26 / 30 / 33 | -2 | 90 | 16 | 22 | 0.1575 | WEUR CDG primary × 128 |
| GET immediately after SET | 3 / 4 / 5 | 18 / 22 / 26 | 15 | 0 | 0 | 128 | 0.1392 | WEUR CDG primary × 128 |
| GET · US object from Frankfurt | 94 / 98 / 99 | 17 / 22 / 24 | -77 | 128 | 0 | 0 | 0.1468 | WEUR CDG primary × 128 |
