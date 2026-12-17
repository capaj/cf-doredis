import { createHash } from "node:crypto";
import { type CommandSpec, type Ctx, NO_KEYS, sameBytes, spec, toI64 } from "../src/commands/spec";
import { asBytes } from "../src/store";
import { type Command, type Reply, OK, array, bulk, decodeUtf8, error, integer, upper } from "../src/types";
import { Lua, ScriptLimit } from "./runtime";

const maxSource = 32 * 1024;
const missing = error("NOSCRIPT No matching script. Please use EVAL.");

function cache(ctx: Ctx) {
  ctx.sql.exec("CREATE TABLE IF NOT EXISTS scripts (sha TEXT PRIMARY KEY, source BLOB NOT NULL) WITHOUT ROWID");
}

function lookup(ctx: Ctx, sha: string) {
  const row = ctx.sql.exec<{source: ArrayBuffer}>("SELECT source FROM scripts WHERE sha = ?", sha).toArray()[0];
  return row ? asBytes(row.source) : undefined;
}

export function scriptCommands(module: WebAssembly.Module): CommandSpec[] {
  function run(ctx: Ctx, code: Uint8Array, byHash: boolean, keys: Command, args: Command, load = false): Reply {
    if (code.length > maxSource) return error("ERR Script exceeds 32 KiB");
    const sha = byHash ? decodeUtf8(code).toLowerCase() : createHash("sha1").update(code).digest("hex");
    cache(ctx);
    const cached = lookup(ctx, sha);
    if (byHash && !cached) return missing;
    if (!byHash && cached && !sameBytes(cached, code)) return error("ERR Script digest collision");
    try {
      const lua = new Lua(module, ctx, keys);
      const failure = lua.compile(byHash ? cached! : code);
      if (failure) return failure;
      if (!cached) {
        if (ctx.sql.exec<{n:number}>("SELECT COUNT(*) AS n FROM scripts").one().n >= 128) {
          return error("ERR Script cache full, use SCRIPT FLUSH");
        }
        ctx.sql.exec("INSERT INTO scripts (sha, source) VALUES (?, ?)", sha, code);
      }
      return load ? bulk(sha) : lua.run(keys, args);
    } catch (cause) {
      if (cause instanceof ScriptLimit) return error("ERR Lua " + cause.message + " limit exceeded");
      throw cause;
    }
  }

  function evaluate(ctx: Ctx, argv: Command): Reply {
    const count = argv[2]!.length <= 20 ? toI64(argv[2]!) : null;
    if (count === null || count < 0n || count > argv.length - 3) return error("ERR Invalid number of keys");
    const params = argv.slice(3);
    if (params.length > 256 || params.reduce((sum, arg) => sum + arg.length, 0) > 256 * 1024) {
      return error("ERR Lua input limit exceeded");
    }
    return run(ctx, argv[1]!, upper(argv[0]!) === "EVALSHA", params.slice(0, Number(count)), params.slice(Number(count)));
  }

  function script(ctx: Ctx, argv: Command): Reply {
    const op = upper(argv[1]!);
    if (op === "LOAD" && argv.length === 3) return run(ctx, argv[2]!, false, [], [], true);
    if (op === "EXISTS" && argv.length >= 3 && argv.length <= 130) {
      cache(ctx);
      return array(argv.slice(2).map(sha => integer(lookup(ctx, decodeUtf8(sha).toLowerCase()) ? 1 : 0)));
    }
    if (op === "FLUSH" && argv.length === 2) {
      cache(ctx);
      ctx.sql.exec("DELETE FROM scripts");
      return OK;
    }
    return error("ERR Unsupported SCRIPT subcommand or arity");
  }

  return [
    spec("eval", -3, true, NO_KEYS, evaluate),
    spec("evalsha", -3, true, NO_KEYS, evaluate),
    spec("script", -2, true, NO_KEYS, script),
  ];
}
