import { $ } from "bun";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { regions } from "../duel/cases";

const account = Bun.env.CLOUDFLARE_ACCOUNT_ID;
const dir = ".bench/d1";
if (!account?.match(/^[0-9a-f]{32}$/) || Bun.argv[2] !== "--bounded") {
  throw new Error("Provide CLOUDFLARE_ACCOUNT_ID and --bounded to create a temporary D1 database");
}
await mkdir(dir, { recursive: true, mode: 0o700 });
const weur = Bun.argv[3] === "--weur";
const prefix = weur ? "weur-" : "";
const name = weur ? await Bun.file(dir + "/name").text() : "cf-doredis-d1-" + crypto.randomUUID().slice(0, 8);
const nameFile = dir + "/" + prefix + "name";
if (await Bun.file(nameFile).exists()) throw new Error("Clean up the previous run first");
const token = (await $`bun run wrangler auth token --json`.quiet().json()).token;
if (!token) throw new Error("Wrangler login required");

async function api<T>(path: string, data?: object): Promise<T> {
  const res = await fetch("https://api.cloudflare.com/client/v4/accounts/" + account + path, {
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    ...(data && { method: "POST", body: JSON.stringify(data) }),
  });
  const result = await res.json() as { success: boolean; result: T };
  if (!res.ok || !result.success) throw new Error("Cloudflare API failed " + res.status);
  return result.result;
}

type Info = { uuid: string; name: string; read_replication: { mode: string } };
const { subdomain } = await api<{ subdomain: string }>("/workers/subdomain");
if (!subdomain || !/^cf-doredis-d1-[a-z0-9]{8}$/.test(name) ||
    (await api<{ id: string }[]>("/workers/scripts")).some(w => w.id === name) !== weur) {
  throw new Error("Check workers.dev and the benchmark script name");
}
const dbName = name + (weur ? "-weur" : "");
const database = await api<Info>("/d1/database", {
  name: dbName, primary_location_hint: weur ? "weur" : "enam", read_replication: { mode: "auto" },
});
await Bun.write(nameFile, dbName);
const info = await api<Info>("/d1/database/" + database.uuid);
if (info.name !== dbName || info.read_replication.mode !== "auto") throw new Error("Check D1 replication");
if (!weur) {
  await Bun.write(dir + "/origin", "https://" + name + "." + subdomain + ".workers.dev");
  await Bun.write(dir + "/secrets.json", JSON.stringify({ BENCH_TOKEN: crypto.randomUUID() + crypto.randomUUID() }));
}
for (const region of regions) {
  const config = {
    name, main: resolve(import.meta.dir, "app.ts"), compatibility_date: "2026-12-01",
    compatibility_flags: ["global_fetch_strictly_public"], workers_dev: true, preview_urls: false,
    observability: { enabled: false }, placement: { region: "aws:" + region }, vars: { REGION: region, WEUR: weur },
    durable_objects: { bindings: [{ name: "DATABASE", class_name: "BenchmarkDB" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["BenchmarkDB"] }],
    d1_databases: [{ binding: "DB", database_name: dbName, database_id: database.uuid }],
  };
  await Bun.write(`${dir}/${prefix}${region}.json`, JSON.stringify(config, null, 2));
}
console.log("Verified D1 read replication mode", info.read_replication.mode);
