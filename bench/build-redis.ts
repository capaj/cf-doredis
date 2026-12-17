import { $ } from "bun";
import { mkdir } from "node:fs/promises";

const release = "redis-7.4.11";
const hash = "3c266ece0abd54ed3b1c912c6eb86b7508cf382cb690ee6649d3843f018f6357";
const response = await fetch("https://download.redis.io/releases/" + release + ".tar.gz");
if (!response.ok) throw new Error("Redis download failed with HTTP " + response.status);
const archive = await response.arrayBuffer();
if (Bun.CryptoHasher.hash("sha256",archive,"hex") !== hash) throw new Error("Unexpected Redis archive hash");
await mkdir(".bench", {recursive:true});
await Bun.write(".bench/redis.tar.gz", archive);
await $`tar -xzf .bench/redis.tar.gz -C .bench`;
await $`make -C .bench/${release} -j4 BUILD_TLS=no MALLOC=libc OPTIMIZATION=-O2 redis-server`;
await $`.bench/${release}/src/redis-server --version`;
