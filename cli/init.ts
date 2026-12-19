import { existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { parse } from "es-module-lexer/js";
import { configure } from "./config.js";

type Options = { config?: string; binding?: string; env?: string; dryRun?: boolean };
type Change = { path: string; before: string; after: string };

function workerExport(source: string) {
  const [, exports] = parse(source);
  const supported = (name: string) => name === "cf-doredis" || name === "cf-doredis/bridge";
  for (const entry of exports) {
    if (entry.type === "reexport-all") {
      if (!entry.typeOnly && supported(entry.from)) return source;
      continue;
    }
    if (entry.name !== "RedisDO") continue;
    if (entry.type === "reexport" && !entry.typeOnly && entry.importName === "RedisDO" && supported(entry.from)) {
      return source;
    }
    throw new Error("The Worker already exports a different RedisDO. Resolve the name conflict before running init");
  }
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const newline = source && !source.endsWith("\n") ? eol : "";
  return source + newline + 'export { RedisDO } from "cf-doredis";' + eol;
}

function findConfig(cwd: string, config?: string) {
  if (config !== undefined) return resolve(cwd, config);
  const files = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"]
    .map(name => join(cwd, name)).filter(path => existsSync(path));
  if (!files.length) throw new Error("No Wrangler configuration found. Run init inside a Worker project or pass --config");
  if (files.length > 1) throw new Error("Multiple Wrangler configurations found. Choose one with --config");
  return files[0]!;
}

function apply(changes: Change[]) {
  const staged: { path: string; before: string; temp: string }[] = [];
  let written = 0;
  try {
    for (const {path, before, after} of changes) {
      const temp = path + ".doredis-" + randomUUID();
      writeFileSync(temp, after, {flag: "wx", mode: statSync(path).mode});
      staged.push({path, before, temp});
    }
    for (const {path, before, temp} of staged) {
      if (readFileSync(path, "utf8") !== before) throw new Error(`${path} changed while running init`);
      renameSync(temp, path);
      written++;
    }
  } catch (error) {
    for (const change of staged.slice(0, written)) writeFileSync(change.path, change.before);
    throw error;
  } finally {
    for (const change of staged) rmSync(change.temp, {force: true});
  }
}

export function initialize(cwd: string, options: Options = {}) {
  const config = realpathSync(findConfig(cwd, options.config));
  const format = extname(config);
  if (![".jsonc", ".json", ".toml"].includes(format)) throw new Error("Use a Wrangler JSONC, JSON or TOML file");
  const input = readFileSync(config, "utf8");
  const result = configure(input, format === ".toml", options.binding, options.env);
  const main = realpathSync(resolve(dirname(config), result.main));
  if (main.split(sep).includes("node_modules")) {
    throw new Error("Cannot edit a dependency in node_modules. Re-export RedisDO from your own Worker entrypoint");
  }
  if (!/\.(?:[jt]sx?|m[jt]s)$/.test(main) || /\.d\.m?ts$/.test(main)) {
    throw new Error("Expected main to be a JavaScript or TypeScript Worker module");
  }
  const code = readFileSync(main, "utf8");
  const changes = [
    {path: config, before: input, after: result.text},
    {path: main, before: code, after: workerExport(code)},
  ].filter(change => change.before !== change.after);
  if (!options.dryRun) apply(changes);
  return {binding: result.binding, files: changes.map(change => relative(cwd, change.path))};
}
