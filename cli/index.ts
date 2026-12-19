#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { version } from "../package.json";
import { initialize } from "./init.js";

const help = `cf-doredis

  npx cf-doredis init [--config path] [--binding REDIS] [--env name] [--dry-run]
  npx cf-doredis connect --binding REDIS [--db main] [--port 6379]

init registers a SQLite Durable Object and re-exports RedisDO from an existing Worker.
It reads wrangler.jsonc, wrangler.json or wrangler.toml. Use --dry-run to preview changes.
connect starts the optional TCP bridge and requires Bun. Use connect --help for details.`;

function init(args: string[]) {
  const {values} = parseArgs({args, options: {
    config: {type: "string", short: "c"},
    binding: {type: "string", short: "b"},
    env: {type: "string", short: "e"},
    "dry-run": {type: "boolean", default: false},
  }});
  const {"dry-run": dryRun, ...options} = values;
  const {binding, files} = initialize(process.cwd(), {...options, dryRun});
  const status = dryRun ? "Would update" : "Updated";
  console.log(files.length ? status + " " + files.join(", ") : "Already configured");
  console.log(`RedisDO uses SQLite via env.${binding}`);
  if (dryRun) return;
  console.log("For TypeScript, regenerate bindings with npx wrangler types" +
    (values.config ? " --config " + JSON.stringify(values.config) : "") +
    (values.env ? " --env " + JSON.stringify(values.env) : ""));
  console.log(`\nImport { Redis } from "cf-doredis" and use it inside your Worker handler\n\n  using db = Redis.fromBinding(env.${binding}.getByName("main"))\n  await db.incr("visits")`);
}

function connect(args: string[]) {
  const shim = import.meta.url.endsWith(".ts") ? "../shim/tcp-shim.ts" : "./shim/tcp-shim.js";
  const child = spawn("bun", [fileURLToPath(new URL(shim, import.meta.url)), ...args], {stdio: "inherit"});
  child.on("error", err => {
    console.error("Could not start the TCP bridge. Install Bun to use connect.", err.message);
    process.exitCode = 1;
  });
  const stop = () => child.kill("SIGTERM");
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  child.on("exit", code => { process.exitCode = code ?? 1 });
}

const [command, ...args] = process.argv.slice(2);
try {
  if (command === "connect") connect(args);
  else if (command === "--version" || command === "-v") console.log(version);
  else if (!command || command === "--help" || command === "-h" || args.includes("--help") || args.includes("-h")) {
    console.log(help);
  } else if (command === "init") init(args);
  else if (command.startsWith("--")) connect([command, ...args]);
  else throw new Error(`Unknown command "${command}". Run cf-doredis --help`);
} catch (error) {
  console.error("cf-doredis", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
