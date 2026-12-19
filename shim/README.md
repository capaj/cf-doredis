# Redis TCP bridge

The [Bun bridge](tcp-shim.ts) opens one authenticated WebSocket per TCP connection. Local tools such as `redis-cli` can speak binary RESP to the Worker. Only commands implemented by the Worker are available. See [compatibility and limits](../TECHNICAL.md).

## Inspect a local binding

Stop your local app before accessing its SQLite files. Run this in the app's directory with the same Wrangler config, Worker name and database name. The config must own the local SQLite class `RedisDO`. The bridge starts a temporary local Worker with a fresh token scoped to one database, then listens on loopback. No Cloudflare login is required. Do not run two processes against the same SQLite state.

```sh
bun run connect --binding DATABASE --db demo --config wrangler.jsonc --port 16379
# Another terminal
redis-cli -p 16379 GET visits
```

Use Ctrl-C to stop the bridge and restart your app. For a project initialized with `npx cf-doredis init`, use `npx cf-doredis connect --binding REDIS --db main --port 16379`. This subcommand needs Bun and the project's Wrangler install. The local TCP port grants full read and write access without authentication. Keep the listener private.

## Connect to a network bridge

Start the [optional network Worker](../README.md#optional-redis-bridge) and set the matching token. Use an unused port, especially if a local Redis instance is running.

```sh
bun --env-file=.dev.vars shim/tcp-shim.ts --port 16379 --upstream 'ws://127.0.0.1:1337/connect?db=demo'
```

In a third terminal, use a Redis client.

```sh
redis-cli -h 127.0.0.1 -p 16379 ping
redis-cli -h 127.0.0.1 -p 16379 set greeting hello
redis-cli -h 127.0.0.1 -p 16379 get greeting
```

`DOREDIS_AUTH_TOKEN` is sent in the `x-doredis-auth` header at upgrade. With scoped credentials, give the bridge the token for the selected name. Keep the listener private. Every client reaching this port inherits the bridge's access to the selected database and can issue destructive commands. The TCP side has no separate authentication or TLS. Use WSS outside loopback and avoid logging credentials.

| Option | Default | Effect |
| --- | --- | --- |
| `--host` / `HOST` | `127.0.0.1` | TCP bind address |
| `--port` / `PORT` | 6379 | TCP listen port |
| `--upstream` / `UPSTREAM` | `ws://localhost:1337/connect` | Worker endpoint. HTTP and HTTPS are mapped to WS and WSS |
| `--tls` / `--no-tls` | URL scheme | Override upstream scheme |
| `--stats [ms]` | Off outside debug mode | Report connection statistics |
| `--debug` | Off | Log per-frame diagnostics |

The bridge buffers bytes during the upgrade, preserves order when writes are short and drains on shutdown. Closing a connection ends the session. It cannot safely replay operations whose outcome is unknown. Applications needing automatic batching and reconnect on their next call can use the [SDK](../sdk/README.md).

## In process

```ts
import { startShim } from "./shim/tcp-shim"

const shim = startShim({
  port: 0,
  upstream: "ws://127.0.0.1:1337/connect?db=demo",
  authToken: Bun.env.DOREDIS_AUTH_TOKEN!,
})
try {
  const client = new Bun.RedisClient("redis://127.0.0.1:" + shim.port)
  try { console.log(await client.ping()) } finally { client.close() }
} finally {
  await shim.stop()
}
```

## Differential testing

Use `bun run build:redis` followed by `bun run diff`. The [runner](../bench/differential.ts) starts its own disposable Redis, local workerd and ephemeral bridge. It executes FLUSHALL only on those private endpoints. See the [benchmark guide](../bench/README.md) for reproduction and the [comparison policy](../test/differential.ts) for unordered results, nondeterministic commands and TTL tolerances. The old upstream stand-in server measurements do not measure this Worker.
