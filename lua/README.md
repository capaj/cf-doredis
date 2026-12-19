# Optional Lua 5.1 experiment

The default Worker does not import this directory. The opt-in entry registers `EVAL`, `EVALSHA`, `SCRIPT LOAD`, `SCRIPT EXISTS` and `SCRIPT FLUSH` before serving the same SQLite Durable Object over WebSockets and REST. Use only in a controlled environment. This prototype has no independent security review.

From the repository root, after `bun install`, run the following.

```sh
bun test ./lua
bun run tsc --project lua/tsconfig.json
bun lua/check.ts
```

The last command starts disposable local workerd and Redis instances. It uses the repository's Redis build if present, or `redis-server` from PATH. Set `REDIS_SERVER` to choose another binary or `LUA_TEST_PORT` to change the loopback Worker port. To run interactively, put `DOREDIS_AUTH_TOKEN` in the ignored `lua/.dev.vars` and run `bunx wrangler dev --local -c lua/wrangler.jsonc`. This configuration uses a separate Worker name and database namespace.

```ts
import { Redis } from "cf-doredis/bridge/client";

const db = new Redis({ url: "http://127.0.0.1:8787", token: Bun.env.DOREDIS_AUTH_TOKEN! });
const sha = await db.scriptLoad(`
  local n = redis.call("INCR", KEYS[1])
  if n == 1 then redis.call("EXPIRE", KEYS[1], ARGV[1]) end
  return n
`);
console.log(await db.evalsha(sha, ["limit:customer"], [60]));
db.close();
```

## Execution and compatibility

[Cloudflare Workers supports precompiled Wasm](https://developers.cloudflare.com/workers/runtime-apis/webassembly/). Wrangler imports [the bundled module](https://developers.cloudflare.com/workers/wrangler/configuration/#unbundled-workers) and each invocation creates a new Wasm instance with a fresh Lua state. A small C bridge binds the original [Lua 5.1.5 interpreter](https://www.lua.org/ftp/). TypeScript handles the Redis API, quotas, script cache and data conversion. The only two imports are a restricted Redis dispatcher and a quota stop function. There are no WASI imports.

Each script runs synchronously under the session executor's [transactionSync](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#transactionsync) boundary, or the surrounding EXEC transaction. The per-call context reuses the database, timestamp and WATCH hook. The [Lua API's redis.call and redis.pcall](https://redis.io/docs/latest/develop/programmability/lua-api/) invoke the same synchronous TypeScript dispatcher as normal commands. A Redis error raises a Lua exception in `call` and becomes a table with an `err` field in `pcall`. Ordinary Lua errors and explicit quota stops return error replies so earlier successful writes commit. Storage failures and unexpected traps escape the callback and trigger rollback.

The interpreter supports common RESP2 return values, binary strings and arrays. Lua numbers are binary64. Pass large integers as strings to preserve their digits. Returning a number truncates its fractional part. Diagnostic text can differ from Redis. The [Redis script cache](https://redis.io/docs/latest/develop/programmability/eval-intro/#script-cache) uses SHA-1 identifiers. Here a per-database SQLite table keeps up to 128 distinct sources across hibernation and object recreation, including those submitted via EVAL. The first valid load inserts one row plus any initial schema cost. Subsequent invocations read the cached source and recompile inside the new VM. A full cache rejects new scripts until SCRIPT FLUSH. Source is persisted with the customer's database. Keep secrets in arguments.

## Bounds and remaining risks

- Only text chunks are accepted. The bridge exposes selected base functions, math, four string functions and redis. File, network, OS, debug, module loading, coroutines, metatable manipulation, arbitrary bytecode and nested EVAL are inaccessible through this API.
- A [count hook](https://www.lua.org/manual/5.1/manual.html#lua_sethook) terminates at 100,000 Lua VM instructions. A [custom allocator](https://www.lua.org/manual/5.1/manual.html#lua_Alloc) permits 4 MiB of cumulative positive allocation growth. Wasm linear memory has an 8 MiB hard maximum. Host buffers and SQL results consume additional isolate memory.
- Scripts are limited to 32 KiB of source and 256 combined KEYS and ARGV entries totaling 256 KiB. All accessed keys must be declared. The [allowlist](runtime.ts) includes simple string, expiration, counter and selected collection commands. There are at most 64 dispatches per script with up to 64 arguments each and up to eight keys per MGET.
- Transfers across the bridge are limited to 1 MiB per string and 2 MiB in aggregate, including source, arguments, command inputs and replies. Result conversion caps nested table depth at 16 and total nodes at 2,048.
- There is no cjson, bit library, RESP3 scripting API, FUNCTION, SCRIPT KILL, automatic cache eviction or full Redis standard library compatibility. The VM instruction counter excludes C routines, SQL work and TypeScript. A large collection overwritten by SET can cause many billed writes. Multiple scripts in one frame multiply these costs. Require request-level CPU, row and byte controls plus fuzzing and a security review before running untrusted scripts.

## Local verification

On 2026-12-17, seven Bun tests made 66 assertions. Local workerd returned every integer from 1 through 64 exactly once for concurrent EVALSHA calls across eight REST and WebSocket clients. The checks verified a positive TTL, preserved a SET preceding a Lua error and recovered from instruction and memory stops. Eight scripts, the effect of an error after a write and a SCRIPT LOAD digest matched a private Redis 7.4.11 reference.

One local run of `bun lua/check.ts` measured these warm batches through the SDK. It sampled workerd cursor counts after loading the script and seeding the string. Both batches used the Lua-enabled Worker and no alarm was scheduled during either sample.

| Operation | Commands | WebSocket messages | Rows read | Rows written | Client wall time |
| --- | ---: | ---: | ---: | ---: | ---: |
| GET | 256 | 2 | 256 | 0 | 2.39 ms |
| EVALSHA wrapping GET | 256 | 2 | 512 | 0 | 20.27 ms |

This small sample illustrates per-script overhead on a local machine. Production CPU, latency, throughput, memory under sustained load, billing and hibernation are unverified for the Lua build.

## Rebuilding the module

The checked-in binary allows testing without installing a compiler. To rebuild, extract [WASI SDK 35.0](https://github.com/WebAssembly/wasi-sdk/releases/tag/wasi-sdk-35) and run the following with Bun and tar. The script downloads the original tarball using fetch, checks its official SHA-256, compiles selected source files and rejects unexpected imports. The compiler uses [Wasm exception handling for setjmp and longjmp](https://github.com/WebAssembly/wasi-sdk/blob/main/SetjmpLongjmp.md).

```sh
WASI_SDK_PATH=/path/to/wasi-sdk-35.0-x86_64-linux bun lua/build.ts
```

The x86-64 Linux SDK archive used here had SHA-256 `92848e3c1e3ba924d88489232ab916af7e7ff143ae9dd5f0e437ee0ba4e88d72`. The output is 136,906 bytes with SHA-256 `0776f874da52780baa79ec9f28d7574f7896fd16dbf31ef349878640edd5453e`. See [third-party notices](THIRD_PARTY.txt) for Lua, WASI libc, musl, cloudlibc and compiler runtime terms.
