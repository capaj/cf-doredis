import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const name = Bun.argv[2];
if (!name?.match(/^cf-doredis-in-[a-z0-9]{10}$/)) throw new Error("Use a fresh cf-doredis-in-xxxxxxxxxx deployment name");
await mkdir(".bench/inside", { recursive: true, mode: 0o700 });
for (const owner of [true, false]) {
  const entry = owner ? "owner" : "app";
  const config = {
    name: owner ? name : name + "-app",
    main: resolve(import.meta.dir, entry + ".ts"),
    compatibility_date: "2026-12-01",
    compatibility_flags: ["global_fetch_strictly_public"],
    workers_dev: true,
    preview_urls: false,
    observability: { enabled: false },
    durable_objects: { bindings: [
      { name: "DATABASE", class_name: "BenchmarkDB", ...(!owner && { script_name: name }) },
    ] },
    ...(owner && { migrations: [{ tag: "v1", new_sqlite_classes: ["BenchmarkDB"] }] }),
  };
  await Bun.write(`.bench/inside/${entry}.json`, JSON.stringify(config, null, 2));
}
