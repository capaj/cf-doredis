import { $ } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const upstream = "98768e8124ca24ec3f76211daa45290392f6eefa";
export async function prepareBaseline() {
  let sha = "f9bd505287cf8f3f137b407ca8735c21fbee4892";
  if ((await $`git cat-file -e ${sha}`.quiet().nothrow()).exitCode) {
    sha = upstream;
    await $`git fetch --depth=1 --no-tags https://github.com/Dhravya/radish.git ${sha}`;
  }
  const trees = (await $`git rev-parse ${sha}:src ${sha}:test`.text()).trim().split("\n");
  if (trees[0] !== "8ca9398835d024e39c4bcc013d90486170f67b32" ||
      trees[1] !== "9aec66760bb9b695742f5dc9dd3f500f024861eb") throw new Error("Unrecognized baseline");
  await $`mkdir -p .baseline && git archive ${sha} src test/local-server.ts test/sqlite-adapter.ts | tar -xf - -C .baseline`;
}

export async function local(target: "original" | "optimized" | "lua" | "layout" | "native", port: number, scoped = false, layout?: "integer" | "blob") {
  if (target === "original") await prepareBaseline();
  const folder = await mkdtemp(join(tmpdir(), "doredis-"));
  const token = crypto.randomUUID();
  const url = "http://127.0.0.1:" + port;
  const config = target === "layout" || target === "native" || target === "original"
    ? "bench/" + target + ".jsonc" : target === "lua" ? "lua/wrangler.jsonc" : "wrangler.bridge.jsonc";
  const credentials = scoped ? ["--var", "DOREDIS_DATABASE_TOKENS:" + JSON.stringify({alpha:token,beta:crypto.randomUUID()})]
    : ["--var", "DOREDIS_AUTH_TOKEN:" + token];
  const proc = Bun.spawn(["node", "node_modules/wrangler/bin/wrangler.js", "dev", "--local", "--config", config,
    "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", "0", "--persist-to", folder,
    ...credentials, "--var", "DOREDIS_METRICS:1", ...(layout ? ["--var", "DOREDIS_META_LAYOUT:" + layout] : []),
    "--show-interactive-dev-session=false"],
    { stdout:"ignore", stderr:"inherit", env:{...process.env, WRANGLER_HIDE_BANNER:"true", WRANGLER_SEND_METRICS:"false"} });
  async function stop() {
    proc.kill();
    await proc.exited;
    await rm(folder, {recursive:true,force:true});
  }
  for (let i=0; i<200 && proc.exitCode === null; i++) {
    await Bun.sleep(100);
    if ((await fetch(url + "/health").catch(() => null))?.ok) return { url, token, stop, pid:proc.pid };
  }
  await stop();
  throw new Error("Wrangler failed to start");
}
