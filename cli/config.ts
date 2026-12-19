import { applyEdits, getNodeValue, modify, parseTree, printParseErrorCode, type Node, type ParseError } from "jsonc-parser/lib/esm/main.js";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { isDeepStrictEqual } from "node:util";

type Table = Record<string, unknown>;
type Edit = { path: string[]; value: Table | Table[]; append?: boolean };
const redis = "RedisDO";

function table(value: unknown, key: string): Table {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Expected an object at ${key}`);
  return value as Table;
}

function list(value: unknown, key: string) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`Expected an array at ${key}`);
  return value.map(item => table(item, key));
}

function checkKeys(node: Node) {
  if (node.type === "object") {
    const keys = new Set<string>();
    for (const property of node.children ?? []) {
      const key = property.children![0]!.value;
      if (keys.has(key)) throw new Error(`Duplicate Wrangler configuration key "${key}"`);
      keys.add(key);
    }
  }
  for (const child of node.children ?? []) checkKeys(child);
}

function parse(text: string, toml: boolean): Table {
  if (toml) return parseToml(text);
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, {allowTrailingComma: true});
  const first = errors[0];
  if (first) throw new Error(`Invalid Wrangler JSON at offset ${first.offset} (${printParseErrorCode(first.error)})`);
  if (!root || root.type !== "object") throw new Error("Expected a Wrangler configuration object");
  checkKeys(root);
  return getNodeValue(root);
}

function occupied(config: Table, name: string) {
  const hasBinding = (item: unknown) =>
    !!item && typeof item === "object" && "binding" in item && item.binding === name;
  return Object.hasOwn(config.vars ?? {}, name) ||
    Object.values(config).some(value => Array.isArray(value) ? value.some(hasBinding) : hasBinding(value)) ||
    list((config.queues as Table | undefined)?.producers, "queues.producers").some(hasBinding) ||
    list((config.unsafe as Table | undefined)?.bindings, "unsafe.bindings").some(v => v.name === name);
}

function bindingPlan(config: Table, requested: string | undefined, edits: Edit[]) {
  const objects = config.durable_objects === undefined ? {} : table(config.durable_objects, "durable_objects");
  const bindings = list(objects.bindings, "durable_objects.bindings");
  const local = (v: Table) => v.class_name === redis && v.script_name === undefined && v.environment === undefined;
  const name = requested ?? bindings.find(local)?.name ?? "REDIS";
  if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error("Provide a valid binding name, for example --binding REDIS");
  }
  const matches = bindings.filter(v => v.name === name);
  if (matches.length > 1 || matches.some(v => !local(v)) || occupied(config, name)) {
    throw new Error(`Binding ${name} is already in use. Choose another name with --binding`);
  }
  if (!matches.length) edits.push({
    path: ["durable_objects", "bindings"], value: {name, class_name: redis}, append: true,
  });
  return name;
}

function storagePlan(scope: Table, root: Table, edits: Edit[]) {
  const migrations = scope.migrations === undefined ? root.migrations : scope.migrations;
  const declared = scope.exports === undefined ? root.exports : scope.exports;
  if (migrations !== undefined && declared !== undefined) {
    throw new Error("Wrangler cannot use both exports and migrations. Resolve the conflict before running init");
  }
  if (migrations === undefined) {
    const classes = declared === undefined ? {} : table(declared, "exports");
    if (Object.hasOwn(classes, redis)) {
      const entry = table(classes[redis], "exports.RedisDO");
      if (entry.type !== "durable-object" || entry.storage !== "sqlite" ||
          (entry.state !== undefined && entry.state !== "created")) {
        throw new Error("RedisDO already has an incompatible export. Check its storage and state");
      }
      return;
    }
    const value = {type: "durable-object", storage: "sqlite"};
    edits.push(scope.exports === undefined && declared !== undefined
      ? {path: ["exports"], value: {...classes, [redis]: value}}
      : {path: ["exports", redis], value});
    return;
  }

  const history = list(migrations, "migrations");
  const tags = new Set<string>();
  let created = false;
  for (const step of history) {
    if (typeof step.tag !== "string" || !step.tag || tags.has(step.tag)) throw new Error("Invalid or duplicate migration tag");
    tags.add(step.tag);
    const includes = (key: string) => {
      if (step[key] === undefined) return false;
      if (!Array.isArray(step[key])) throw new Error(`Invalid migrations.${key}`);
      return step[key].includes(redis);
    };
    if (includes("new_classes") || includes("deleted_classes") ||
        [...list(step.renamed_classes, "renamed_classes"), ...list(step.transferred_classes, "transferred_classes")]
          .some(change => change.from === redis || change.to === redis)) {
      throw new Error("RedisDO has a legacy or changed namespace. Check the migration history before adding it");
    }
    if (includes("new_sqlite_classes")) {
      if (created) throw new Error("Duplicate RedisDO creation in the migration history");
      created = true;
    }
  }
  if (created) return;
  let version = history.length + 1;
  while (tags.has("v" + version)) version++;
  const step = {tag: "v" + version, new_sqlite_classes: [redis]};
  edits.push(scope.migrations === undefined
    ? {path: ["migrations"], value: [...history, step]}
    : {path: ["migrations"], value: step, append: true});
}

function tomlEdit(source: string, edit: Edit, eol: string, expected: Table) {
  let nested: unknown = edit.append ? [edit.value] : edit.value;
  for (const key of [...edit.path].reverse()) nested = {[key]: nested};
  const addition = stringifyToml(nested as Table).trimEnd().replaceAll("\n", eol);
  const updated = source + (source.endsWith("\n") ? eol : eol + eol) + addition + eol;
  function matches(candidate: string) {
    try { return isDeepStrictEqual(parseToml(candidate), expected) }
    catch { return false }
  }
  if (matches(updated)) return updated;
  if (edit.append) {
    const item = "{ " + stringifyToml(edit.value as Table).trim().replaceAll("\n", ", ") + " }";
    for (const end of source.matchAll(/\]/g)) {
      for (const separator of [", ", " "]) {
        const candidate = source.slice(0, end.index) + separator + item + source.slice(end.index);
        if (matches(candidate)) return candidate;
      }
    }
  }
  throw new Error(`Cannot safely edit ${edit.path.join(".")} in TOML. Use a standard table for this section`);
}

export function configure(input: string, toml: boolean, requested?: string, environment?: string) {
  const bom = input.startsWith("\uFEFF") ? "\uFEFF" : "";
  let source = input.slice(bom.length);
  const config = parse(source, toml);
  let scope = config;
  if (environment !== undefined) {
    const env = table(config.env ?? {}, "env");
    if (!Object.hasOwn(env, environment)) throw new Error(`Unknown Wrangler environment "${environment}"`);
    scope = table(env[environment], "env." + environment);
  }
  const main = scope.main ?? config.main;
  if (typeof main !== "string" || !main) throw new Error("Set main in your Wrangler configuration to your Worker entrypoint");
  const edits: Edit[] = [];
  const binding = bindingPlan(scope, requested, edits);
  storagePlan(scope, config, edits);
  const indent = source.match(/^([ \t]+)"/m)?.[1] ?? "  ";
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const formattingOptions = {insertSpaces: !indent.includes("\t"), tabSize: indent.length, eol};
  for (const edit of edits) {
    const path = environment === undefined ? edit.path : ["env", environment, ...edit.path];
    let parent = config;
    for (const part of path.slice(0, -1)) {
      if (!Object.hasOwn(parent, part)) parent[part] = Object.create(null);
      parent = table(parent[part], part);
    }
    const last = path.at(-1)!;
    const value = getNodeValue(parseTree(JSON.stringify(edit.value))!);
    parent[last] = edit.append ? [...list(parent[last], last), value] : value;
    const jsonPath = edit.append ? [...path, -1] : path;
    source = toml ? tomlEdit(source, {...edit, path}, eol, config)
      : applyEdits(source, modify(source, jsonPath, edit.value, {formattingOptions}));
  }
  if (!isDeepStrictEqual(config, parse(source, toml))) throw new Error("Wrangler configuration verification failed");
  return {main, binding, text: bom + source};
}
