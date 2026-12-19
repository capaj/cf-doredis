import { SYNTAX, wrongArity } from "../errors.js";
import { OK, PONG, array, bulk, integer, upper } from "../types.js";
import { type CommandSpec, NO_KEYS, ascii, spec } from "./spec.js";

const MS_PER_SECOND = 1000;
const US_PER_MS = 1000;

const ping: CommandSpec["handler"] = (_ctx, argv) => {
  if (argv.length > 2) return wrongArity("ping");
  return argv.length === 1 ? PONG : bulk(argv[1] as Uint8Array);
};

const echo: CommandSpec["handler"] = (_ctx, argv) => bulk(argv[1] as Uint8Array);

const dbsize: CommandSpec["handler"] = (ctx) => integer(ctx.store.dbsize());

const flush: CommandSpec["handler"] = (ctx, argv) => {
  if (argv.length > 2) return SYNTAX;
  if (argv.length === 2) {
    const mode = upper(argv[1] as Uint8Array);
    if (mode !== "SYNC" && mode !== "ASYNC") return SYNTAX;
  }
  ctx.store.flush();
  return OK;
};

const time: CommandSpec["handler"] = (ctx) =>
  array([
    bulk(ascii(String(Math.floor(ctx.now / MS_PER_SECOND)))),
    bulk(ascii(String((ctx.now % MS_PER_SECOND) * US_PER_MS))),
  ]);

export const serverCommands: readonly CommandSpec[] = [
  spec("ping", -1, false, NO_KEYS, ping),
  spec("echo", 2, false, NO_KEYS, echo),
  spec("dbsize", 1, false, NO_KEYS, dbsize),
  spec("flushdb", -1, true, NO_KEYS, flush),
  spec("flushall", -1, true, NO_KEYS, flush),
  spec("time", 1, false, NO_KEYS, time),
];
