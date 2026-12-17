import { dispatch, isWrite, keysOf } from "../src/commands";
import type { Ctx } from "../src/commands/spec";
import { formatDouble } from "../src/dtoa";
import { byteKey } from "../src/store";
import {
  type Command, type Reply, NULL, array, bulk, decodeUtf8, encodeUtf8, error, integer, simple,
} from "../src/types";

const allowed = new Set([
  "ping", "echo", "get", "set", "setnx", "setex", "psetex", "getdel", "getex", "mget", "mset",
  "incr", "incrby", "decr", "decrby", "strlen", "type", "del", "exists", "ttl", "pttl",
  "expire", "pexpire", "expireat", "pexpireat", "persist",
  "hget", "hset", "hexists", "hlen", "hincrby", "hdel", "sadd", "sismember", "scard",
  "zadd", "zscore", "zcard",
]);

const NIL = 0, BOOLEAN = 1, NUMBER = 3, STRING = 4, TABLE = 5;
const MIB = 1024 * 1024;

interface Bridge {
  memory: WebAssembly.Memory;
  init(): number;
  scratch(): number;
  compile(L: number, length: number): number;
  install(L: number, keys: number): void;
  status(L: number, err: number): void;
  field(L: number, err: number): void;
  bytes(L: number, index: number): number;
  lua_gettop(L: number): number;
  lua_settop(L: number, index: number): void;
  lua_checkstack(L: number, size: number): number;
  lua_type(L: number, index: number): number;
  lua_tonumber(L: number, index: number): number;
  lua_toboolean(L: number, index: number): number;
  lua_objlen(L: number, index: number): number;
  lua_pushnumber(L: number, value: number): void;
  lua_pushboolean(L: number, value: number): void;
  lua_pushlstring(L: number, pointer: number, length: number): void;
  lua_createtable(L: number, array: number, hash: number): void;
  lua_rawseti(L: number, index: number, i: number): void;
  lua_rawgeti(L: number, index: number, i: number): void;
  lua_pcall(L: number, nargs: number, results: number, errors: number): number;
}

export class ScriptLimit extends Error {}

export class Lua {
  private readonly vm: Bridge;
  private readonly state: number;
  private readonly scratch: number;
  private readonly declared: Set<string>;
  private remaining = 2 * MIB;
  private items = 2048;
  private calls = 64;

  constructor(module: WebAssembly.Module, private readonly ctx: Ctx, keys: Command) {
    this.declared = new Set(keys.map(byteKey));
    const instance = new WebAssembly.Instance(module, {
      radish: {
        stop(reason: number): never {
          throw new ScriptLimit(reason ? "memory" : "instruction");
        },
        dispatch: (protectedCall: number) => this.invoke(protectedCall),
      },
    });
    this.vm = instance.exports as unknown as Bridge;
    this.state = this.vm.init();
    this.scratch = this.vm.scratch();
  }

  private charge(length: number) {
    this.remaining -= length;
    if (length > MIB || this.remaining < 0) throw new ScriptLimit("transfer");
  }

  private write(value: Uint8Array) {
    this.charge(value.byteLength);
    new Uint8Array(this.vm.memory.buffer, this.scratch, value.byteLength).set(value);
  }

  private read(index = -1): Uint8Array {
    const ptr = this.vm.bytes(this.state, index);
    const length = this.vm.lua_objlen(this.state, index);
    this.charge(length);
    return new Uint8Array(this.vm.memory.buffer, ptr, length).slice();
  }

  private pushString(value: Uint8Array) {
    this.write(value);
    this.vm.lua_pushlstring(this.state, this.scratch, value.length);
  }

  private push(reply: Reply): void {
    const vm = this.vm, L = this.state;
    switch (reply.kind) {
      case "integer":
      case "boolean":
        return vm.lua_pushnumber(L, Number(reply.value));
      case "bulk":
        return this.pushString(reply.value);
      case "double":
        return this.pushString(encodeUtf8(formatDouble(reply.value)));
      case "simple":
      case "error":
        vm.lua_createtable(L, 0, 1);
        this.pushString(encodeUtf8(reply.value));
        return vm.status(L, Number(reply.kind === "error"));
      case "null":
      case "nullArray":
        return vm.lua_pushboolean(L, 0);
      case "map":
        return this.push(array(reply.value.flat()));
      case "push":
      case "set":
      case "array":
        vm.lua_createtable(L, reply.value.length, 0);
        reply.value.forEach((value, i) => {
          this.push(value);
          vm.lua_rawseti(L, -2, i + 1);
        });
    }
  }

  private command(): Reply {
    if (--this.calls < 0) throw new ScriptLimit("command");
    const count = this.vm.lua_gettop(this.state);
    if (count < 1 || count > 64) return error("ERR Expected 1 to 64 redis.call arguments");
    const args = [];
    for (let i = 1; i <= count; i++) {
      const type = this.vm.lua_type(this.state, i);
      if (type !== STRING && type !== NUMBER) return error("ERR Expected string or number");
      args.push(this.read(i));
    }
    const name = decodeUtf8(args[0]!).toLowerCase();
    if (!allowed.has(name)) return error("ERR Command unavailable in scripts");
    if (name === "mget" && count > 9) return error("ERR At most 8 keys per MGET in scripts");
    if (keysOf(args).some(key => !this.declared.has(byteKey(key)))) {
      return error("ERR Script attempted to access an undeclared key");
    }
    const reply = dispatch(this.ctx, args);
    if (isWrite(name) && reply.kind !== "error") this.ctx.onWrite?.(name, args, reply);
    return reply;
  }

  private invoke(protectedCall: number): number {
    const reply = this.command();
    this.vm.lua_settop(this.state, 0);
    if (reply.kind === "error" && !protectedCall) {
      this.pushString(encodeUtf8(reply.value));
      return 1;
    }
    this.push(reply);
    return 0;
  }

  private result(depth: number): Reply {
    if (depth > 16 || --this.items < 0) throw new ScriptLimit("result");
    const vm = this.vm, L = this.state;
    switch (vm.lua_type(L, -1)) {
      case STRING:
        return bulk(this.read());
      case NUMBER: {
        const n = Math.trunc(vm.lua_tonumber(L, -1));
        return integer(n >= -(2 ** 63) && n < 2 ** 63 ? n : -(2 ** 63));
      }
      case BOOLEAN:
        return vm.lua_toboolean(L, -1) ? integer(1) : NULL;
      case TABLE: {
        for (const err of [1, 0]) {
          vm.field(L, err);
          const value = vm.lua_type(L, -1) === STRING ? decodeUtf8(this.read()) : null;
          vm.lua_settop(L, -2);
          if (value !== null) return err ? error(value) : simple(value);
        }
        const values = [];
        for (let i = 1; ; i++) {
          vm.lua_rawgeti(L, -1, i);
          const end = vm.lua_type(L, -1) === NIL;
          if (!end) values.push(this.result(depth + 1));
          vm.lua_settop(L, -2);
          if (end) return array(values);
        }
      }
      default:
        return NULL;
    }
  }

  compile(source: Uint8Array): Reply | null {
    this.write(source);
    const code = this.vm.compile(this.state, source.length);
    if (code === -1) return error("ERR Binary Lua chunks are disabled");
    return code === 0 ? null : error("ERR Error compiling script: " + decodeUtf8(this.read()));
  }

  run(keys: Command, args: Command): Reply {
    const vm = this.vm, L = this.state;
    for (const [isKey, values] of [[1, keys], [0, args]] as const) {
      vm.lua_createtable(L, values.length, 0);
      values.forEach((value, i) => {
        this.pushString(value);
        vm.lua_rawseti(L, -2, i + 1);
      });
      vm.install(L, isKey);
    }
    if (vm.lua_pcall(L, 0, 1, 0) !== 0) {
      const message = vm.lua_type(L, -1) === STRING ? decodeUtf8(this.read()) : "Lua error";
      return error("ERR Error running script: " + message);
    }
    if (!vm.lua_checkstack(L, 32)) throw new ScriptLimit("stack");
    return this.result(0);
  }
}
