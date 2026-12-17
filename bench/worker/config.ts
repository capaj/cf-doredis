import { resolve } from "node:path";
import { mkdir } from "node:fs/promises";

export const targets = ["us-east-1", "us-west-2", "eu-central-1", "ap-southeast-1", "sa-east-1", "default"];
if (import.meta.main) {
  const name = Bun.argv[2];
  if (!name?.match(/^[a-z][a-z0-9-]{1,39}$/)) throw new Error("Provide the disposable database Worker name");
  await mkdir(".bench/edge", { recursive: true, mode: 0o700 });
  for (const target of targets) {
    const config = {
      name: name + "-" + target,
      main: resolve(import.meta.dir, "client.ts"),
      compatibility_date: "2026-12-01",
      compatibility_flags: ["global_fetch_strictly_public"],
      vars: { TARGET: target },
      workers_dev: true,
      preview_urls: false,
      observability: { enabled: false },
      durable_objects: { bindings: [{ name: "DATABASE", class_name: "RedisDO", script_name: name }] },
      ...(target === "default" ? {} : { placement: { region: "aws:" + target } }),
    };
    await Bun.write(`.bench/edge/${target}.json`, JSON.stringify(config, null, 2));
  }
}
