<img src="assets/icon.svg" width="64" height="64" alt="">

# cf-radish

A Redis-compatible database prototype on Cloudflare. Each database lives in one SQLite-backed Durable Object. The TypeScript client supports request-scoped RPC sessions inside Workers, binary RESP over a persistent WebSocket with hibernation, and the Upstash REST protocol over fetch.

Forked from [Dhravya/radish](https://github.com/Dhravya/radish/tree/98768e8124ca24ec3f76211daa45290392f6eefa). [MIT](LICENSE) © 2024 Dhravya Shah. The optional Lua build includes [additional third-party notices](lua/THIRD_PARTY.txt).

| Start here | What you will find |
| --- | --- |
| [Client and REST guide](sdk/README.md) | API, batching, binary values, transactions and disconnect handling |
| [Technical report](TECHNICAL.md) | Audit, architecture, measured results, correctness and remaining risks |
| [Benchmarks](bench/README.md) | Reproduction instructions and raw measurements |
| [Workers head-to-head](bench/worker/README.md) | Deployed cf-radish and Upstash latency, placement and transport comparisons |
| [Embedded cf-radish vs Upstash](bench/duel/README.md) | Ashburn and Frankfurt with a shared object and with an object in each Worker location |
| [Embedded cf-radish vs replicated D1](bench/d1/README.md) | Two Worker locations, two primary placements, verified replica and primary routes |
| [Lua experiment](lua/README.md) | Optional Lua 5.1 Wasm worker, limits, rebuild and tests |
| [Progress journal](PROGRESS.md) | Decisions, verification and outstanding work |

## Run locally

Use Bun, Node for Wrangler, and Git. From a fresh checkout, create a local secret once. These commands start a local Worker with persistent SQLite state under `.wrangler`.

```sh
bun install --frozen-lockfile
umask 077
bun -e 'console.log("RADISH_AUTH_TOKEN=" + crypto.randomUUID())' > .dev.vars
bun run dev
```

In a second terminal at the repository root, run the following. The two initial commands share one WebSocket message and execute in order.

```sh
bun --env-file=.dev.vars -e '
  import { Redis } from "./sdk"
  const db = new Redis({
    url: "http://127.0.0.1:1337",
    token: Bun.env.RADISH_AUTH_TOKEN,
    db: "demo"
  })
  console.log(await Promise.all([db.set("page", {count: 1}, {ex: 60}), db.get("page")]))
  console.log(await db.multi().incr("hits").expire("hits", 60, "NX").exec())
  db.close()
'
```

Set `transport: "rest"` to use HTTP. A stock `@upstash/redis` client can use the base URL `http://127.0.0.1:1337/db/demo` with the same token and `retry: false`. For `redis-cli`, start a loopback TCP bridge with `bun --env-file=.dev.vars shim/tcp-shim.ts --upstream 'http://127.0.0.1:1337/connect?db=demo' --port 16379` and run `redis-cli -p 16379 GET page`. The bridge authenticates upstream on behalf of every local TCP client. Keep its port private.

## Native rate limiting and caching

Use one [RPC session](sdk/README.md#embedded-worker-sessions) per incoming Worker request and database. Export `RedisDO` from the Worker entrypoint and use the `DATABASE` binding and SQLite migration in [wrangler.jsonc](wrangler.jsonc). For an existing object, follow the [binding guide](bench/embedded/README.md#use-the-binding-in-an-app) to keep the same namespace. The binding is trusted and bypasses HTTP authentication.

```ts
import { RedisDO } from "./src/do"
import { Redis } from "./sdk"
export { RedisDO }

type Env = { DATABASE: DurableObjectNamespace<RedisDO> }

async function catalog(env: Env, userId: string, loadCatalog: () => Promise<string[]>) {
  using db = Redis.fromBinding(env.DATABASE.getByName("shop"))
  const quota = await db.rateLimit("catalog:limit:" + userId, { limit: 60, windowMs: 60_000 })
  if (!quota.success) {
    const seconds = Math.max(1, Math.ceil((quota.reset - Date.now()) / 1000))
    return new Response("Too many requests", { status: 429, headers: { "Retry-After": String(seconds) } })
  }
  const items = await db.getOrSet("catalog:public", loadCatalog, { ex: 300 })
  return Response.json(items)
}
```

The quota check and conditional catalog lookup use one [billable RPC session](https://developers.cloudflare.com/durable-objects/platform/pricing/#compute-billing). Each user has a fixed window starting with their first accepted call. The public catalog is shared. Include the tenant, user and relevant query parameters in cache keys for personalized responses. The [TypeScript SDK](sdk/README.md#native-rate-limits-and-cache-fills) also exposes both methods over WebSockets and REST. See [measured write counts](TECHNICAL.md#native-rate-limits-and-cache-fills).

## Deploy an isolated test database

Authenticate Wrangler to your own Cloudflare account. Use a fresh Worker name and **a new namespace**. No R2, dashboard, billing or control plane is required. The provided [configuration](wrangler.jsonc) migrates a new SQLite class. It refuses to open upstream split string tables. Never point it at legacy data without a verified export and restore.

```sh
bun run wrangler deploy --dry-run
bun run deploy --name your-unique-radish-test --secrets-file .dev.vars
```

Use the deployed HTTPS origin as `url`. Treat the secret file as private and include only the intended deployment secret. `RADISH_AUTH_TOKEN` authorizes **all** names, including destructive commands and database creation. For separate databases use a secret named `RADISH_DATABASE_TOKENS` containing a JSON object mapping allowed names to distinct random tokens. This replaces global access. For example, the value can be `{"cache":"<random-token-a>","sessions":"<random-token-b>"}` with the placeholders replaced. The router authenticates before resolving the object. Only `/health` is public. Benchmark counters require `RADISH_METRICS=1` and authentication.

Restrict this prototype to trusted clients and disposable data. Token changes affect new requests and upgrades. Existing sockets can stay authorized. There are no built-in quotas, perimeter abuse controls or tested recovery guarantees. Keep the optional scripting build isolated.

## Choosing a storage layout

New databases use `RADISH_META_LAYOUT=integer` by default. In a [deployed comparison](TECHNICAL.md#page-growth-and-schema-tradeoff), 1 KiB strings used about 67% less SQLite space. A plain SET still wrote one row. For workloads dominated by 64–256 B values, set `RADISH_META_LAYOUT=blob` in Wrangler's `vars` before the first request to keep the smaller footprint at those sizes.

The setting only applies when a database is created. Existing cf-radish databases keep their layout, even after `FLUSHDB`. To switch layouts, restore a verified export into a fresh database. There is no automatic conversion. The [paid 10 GB limit](https://developers.cloudflare.com/durable-objects/platform/limits/) covers the entire SQLite database, including keys, indexes and page overhead.

A string can hold **8 MB (8,000,000 bytes)**. A plain `SET` still writes one row. The key and value together can occupy 8,388,352 bytes, reserving 256 bytes for SQLite metadata. Requests and replies each have an 8 MiB budget. Send large values individually and use RPC or WebSockets for binary data. See [SDK limits](sdk/README.md#payload-limits).

## Verify

```sh
bun run typecheck
bun run test
bun run build:redis
bun run integration
bun run diff
bun bench/storage.ts
bun run bench
```

The optional reference build uses fetch, tar, make and a C compiler. It verifies a pinned Redis 7.4.11 archive and stays in the ignored `.bench` directory. Alternatively, supply a compatible executable via `REDIS_SERVER`. Tests start private loopback processes. Paid runs require separate credentials and explicit flags described in the [benchmark guide](bench/README.md).
