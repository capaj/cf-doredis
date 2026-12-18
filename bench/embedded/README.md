# Does deploying cf-radish inside an app help?

For a direct comparison with Upstash using the current storage layout, see the [two-region benchmark](../duel/README.md).

**Use a native binding to skip the public API. Put dependent lookups inside one Durable Object method when they belong to the same database.** Packaging the database class with the app by itself made no measurable difference to the median direct GET.

## Deployed measurements

On 2026-12-18 two Cloudflare Workers ran identical application code in Vienna. One exported the cf-radish class. The other referenced that class using a cross-script namespace binding in the same account. Both called the **same object**, with the same keys, SQLite engine and existing command dispatcher. This controls for database placement. The HTTP comparison uses the authenticated cf-radish router. All numbers are p50 / p95 in milliseconds, nearest rank, for complete operations timed inside the callers.

| Operation | Same deployment | Separate deployment |
| --- | ---: | ---: |
| Public REST GET | 20 / 22 | 22 / 23 |
| Native binding GET via stub.fetch | 16 / 18 | 16 / 18 |
| Native binding GET via one RPC | 16 / 17 | 16 / 18 |
| Follow session → user → profile with three RPCs | 44 / 46 | 43 / 47 |
| Same lookup in one RPC with three local GETs | 16 / 18 | 16 / 17 |

There were 200 pairs and zero failed validations. For the direct fetch binding, the same-deployment caller was faster in 47 pairs, equal in 71 and slower in 82. The paired median difference was zero. In both deployments the single method beat three separate RPCs in all 200 trials, with a paired median reduction of 27 ms. Each subsequent key comes from the previous GET reply, so the caller cannot put all three commands in a pipeline in advance. Independent keys can use a pipeline or MGET.

Vienna identifies the application Workers. Namespace analytics returned no samples at the time of this check, so the database's physical location remains unverified. Both bindings addressed the same named object in the same namespace throughout.

A Worker binding is a private way to make a call. Cloudflare keeps [SQLite inside the object](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/) and [routes each call to the object's location](https://developers.cloudflare.com/durable-objects/reference/data-location/). Packaging cannot guarantee a common host or a local copy of the database in every city. Calling a [custom RPC method](https://developers.cloudflare.com/workers/runtime-apis/rpc/) moves the work to the data. Here the app still paid for one trip to the object. Consecutive synchronous reads inside that method cannot interleave with another event. Three separate calls can interleave if other clients are writing. This test used stable fixtures.

Combining three dependent lookups into one call reduces object requests from three to one. Both paths perform three point reads. A direct binding also avoids a separate public router invocation. Only give namespace access to trusted code since it can select any database in that namespace. Keep authorization at the app boundary. This experiment adds a small fixed lookup method in a benchmark subclass. The production SDK still uses REST or WebSockets.

## Use the binding in an app

For a new database, export `RedisDO` from the app's Worker entrypoint and add the `DATABASE` binding and SQLite migration from [the server configuration](../../wrangler.jsonc) to the app's configuration. For an existing cf-radish database, keep the current owner and add `script_name` pointing to it in the application binding. A new class deployment creates a different namespace. To reuse existing data, use the same namespace and database name. The [configuration generator](config.ts) shows both arrangements with the benchmark subclass.

Inside trusted application code, the current server supports the ordinary JSON command format over a binding. The URL provides a path for the object's request handler. The stub determines the destination.

```ts
async function getProfile(env: { DATABASE: DurableObjectNamespace }, key: string) {
  const db = env.DATABASE.getByName("default")
  const reply = await db.fetch("https://db.internal/", {
    method: "POST",
    body: JSON.stringify(["GET", key]),
  })
  if (!reply.ok) throw new Error("Profile lookup failed")
  return (await reply.json() as { result: string | null }).result
}
```

## Controls

- The [app](app.ts) and [owner](owner.ts) use the cf-radish engine from revision `326bfc7`. The benchmark subclass uses `executor.request` for all reads and flushes expiration scheduling. The application stores eight session → user → profile chains, each returning a checked 256-byte ASCII string. No external Redis or simulated database participates. The run used Bun 1.4.5, Wrangler 4.175.0, compatibility date 2026-12-01 and `global_fetch_strictly_public`.
- The [runner](run.ts) alternates which app goes first. It sends one invocation at a time. Both callers rotate the same five operations and reverse their order on odd trials. Each operation starts with a new stub where applicable. Three calls share one stub. The caller checks the whole reply. Public REST and direct fetch use the same JSON command. The direct path omits the public router, public authentication and network fetch through workers.dev.
- One iteration of the full runner issues 400 measured Worker invocations with 3,600 logical GETs across 2,800 object calls. The [raw pairs](../results/embedded.json) include caller colos and integer milliseconds. [Worker timers](https://developers.cloudflare.com/workers/runtime-apis/performance/) advance at I/O boundaries. Setup, probes, Bun-to-Worker latency, cleanup and the separate SDK smoke check are outside the timed interval. The SDK check and the route for its pipeline were added after timing. This is a short, warm test on one object with no competing workload. Do not extrapolate its absolute latency to other placements, cold starts or saturation.
- The SDK smoke check covers a single GET and a two-key pipeline through both deployed apps. For compatibility with Worker dates [before 2026-12-22](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#reject-redirects-in-fetch) the client uses manual redirect handling and rejects redirects before parsing a reply. The redirect regression test uses a local HTTP server.

## Reproduce

Run `bun bench/embedded/summary.ts` offline for percentiles and paired counts. For another live run, use Bun, the lockfile, a Wrangler login, `CLOUDFLARE_ACCOUNT_ID` and a fresh name on a disposable workers.dev deployment. Set `SUBDOMAIN` to the account's workers.dev label. The live test incurs usage. Protect the local secrets and avoid reusing an existing deployment.

```sh
umask 077
export DB="cf-radish-in-$(bun -e 'console.log(crypto.randomUUID().replaceAll("-","").slice(0,10))')"
bun bench/embedded/config.ts "$DB"
bun -e 'const {DB,SUBDOMAIN}=Bun.env
if(!DB || !SUBDOMAIN) throw Error("Set DB and SUBDOMAIN")
const token=()=>crypto.randomUUID()+crypto.randomUUID()
await Bun.write(".bench/inside/keys.json",JSON.stringify({
  OWNER:"https://"+DB+"."+SUBDOMAIN+".workers.dev",
  BENCH_TOKEN:token(), RADISH_AUTH_TOKEN:token()
}))'
bun run wrangler deploy -c .bench/inside/owner.json --secrets-file .bench/inside/keys.json
bun run wrangler deploy -c .bench/inside/app.json --secrets-file .bench/inside/keys.json
```

Allow for deployment propagation. Check both callers are ready before seeding. Both probes should return the same colo and numeric timings. The live runner overwrites the raw pairs.

```sh
bun bench/embedded/run.ts ready --bounded
bun bench/embedded/run.ts seed --bounded
bun bench/embedded/run.ts probe --bounded
bun bench/embedded/run.ts sdk --bounded
bun bench/embedded/run.ts run --bounded
bun bench/embedded/summary.ts
```

Clean up even on interruption. The binding points at a dedicated test database. Deleting its owner deletes that namespace. Verify removal and discard the temporary credentials.

```sh
bun bench/embedded/run.ts clean --bounded
bun run wrangler delete "${DB:?}-app"
bun run wrangler delete "${DB:?}"
rm .bench/inside/keys.json
```
