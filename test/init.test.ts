import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse as jsonc } from "jsonc-parser";
import { parse as toml } from "smol-toml";
import { configure } from "../cli/config";
import { initialize } from "../cli/init";

let cwd: string;
beforeEach(() => { cwd = mkdtempSync(join(tmpdir(), "doredis-init-")) });
afterEach(() => rmSync(cwd, {force: true, recursive: true}));

const read = (file: string) => readFileSync(join(cwd, file), "utf8");
const write = (file: string, value: string) => writeFileSync(join(cwd, file), value);
const config = "wrangler.jsonc";
const main = "worker.ts";
const handler = "export default { fetch() { return new Response('ok') } };";
const registration = 'export { RedisDO } from "cf-doredis";';
const binding = {name: "REDIS", class_name: "RedisDO"};
const sqlite = {type: "durable-object", storage: "sqlite"};

test("init previews, preserves comments and line endings, and does nothing on a second invocation", () => {
  const input = '\uFEFF{\r\n\t// my Worker\r\n\t"main": "worker.ts",\r\n\t"vars": { "MESSAGE": "hi" },\r\n}\r\n';
  const code = "// " + registration + "\r\n" + handler;
  write(config, input);
  write(main, code);
  const plan = {binding: "REDIS", files: [config, main]};
  expect(initialize(cwd, {dryRun: true})).toEqual(plan);
  expect(read(config)).toBe(input);
  expect(read(main)).toBe(code);
  expect(initialize(cwd)).toEqual(plan);
  const updated = read(config);
  expect(updated).toContain("\uFEFF{\r\n\t// my Worker");
  expect(updated).not.toMatch(/(?<!\r)\n/);
  expect(jsonc(updated.slice(1))).toEqual({
    main, vars: {MESSAGE: "hi"}, durable_objects: {bindings: [binding]}, exports: {RedisDO: sqlite},
  });
  expect(read(main)).toBe(code + "\r\n" + registration + "\r\n");
  expect(initialize(cwd).files).toEqual([]);
  expect(read(config)).toBe(updated);
  expect(readdirSync(cwd).sort()).toEqual([main, config]);
});

test("JSON and a nested configuration preserve previous bindings and append a unique migration", () => {
  mkdirSync(join(cwd, "app"));
  const file = "app/custom.json";
  const previous = {name: "OTHER", class_name: "Old"};
  const migration = {tag: "v2", new_sqlite_classes: ["Old"]};
  write(file, JSON.stringify({
    main: "app.js", migrations: [migration], durable_objects: {bindings: [previous]},
  }));
  write("app/app.js", handler);
  expect(initialize(cwd, {binding: "CACHE", config: file}).files).toEqual([file, "app/app.js"]);
  const updated = JSON.parse(read(file));
  expect(updated.migrations).toEqual([migration, {tag: "v3", new_sqlite_classes: ["RedisDO"]}]);
  expect(updated.durable_objects.bindings).toEqual([previous, {...binding, name: "CACHE"}]);
  expect(updated.exports).toBeUndefined();
  expect(initialize(cwd, {config: file})).toEqual({binding: "CACHE", files: []});
});

test("uses a named environment's entrypoint and retains inherited class declarations", () => {
  const env = {staging: {main: "staging.ts"}, production: {vars: {REDIS: "unrelated"}}};
  write(config, JSON.stringify({main, exports: {Other: sqlite}, env}));
  write("staging.ts", handler);
  write(main, handler);
  initialize(cwd, {env: "staging"});
  const result = JSON.parse(read(config));
  expect(result.exports).toEqual({Other: sqlite});
  expect(result.durable_objects).toBeUndefined();
  expect(result.env.staging.exports).toEqual({Other: sqlite, RedisDO: sqlite});
  expect(result.env.staging.durable_objects.bindings).toEqual([binding]);
  expect(result.env.production).toEqual(env.production);
  expect(read(main)).toBe(handler);
  expect(read("staging.ts")).toContain(registration);
  expect(initialize(cwd, {env: "staging"}).files).toEqual([]);
  expect(() => initialize(cwd, {env: "typo"})).toThrow("Unknown Wrangler environment");
});

test("named environment can inherit existing SQLite migration without duplicating history", () => {
  const input = {main, migrations: [{tag:"v1", new_sqlite_classes: ["RedisDO"]}], env: {dev: {}}};
  const output = JSON.parse(configure(JSON.stringify(input), false, "TEST", "dev").text);
  expect(output.env.dev).toEqual({durable_objects:{bindings:[{...binding, name: "TEST"}]}});
  expect(output.migrations).toEqual(input.migrations);
});

for (const legacy of [false, true]) {
  test("preserves TOML comments and " + (legacy ? "inline arrays" : "tables"), () => {
    const file = "wrangler.toml";
    const text = 'main = "worker.ts"\n# retain me\n' + (legacy
      ? 'migrations = [{ tag = "v1", new_classes = ["Old"] }]\n[durable_objects]\nbindings = [ { name = "OTHER", class_name = "Old" }, ]\n'
      : '[[durable_objects.bindings]]\nname = "OTHER"\nclass_name = "Old"\n[exports.Old]\ntype = "durable-object"\nstorage = "sqlite"\n');
    write(file, text);
    write(main, handler);
    initialize(cwd);
    expect(read(file)).toContain("# retain me");
    const result = toml(read(file));
    expect(result.durable_objects).toEqual({bindings: [{name:"OTHER", class_name:"Old"}, binding]});
    if (legacy) {
      expect(result.migrations).toEqual([{tag:"v1",new_classes:["Old"]},{tag:"v2",new_sqlite_classes:["RedisDO"]}]);
      expect(result.exports).toBeUndefined();
    } else {
      expect(result.exports).toEqual({Old:sqlite, RedisDO:sqlite});
    }
    expect(initialize(cwd).files).toEqual([]);
  });
}

test("recognizes direct, aliased and bridge exports without appending duplicates", () => {
  for (const code of [
    registration, "export * from 'cf-doredis';", 'export { RedisDO } from "cf-doredis/bridge";',
    'import { RedisDO as Obj } from "cf-doredis"; export { Obj as RedisDO }',
  ]) {
    write(config, JSON.stringify({main}));
    write(main, code);
    expect(initialize(cwd).files).toEqual([config]);
    expect(read(main)).toBe(code);
  }
});

test("fails before writing the config when the entrypoint is missing or has a conflicting export", () => {
  const input = JSON.stringify({main});
  write(config, input);
  expect(() => initialize(cwd)).toThrow();
  for (const code of ["export class RedisDO {}", "export { RedisDO } from './old';",
    "export type { RedisDO } from 'cf-doredis';", "export { Redis as RedisDO } from 'cf-doredis';"]) {
    write(main, code);
    expect(() => initialize(cwd)).toThrow("already exports");
    expect(read(config)).toBe(input);
    expect(read(main)).toBe(code);
  }
});

test("never patches a Worker supplied by a dependency", () => {
  const file = "node_modules/router/worker.js";
  mkdirSync(join(cwd, "node_modules/router"), {recursive: true});
  const input = JSON.stringify({main: file});
  write(config, input);
  write(file, handler);
  expect(() => initialize(cwd)).toThrow("node_modules");
  expect(read(config)).toBe(input);
  expect(read(file)).toBe(handler);
});

test("rejects binding collisions, mixed configurations and incompatible class history", () => {
  write(main, handler);
  for (const extra of [
    {vars: {REDIS: "taken"}}, {kv_namespaces: [{binding:"REDIS"}]}, {ai: {binding:"REDIS"}},
    {durable_objects:{bindings:[{...binding, script_name:"remote"}]}},
    {durable_objects:{bindings:[{...binding, class_name:"AnotherDO"}]}},
    {durable_objects:{bindings:[binding, binding]}}, {durable_objects:{bindings:{}}},
    {exports: {RedisDO:{...sqlite, state:"deleted"}}}, {exports: {RedisDO:{...sqlite,storage:"legacy-kv"}}},
    {migrations: [], exports:{}}, {migrations: [{tag:"v1",new_classes:["RedisDO"]}]},
    {migrations: null}, {exports: null},
    {migrations: ["v1", "v2"].map(tag => ({tag, new_sqlite_classes:["RedisDO"]}))},
    {migrations: [{tag:"v1",deleted_classes:["RedisDO"]}]},
    {migrations: [{tag:"v1",renamed_classes:[{from:"Old", to:"RedisDO"}]}]},
  ]) {
    const input = JSON.stringify({main,...extra});
    write(config, input);
    expect(() => initialize(cwd)).toThrow();
    expect(read(config)).toBe(input);
    expect(read(main)).toBe(handler);
  }
});

test("rejects invalid configuration, ambiguous discovery and malformed options", () => {
  expect(() => initialize(cwd)).toThrow("No Wrangler configuration");
  write(main, handler);
  for (const text of ['{"main":', '{"main":"a","main":"worker.ts"}', '{}']) {
    write(config, text);
    expect(() => initialize(cwd)).toThrow();
    expect(read(config)).toBe(text);
  }
  write(config, JSON.stringify({main}));
  expect(() => initialize(cwd, {binding:"bad-name"})).toThrow("valid binding name");
  write("wrangler.toml", 'main = "worker.ts"');
  expect(() => initialize(cwd)).toThrow("Multiple");
  expect(read(main)).toBe(handler);
});
