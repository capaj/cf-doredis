import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { regions } from "./cases";

const name = Bun.argv[2];
if (!name?.match(/^cf-doredis-duel-[a-z0-9]{8}$/)) throw new Error("Provide a fresh cf-doredis-duel-xxxxxxxx name");
await mkdir(".bench/duel", { recursive: true, mode: 0o700 });
for (const region of regions) {
  const config = {
    name,
    main: resolve(import.meta.dir, "app.ts"),
    compatibility_date: "2026-12-01",
    compatibility_flags: ["global_fetch_strictly_public"],
    workers_dev: true,
    preview_urls: false,
    observability: { enabled: false },
    placement: { region: "aws:" + region },
    vars: { REGION: region },
    durable_objects: { bindings: [{ name: "DATABASE", class_name: "BenchmarkDB" }] },
    migrations: [{ tag: "v1", new_sqlite_classes: ["BenchmarkDB"] }],
  };
  await Bun.write(`.bench/duel/${region}.json`, JSON.stringify(config, null, 2));
}
