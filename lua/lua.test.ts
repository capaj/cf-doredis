import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { dispatch, registry, StorageFailure } from "../src/commands";
import type { Ctx } from "../src/commands/spec";
import { Store } from "../src/store";
import { type Reply, NULL, OK, array, bulk, encodeUtf8, integer, simple } from "../src/types";
import { FakeSqlStorage } from "../test/sqlite-adapter";
import { scriptCommands } from "./commands";

const module = new WebAssembly.Module(await Bun.file(import.meta.dir + "/lua.wasm").arrayBuffer());
const specs = new Map(scriptCommands(module).map(command => [command.name, command]));

function database(sql = new FakeSqlStorage()) {
  const writes: string[] = [];
  const ctx: Ctx = {
    sql, store: new Store(sql), commands: registry, now: Date.now(),
    conn: { protocol: 2, id: 1, name: null, db: 0, closeAfterReply: false },
    onWrite: name => writes.push(name),
  };
  const exec = (command: string, ...args: (Uint8Array | string | number)[]) => {
    const argv = [command, ...args].map(arg => arg instanceof Uint8Array ? arg : encodeUtf8(String(arg)));
    const run = specs.get(command.toLowerCase())?.handler ?? dispatch;
    return sql.db.transaction(() => run(ctx, argv))();
  };
  return { exec, sql, writes };
}

function err(reply: Reply) {
  expect(reply.kind).toEqual("error");
  return reply.kind === "error" ? reply.value : "";
}

describe("optional Lua 5.1 Wasm", () => {
  test("imports only dispatch and quota termination, caps linear memory", () => {
    expect(WebAssembly.Module.imports(module).map(i => i.module + "." + i.name).sort())
      .toEqual(["radish.dispatch", "radish.stop"]);
    const vm = new WebAssembly.Instance(module, {radish:{dispatch() {}, stop() {}}});
    const memory = vm.exports.memory as WebAssembly.Memory;
    expect(() => memory.grow(128)).toThrow();
  });

  test("binary arguments and RESP2 conversions", () => {
    const {exec} = database();
    const key = new Uint8Array([0x00, 0xff]);
    const value = new Uint8Array([0xff, 0, 0x80, 0x0d, 0x0a]);
    expect(exec("eval", `
      local a = redis.call('SET', KEYS[1], ARGV[1])
      return {a, redis.call('MGET', KEYS[1], KEYS[2]), false, true, -1.9, nil, 2}
    `, 2, key, "absent", value)).toEqual(array([OK, array([bulk(value), NULL]), NULL, integer(1), integer(-1)]));
    expect(exec("get", key)).toEqual(bulk(value));
    expect(exec("eval", "return redis.call('echo', 1.3333333333333333)", 0)).toEqual(bulk("1.3333333333333333"));
    expect(exec("eval", "return redis.call('ping')", 0)).toEqual(simple("PONG"));
  });

  test("SCRIPT LOAD validates without execution and EVALSHA survives fresh Store", () => {
    const {exec, sql} = database();
    const script = "return redis.call('INCR',KEYS[1])";
    const sha = createHash("sha1").update(script).digest("hex");
    expect(exec("SCRIPT", "LOAD", script)).toEqual(bulk(sha));
    expect(exec("get", "k")).toEqual(NULL);
    expect(database(sql).exec("EVALSHA", sha, 1, "k")).toEqual(integer(1));
    expect(exec("EVAL", script, 1, "k")).toEqual(integer(2));
    expect(exec("SCRIPT", "EXISTS", sha, "missing")).toEqual(array([integer(1), integer(0)]));
    expect(err(database().exec("EVALSHA", sha, 0))).toContain("NOSCRIPT");
    expect(exec("SCRIPT", "FLUSH")).toEqual(OK);
    expect(err(exec("EVALSHA", sha, 0))).toContain("NOSCRIPT");
    expect(err(exec("SCRIPT", "LOAD", "local ="))).toContain("compiling");
    expect(err(exec("eval", "return true", 1))).toContain("number of keys");
  });

  test("ordinary script errors commit preceding mutations and pcall returns an error object", () => {
    const {exec, writes} = database();
    const set = "redis.call('SET',KEYS[1], 'text'); ";
    expect(err(exec("eval", set + "error('stop')", 1, "k"))).toContain("stop");
    expect(exec("get", "k")).toEqual(bulk("text"));
    expect(err(exec("eval", set + "redis.call('INCR',KEYS[1])", 1, "x"))).toContain("not an integer");
    expect(exec("get", "x")).toEqual(bulk("text"));
    expect(writes).toEqual(["set", "set"]);
    expect(exec("eval", "return redis.pcall('INCR',KEYS[1]).err", 1, "k"))
      .toEqual(bulk("ERR value is not an integer or out of range"));
  });

  test("storage exceptions bypass protected calls and roll back all writes", () => {
    const {exec, sql} = database();
    sql.db.exec("CREATE TRIGGER reject_update BEFORE UPDATE ON meta BEGIN SELECT RAISE(FAIL,'disk'); END");
    const script = "redis.call('SET',KEYS[1], '1'); pcall(function() redis.pcall('INCR',KEYS[1]) end)";
    expect(() => exec("eval", script, 1, "k")).toThrow(StorageFailure);
    expect(database(sql).exec("get", "k")).toEqual(NULL);
  });

  test("instruction, memory, call, source, argument and cyclic reply limits", () => {
    const {exec} = database();
    expect(err(exec("eval", "pcall(function() while true do end end)", 0))).toContain("instruction limit");
    expect(err(exec("eval", "local s='a'; for i=1,26 do s=s..s end", 0))).toContain("memory limit");
    expect(err(exec("eval", "for i=1,65 do redis.pcall('PING') end", 0))).toContain("command limit");
    expect(err(exec("eval", " ".repeat(32769), 0))).toContain("32 KiB");
    expect(err(exec("eval", "", 0, new Uint8Array(262145)))).toContain("input limit");
    expect(err(exec("eval", "local a={};a[1]=a;return a", 0))).toContain("result limit");
    expect(exec("eval", "return math.floor(13.5)", 0)).toEqual(integer(13));
  });

  test("no host, loader, debug, implicit keys or recursive dispatch", () => {
    const {exec} = database();
    expect(err(exec("eval", "hidden=true", 0))).toContain("global variable");
    expect(exec("eval", "redis.hidden=true;return _VERSION", 0)).toEqual(bulk("Lua 5.1"));
    expect(exec("eval", "return redis.hidden", 0)).toEqual(NULL);
    expect(exec("eval", "return hidden or io or os or load or loadstring or loadfile or dofile or require or debug or package or coroutine or string.dump or getfenv or setmetatable", 0)).toEqual(NULL);
    expect(err(exec("eval", "\x1bLua", 0))).toContain("Binary");
    expect(err(exec("eval", "return redis.call('GET','secret')", 0))).toContain("undeclared");
    for (const command of ["EVAL", "SCRIPT", "FLUSHALL", "HELLO", "CONFIG", "KEYS", "PUBLISH"]) {
      expect(err(exec("eval", "return redis.call(ARGV[1])", 0, command))).toContain("unavailable");
    }
  });
});
