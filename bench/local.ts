import { $ } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const upstream = "98768e8124ca24ec3f76211daa45290392f6eefa";
export async function prepareBaseline() {
  const sha = (await $`git rev-parse f9bd505287cf8f3f137b407ca8735c21fbee4892^{commit}`.text()).trim();
  const tree = (await $`git rev-parse ${sha}:src`.text()).trim();
  if (tree !== "8ca9398835d024e39c4bcc013d90486170f67b32") throw new Error("Unrecognized baseline");
  await $`mkdir -p .baseline && git archive ${sha} src test shim | tar -xf - -C .baseline`;
}

export async function local(target: "original" | "optimized" | "lua", port: number) {
  if (target === "original") await prepareBaseline();
  const folder = await mkdtemp(join(tmpdir(), "radish-"));
  const token = crypto.randomUUID();
  const url = "http://127.0.0.1:" + port;
  const config = target === "original" ? "bench/original.jsonc" : target === "lua" ? "lua/wrangler.jsonc" : "wrangler.jsonc";
  const proc = Bun.spawn(["node", "node_modules/wrangler/bin/wrangler.js", "dev", "--local", "--config", config,
    "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", "0", "--persist-to", folder,
    "--var", "RADISH_AUTH_TOKEN:" + token, "--var", "RADISH_METRICS:1", "--show-interactive-dev-session=false"],
    { stdout:"ignore", stderr:"inherit", env:{...process.env, WRANGLER_HIDE_BANNER:"true", WRANGLER_SEND_METRICS:"false"} });
  async function stop() {
    proc.kill();
    await proc.exited;
    await rm(folder, {recursive:true,force:true});
  }
  for (let i=0; i<200 && proc.exitCode === null; i++) {
    await Bun.sleep(100);
    if ((await fetch(url + "/health").catch(() => null))?.ok) return { url, token, stop };
  }
  await stop();
  throw new Error("Wrangler failed to start");
}
