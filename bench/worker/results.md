# Worker measurements

Milliseconds per complete operation as p50 / p95 / p99, nearest rank. Each pipeline reads eight distinct keys. Wins count strictly faster public cf-doredis REST calls across matched REST pairs. See the [method and interpretation](README.md), [public pairs](../results/worker-pairs.json) and [multi-call observations](../results/from-worker.json).

## One public request per provider per Worker invocation

Returned 1200 invocations with 0 failed route operations and 0 missing invocations.

| Execution | Operation | Upstash REST | cf-doredis REST | Pairs | Wins | Ties |
| --- | --- | --- | --- | ---: | ---: | ---: |
| IAD | first | 7 / 40 / 70 | 32 / 61 / 106 | 100 | 1 | 0 |
| IAD | pipeline4k | 7 / 14 / 62 | 35 / 79 / 86 | 100 | 2 | 0 |
| SEA | first | 83 / 100 / 102 | 75 / 89 / 124 | 100 | 61 | 6 |
| SEA | pipeline4k | 83 / 147 / 212 | 84 / 102 / 117 | 100 | 44 | 3 |
| FRA | first | 98 / 123 / 382 | 115 / 143 / 183 | 100 | 7 | 1 |
| FRA | pipeline4k | 98 / 176 / 196 | 129 / 161 / 226 | 100 | 5 | 0 |
| SIN | first | 254 / 288 / 337 | 260 / 336 / 374 | 100 | 22 | 4 |
| SIN | pipeline4k | 255 / 359 / 513 | 302 / 330 / 356 | 100 | 8 | 0 |
| GRU | first | 130 / 142 / 148 | 140 / 165 / 199 | 100 | 8 | 3 |
| GRU | pipeline4k | 130 / 141 / 146 | 160 / 182 / 257 | 100 | 2 | 0 |
| VIE (default) | first | 104 / 109 / 121 | 134 / 150 / 170 | 100 | 1 | 0 |
| VIE (default) | pipeline4k | 104 / 111 / 205 | 147 / 172 / 182 | 100 | 2 | 0 |

## Six separate cf-doredis databases against the same single Upstash endpoint

This [placement experiment](../results/worker-regional.json) changes the topology. Each caller initializes an independent database. There is no replication.

Returned 1200 invocations with 0 failed route operations and 0 missing invocations.

| Execution | Operation | Upstash REST | cf-doredis REST | Pairs | Wins | Ties |
| --- | --- | --- | --- | ---: | ---: | ---: |
| IAD | first | 7 / 31 / 68 | 17 / 33 / 80 | 100 | 8 | 1 |
| IAD | pipeline4k | 8 / 38 / 66 | 18 / 48 / 74 | 100 | 4 | 2 |
| SEA | first | 82 / 100 / 138 | 47 / 77 / 92 | 100 | 97 | 0 |
| SEA | pipeline4k | 84 / 142 / 146 | 51 / 105 / 213 | 100 | 92 | 0 |
| FRA | first | 98 / 104 / 129 | 22 / 33 / 54 | 100 | 100 | 0 |
| FRA | pipeline4k | 99 / 126 / 198 | 26 / 64 / 81 | 100 | 100 | 0 |
| SIN | first | 250 / 267 / 330 | 22 / 45 / 355 | 100 | 97 | 0 |
| SIN | pipeline4k | 254 / 462 / 477 | 25 / 302 / 340 | 100 | 95 | 0 |
| GRU | first | 130 / 142 / 184 | 139 / 153 / 158 | 100 | 12 | 2 |
| GRU | pipeline4k | 131 / 141 / 153 | 158 / 175 / 186 | 100 | 0 | 0 |
| VIE (default) | first | 105 / 108 / 133 | 16 / 24 / 29 | 100 | 100 | 0 |
| VIE (default) | pipeline4k | 105 / 110 / 130 | 17 / 37 / 457 | 100 | 98 | 0 |

## Multiple operations per invocation against one shared database

Returned 600 invocations with 0 failed route operations and 0 missing invocations.

| Execution | Operation | Upstash REST | cf-doredis REST | cf-doredis WS | Direct binding | Pairs | Wins | Ties |
| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: |
| IAD | first | 7 / 76 / 108 | 35 / 87 / 119 | 78 / 138 / 187 | 30 / 45 / 61 | 100 | 16 | 0 |
| IAD | get | 6 / 20 / 32 | 37 / 59 / 76 | 25 / 43 / 47 | 25 / 48 / 61 | 100 | 2 | 0 |
| IAD | get4k | 6 / 15 / 24 | 36 / 57 / 64 | 24 / 45 / 49 | 25 / 44 / 51 | 100 | 0 | 0 |
| IAD | pipeline | 6 / 11 / 16 | 34 / 54 / 57 | 24 / 45 / 50 | 25 / 47 / 58 | 100 | 0 | 0 |
| IAD | pipeline4k | 7 / 10 / 23 | 38 / 66 / 161 | 29 / 48 / 52 | 29 / 47 / 59 | 100 | 0 | 0 |
| IAD | setEx | 6 / 12 / 17 | 51 / 66 / 71 | 43 / 50 / 59 | 39 / 58 / 66 | 100 | 0 | 0 |
| SEA | first | 87 / 372 / 446 | 80 / 107 / 138 | 162 / 195 / 233 | 72 / 93 / 110 | 100 | 62 | 4 |
| SEA | get | 87 / 298 / 493 | 77 / 94 / 98 | 66 / 85 / 88 | 67 / 83 / 89 | 100 | 64 | 1 |
| SEA | get4k | 82 / 97 / 253 | 77 / 98 / 101 | 67 / 84 / 87 | 68 / 89 / 100 | 100 | 55 | 4 |
| SEA | pipeline | 86 / 98 / 311 | 77 / 96 / 101 | 67 / 86 / 91 | 67 / 84 / 89 | 100 | 54 | 2 |
| SEA | pipeline4k | 89 / 215 / 610 | 86 / 102 / 108 | 78 / 94 / 96 | 78 / 97 / 103 | 100 | 62 | 0 |
| SEA | setEx | 83 / 98 / 290 | 95 / 104 / 126 | 85 / 93 / 97 | 86 / 96 / 102 | 100 | 17 | 2 |
| FRA | first | 101 / 434 / 455 | 117 / 191 / 232 | 238 / 314 / 336 | 109 / 130 / 155 | 100 | 27 | 2 |
| FRA | get | 98 / 380 / 393 | 115 / 138 / 148 | 101 / 123 / 134 | 104 / 127 / 129 | 100 | 13 | 0 |
| FRA | get4k | 98 / 216 / 380 | 119 / 143 / 148 | 100 / 129 / 133 | 104 / 124 / 134 | 100 | 6 | 0 |
| FRA | pipeline | 97 / 377 / 407 | 115 / 140 / 145 | 103 / 132 / 134 | 104 / 126 / 133 | 100 | 7 | 1 |
| FRA | pipeline4k | 101 / 443 / 485 | 126 / 157 / 161 | 118 / 139 / 152 | 126 / 144 / 154 | 100 | 40 | 0 |
| FRA | setEx | 97 / 103 / 393 | 134 / 151 / 156 | 117 / 134 / 138 | 121 / 135 / 138 | 100 | 5 | 0 |
| SIN | first | 257 / 1191 / 1352 | 264 / 592 / 649 | 536 / 756 / 912 | 254 / 484 / 516 | 100 | 46 | 4 |
| SIN | get | 250 / 1002 / 1022 | 261 / 282 / 293 | 245 / 261 / 265 | 245 / 266 / 274 | 100 | 28 | 2 |
| SIN | get4k | 250 / 1000 / 2561 | 262 / 279 / 287 | 248 / 266 / 276 | 244 / 262 / 274 | 100 | 16 | 1 |
| SIN | pipeline | 250 / 261 / 406 | 260 / 287 / 313 | 245 / 262 / 273 | 247 / 262 / 268 | 100 | 12 | 1 |
| SIN | pipeline4k | 257 / 704 / 1267 | 297 / 318 / 322 | 286 / 303 / 312 | 283 / 301 / 316 | 100 | 41 | 0 |
| SIN | setEx | 248 / 263 / 952 | 279 / 298 / 309 | 265 / 277 / 285 | 263 / 277 / 283 | 100 | 4 | 0 |
| GRU | first | 133 / 569 / 647 | 141 / 228 / 373 | 291 / 322 / 511 | 139 / 160 / 168 | 100 | 30 | 2 |
| GRU | get | 129 / 500 / 538 | 143 / 163 / 171 | 131 / 149 / 154 | 132 / 153 / 167 | 100 | 17 | 0 |
| GRU | get4k | 129 / 243 / 510 | 142 / 161 / 169 | 131 / 150 / 154 | 132 / 150 / 155 | 100 | 11 | 1 |
| GRU | pipeline | 129 / 140 / 513 | 140 / 158 / 169 | 131 / 150 / 154 | 132 / 151 / 154 | 100 | 13 | 0 |
| GRU | pipeline4k | 131 / 273 / 639 | 160 / 181 / 190 | 151 / 172 / 178 | 152 / 170 / 179 | 100 | 29 | 0 |
| GRU | setEx | 129 / 140 / 476 | 157 / 174 / 182 | 149 / 163 / 167 | 149 / 167 / 170 | 100 | 3 | 0 |
| VIE (default) | first | 106 / 128 / 455 | 129 / 165 / 207 | 267 / 308 / 331 | 123 / 148 / 177 | 100 | 6 | 3 |
| VIE (default) | get | 106 / 110 / 140 | 131 / 160 / 170 | 117 / 141 / 145 | 119 / 144 / 150 | 100 | 2 | 0 |
| VIE (default) | get4k | 105 / 110 / 148 | 131 / 154 / 166 | 119 / 147 / 158 | 118 / 141 / 153 | 100 | 3 | 4 |
| VIE (default) | pipeline | 105 / 111 / 406 | 130 / 156 / 164 | 117 / 141 / 152 | 119 / 143 / 152 | 100 | 3 | 2 |
| VIE (default) | pipeline4k | 106 / 203 / 207 | 146 / 174 / 185 | 137 / 159 / 169 | 135 / 166 / 175 | 100 | 7 | 0 |
| VIE (default) | setEx | 105 / 111 / 405 | 151 / 171 / 176 | 137 / 156 / 161 | 136 / 158 / 173 | 100 | 2 | 0 |

## Multiple operations against independent regional databases

Only Ashburn and the default placement ran this [transport check](../results/worker-local-transports.json).

Returned 200 invocations with 0 failed route operations and 0 missing invocations.

| Execution | Operation | Upstash REST | cf-doredis REST | cf-doredis WS | Direct binding | Pairs | Wins | Ties |
| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: |
| IAD | first | 6 / 51 / 64 | 14 / 58 / 96 | 32 / 81 / 99 | 9 / 23 / 29 | 100 | 12 | 0 |
| IAD | get | 6 / 12 / 17 | 12 / 24 / 29 | 3 / 15 / 19 | 4 / 18 / 28 | 100 | 2 | 3 |
| IAD | get4k | 6 / 9 / 11 | 12 / 26 / 35 | 4 / 17 / 20 | 4 / 17 / 19 | 100 | 1 | 1 |
| IAD | pipeline | 5 / 10 / 14 | 12 / 26 / 31 | 4 / 17 / 18 | 4 / 15 / 18 | 100 | 1 | 1 |
| IAD | pipeline4k | 6 / 11 / 15 | 13 / 24 / 29 | 6 / 19 / 26 | 5 / 18 / 32 | 100 | 0 | 0 |
| IAD | setEx | 6 / 10 / 19 | 26 / 37 / 48 | 18 / 22 / 25 | 19 / 25 / 33 | 100 | 0 | 0 |
| VIE (default) | first | 103 / 108 / 109 | 13 / 32 / 50 | 34 / 47 / 64 | 10 / 25 / 33 | 100 | 100 | 0 |
| VIE (default) | get | 103 / 106 / 107 | 12 / 23 / 29 | 4 / 9 / 18 | 5 / 13 / 21 | 100 | 100 | 0 |
| VIE (default) | get4k | 103 / 107 / 110 | 13 / 28 / 29 | 4 / 15 / 25 | 5 / 18 / 22 | 100 | 100 | 0 |
| VIE (default) | pipeline | 103 / 107 / 111 | 13 / 26 / 31 | 5 / 10 / 21 | 5 / 13 / 21 | 100 | 100 | 0 |
| VIE (default) | pipeline4k | 103 / 107 / 109 | 14 / 24 / 31 | 6 / 20 / 22 | 7 / 21 / 24 | 100 | 100 | 0 |
| VIE (default) | setEx | 104 / 108 / 112 | 29 / 37 / 39 | 21 / 25 / 29 | 22 / 30 / 37 | 100 | 100 | 0 |
