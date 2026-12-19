import { MAX_REQUEST_BYTES } from "../sdk/limits";
import { encodeReply, ProtocolError, RequestDecoder } from "./resp";
import { MAX_QUEUED_COMMANDS, type SessionExecutor } from "./session";
import type { Expiry } from "./expiry";
import type { Meter } from "./meter";
import { type Command, error } from "./types";

export async function executeBatch(
  db: {executor: SessionExecutor; expiry: Expiry; meter?: Meter | undefined},
  payload: Uint8Array,
  transaction: boolean,
) {
  if (!(payload instanceof Uint8Array) || payload.length > MAX_REQUEST_BYTES || typeof transaction !== "boolean") {
    return encodeReply(error("ERR invalid RPC batch or payload exceeds 8 MiB"), 2);
  }
  const decoder = new RequestDecoder();
  decoder.push(payload);
  const commands: Command[] = [];
  let args = 0;
  try {
    for (let command; (command = decoder.next()) !== null; ) {
      args += command.length;
      if (commands.length >= MAX_QUEUED_COMMANDS || args > 8192) {
        return encodeReply(error("ERR too many commands or arguments in RPC batch"), 2);
      }
      commands.push(command);
    }
  } catch (cause) {
    if (cause instanceof ProtocolError) return encodeReply(cause.reply, 2);
    throw cause;
  }
  if (!commands.length || decoder.remaining().length) {
    return encodeReply(error("ERR incomplete RPC batch"), 2);
  }
  if (db.meter) {
    db.meter.rpcBatches++;
    db.meter.rpcCommands += commands.length;
  }
  try {
    return encodeReply(db.executor.request(commands, Date.now(), transaction), 2);
  } finally {
    await db.expiry.flush();
  }
}
