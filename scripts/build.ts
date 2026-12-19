import { $ } from "bun";
import { chmod, rm } from "node:fs/promises";

await rm("dist", {recursive: true, force: true});
await $`tsc -p tsconfig.build.json`;
const cli = await Bun.build({
  entrypoints: ["cli/index.ts"],
  target: "node",
  format: "esm",
  minify: true,
});
if (!cli.success) throw new AggregateError(cli.logs, "Failed to build cf-doredis CLI");
await Bun.write("dist/cli.js", cli.outputs[0]!);
await chmod("dist/cli.js", 0o755);

const licenses = ["es-module-lexer/LICENSE", "jsonc-parser/LICENSE.md", "smol-toml/LICENSE"];
const notices = await Promise.all(licenses.map(async path =>
  path.split("/")[0] + "\n\n" + await Bun.file("node_modules/" + path).text()));
await Bun.write("dist/CLI-LICENSES.txt", notices.join("\n\n"));
