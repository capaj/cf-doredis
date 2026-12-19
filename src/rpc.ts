import { commandBytes, MAX_ARGUMENTS, MAX_BULK_BYTES, MAX_QUEUED_COMMANDS, MAX_REQUEST_BYTES } from "../sdk/limits.js";
import { formatDouble } from "./dtoa.js";
import type { Executor } from "./executor.js";
import type { Expiry } from "./expiry.js";
import type { Meter } from "./meter.js";
import { encodeUtf8, type Reply } from "./types.js";

export function rpcValue(reply: Reply): unknown {
  switch (reply.kind) {
    case "null": case "nullArray": return null;
    case "simple": case "bulk": return reply.value;
    case "error": return {error: reply.value};
    case "boolean": return Number(reply.value);
    case "double": return encodeUtf8(formatDouble(reply.value));
    case "integer": {
      const n = Number(reply.value);
      return Number.isSafeInteger(n) ? n : String(reply.value);
    }
    case "map": return reply.value.flatMap(([k, v]) => [rpcValue(k), rpcValue(v)]);
    case "set": case "array": case "push": return reply.value.map(rpcValue);
  }
}

export async function executeBatch(
  db: {executor: Executor; expiry: Expiry; meter?: Meter | undefined},
  commands: Uint8Array[][],
  transaction: boolean,
): Promise<unknown[] | {error: string}> {
  if (!Array.isArray(commands) || !commands.length || commands.length > MAX_QUEUED_COMMANDS ||
      typeof transaction !== "boolean") return {error: "ERR invalid RPC batch"};
  let args = 0;
  let size = 0;
  for (const command of commands) {
    if (!Array.isArray(command) || !command.length || (args += command.length) > MAX_ARGUMENTS) {
      return {error: "ERR invalid RPC command or too many arguments"};
    }
    for (const arg of command) {
      if (!(arg instanceof Uint8Array) || arg.length > MAX_BULK_BYTES) return {error: "ERR invalid RPC argument"};
    }
    size += commandBytes(command);
    if (size > MAX_REQUEST_BYTES) return {error: "ERR RPC batch exceeds 8 MiB"};
  }
  if (db.meter) {
    db.meter.rpcBatches++;
    db.meter.rpcCommands += commands.length;
  }
  try {
    const reply = db.executor.request(commands, Date.now(), transaction);
    if (reply.kind === "error") return {error: reply.value};
    if (reply.kind !== "array") throw new Error("Missing command responses");
    return reply.value.map(rpcValue);
  } finally {
    await db.expiry.flush();
  }
}
