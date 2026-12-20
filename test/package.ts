import { $ } from "bun";
import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { version } from "../package.json";
import { startLocalWorker } from "../shim/local";

const cwd = await mkdtemp(join(tmpdir(), "cf-doredis-npm-"));
const config = join(cwd, "wrangler.jsonc");
const main = join(cwd, "index.ts");
const env = {...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true"};
const entry = `import { Redis } from "cf-doredis"
export default {
  async fetch(_request, env) {
    using db = Redis.fromBinding(env.REDIS.getByName("main"), {preconnect: true})
    if (db.stats.connections !== 1 || db.stats.messages !== 0) throw new Error("Expected an open RPC session")
    const count = await db.incr("visits")
    return Response.json({count})
  }
} satisfies ExportedHandler<Env>
`;
const workerConfig = `{
  // retain this
  "name": "consumer",
  "main": "index.ts",
  "compatibility_date": "2026-12-01",
}
`;

async function install() {
  const [pkg] = await $`npm pack --silent --json --pack-destination ${cwd}`.json();
  assert.equal(pkg.name, "cf-doredis");
  const files = new Set(pkg.files.map((file: {path:string}) => file.path));
  assert.ok(files.has("LICENSE") && files.has("dist/CLI-LICENSES.txt"));
  for (const path of files) assert.match(String(path), /^(?:LICENSE|README\.md|package\.json|dist\/.*(?:\.js|\.d\.ts|LICENSES\.txt))$/);
  await Bun.write(join(cwd, "package.json"), JSON.stringify({name:"consumer", private:true, type:"module"}));
  await $`npm install --offline --ignore-scripts --no-audit --no-fund ${"./" + pkg.filename}`.cwd(cwd).quiet();
  const installed = await Bun.file(join(cwd, "node_modules/cf-doredis/package.json")).json();
  assert.ok(!installed.private);
  assert.equal((await $`npx --offline cf-doredis --version`.cwd(cwd).text()).trim(), pkg.version);
  for (const target of Object.values(installed.exports) as {types:string; import:string}[]) {
    for (const path of [target.types, target.import]) assert.ok(files.has(path.slice(2)), path);
  }
  await Bun.write(config, workerConfig);
  await Bun.write(main, entry);
  await $`npx --offline cf-doredis init --dry-run`.cwd(cwd).quiet();
  assert.equal(await readFile(main, "utf8"), entry);
  assert.equal(await readFile(config, "utf8"), workerConfig);
  await $`npx --offline cf-doredis init`.cwd(cwd).quiet();
  const configured = await readFile(config, "utf8");
  assert.match(configured, /retain this/);
  const again = await $`npx --offline cf-doredis init`.cwd(cwd).text();
  assert.match(again, /Already configured/);
  assert.equal(await readFile(config, "utf8"), configured);
  assert.equal(await readFile(main, "utf8"), entry + 'export { RedisDO } from "cf-doredis";\n');
  console.log(`Installed ${pkg.name}@${pkg.version} (${pkg.size} bytes) and verified npx init`);
}

async function checkWorker() {
  const wrangler = resolve("node_modules/wrangler/bin/wrangler.js");
  const tsc = resolve("node_modules/typescript/bin/tsc");
  await $`node ${wrangler} types`.cwd(cwd).env(env).quiet();
  await Bun.write(join(cwd, "imports.ts"), `
    import { Redis } from "cf-doredis/client"
    import { RedisDO } from "cf-doredis/bridge"
    import { Redis as NetworkRedis } from "cf-doredis/bridge/client"
    import { startShim } from "cf-doredis/bridge/tcp"
    export { Redis, RedisDO, NetworkRedis, startShim }
  `);
  await $`node ${tsc} --noEmit --target es2022 --lib es2022 --module esnext --moduleResolution bundler --strict index.ts imports.ts worker-configuration.d.ts`.cwd(cwd);
  await $`node ${wrangler} deploy --dry-run --minify`.cwd(cwd).env(env).quiet();
  const worker = await startLocalWorker(main, {}, config, join(cwd, ".wrangler/state"));
  try {
    for (const count of [1, 2]) {
      const result = await fetch(worker.url);
      assert.equal(result.status, 200);
      assert.deepEqual(await result.json(), {count});
    }
  } finally {
    await worker.stop();
  }
  console.log("Generated Wrangler types, strict ES2022 typecheck, Worker bundle and local RPC passed");
}

async function checkBridge() {
  await symlink(resolve("node_modules/wrangler"), join(cwd, "node_modules/wrangler"), "junction");
  const bin = join(cwd, "node_modules/cf-doredis/dist/cli.js");
  const cli = Bun.spawn(["node", bin, "connect", "--binding", "REDIS", "--db", "main", "--port", "0"], {
    cwd, stdout:"pipe", stderr:"inherit", env, timeout: 30000,
  });
  try {
    const reader = cli.stdout.getReader();
    let output = "";
    for (;;) {
      const {done, value} = await reader.read();
      if (done) throw new Error("TCP bridge failed to start");
      output += new TextDecoder().decode(value);
      const port = output.match(/listening\s+127\.0\.0\.1:(\d+)\s/)?.[1];
      if (!port) continue;
      const client = new Bun.RedisClient("redis://127.0.0.1:" + port);
      try {
        assert.equal(await client.get("visits"), "2");
        const info = await client.send("INFO", ["server"]);
        assert.ok(String(info).split("\r\n").includes(`doredis_version:${version}`));
      } finally {
        client.close();
      }
      break;
    }
  } finally {
    cli.kill();
    await cli.exited;
  }
  console.log("Installed connect command read the same SQLite database");
}

try {
  await install();
  await checkWorker();
  await checkBridge();
} finally {
  await rm(cwd, {force:true, recursive:true});
}
