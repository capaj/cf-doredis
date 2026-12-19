import { MAX_BULK_BYTES } from "./limits";

export class RedisError extends Error {
  override readonly name = "RedisError";
}

export class TransportError extends Error {
  override readonly name = "TransportError";
  constructor(message: string, readonly executionUnknown: boolean, cause?: unknown) {
    super(message, { cause });
  }
}

export type Call = {
  args: readonly unknown[];
  binary: boolean;
  map?: (value: unknown) => unknown;
};

const encoder = new TextEncoder();
const encoded = (text: string) => encoder.encode(text) as Uint8Array<ArrayBuffer>;
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
const reserved = new Set([
  "multi", "exec", "discard", "watch", "unwatch", "hello", "quit", "reset",
  "subscribe", "unsubscribe", "psubscribe", "punsubscribe", "client", "select", "auth",
]);

export function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      throw new RangeError("Pass exact large integers as bigint or decimal strings");
    }
    return String(value);
  }
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError("Invalid Redis argument");
  return json;
}

export function encodeCall(call: Call, rest: boolean): Uint8Array<ArrayBuffer> {
  const name = call.args[0];
  if (typeof name !== "string" || !/^[a-zA-Z0-9._-]+$/.test(name) || reserved.has(name.toLowerCase())) {
    throw new TypeError("Expected a single Redis command. Use multi() for transactions");
  }
  if (rest) {
    if (call.args.some(ArrayBuffer.isView)) {
      throw new TypeError("Use WebSocket transport for binary arguments");
    }
    const args = call.args.map(stringify);
    for (const arg of args) {
      if (arg.length * 3 > MAX_BULK_BYTES && encoded(arg).length > MAX_BULK_BYTES) {
        throw new RangeError("Redis argument exceeds 8 MB transport limit");
      }
    }
    return encoded(JSON.stringify(args));
  }

  const args = call.args.map((v) => v instanceof Uint8Array ? v : encoded(stringify(v)));
  let size = 3 + String(args.length).length;
  for (const arg of args) {
    if (arg.length > MAX_BULK_BYTES) throw new RangeError("Redis argument exceeds 8 MB transport limit");
    size += 5 + String(arg.length).length + arg.length;
  }
  const bytes = new Uint8Array(size);
  let at = encoder.encodeInto(`*${args.length}\r\n`, bytes).written;
  for (const arg of args) {
    at += encoder.encodeInto(`$${arg.length}\r\n`, bytes.subarray(at)).written;
    bytes.set(arg, at);
    at += arg.length;
    bytes[at++] = 13;
    bytes[at++] = 10;
  }
  return bytes;
}

const multiHeader = encoded("*1\r\n$5\r\nMULTI\r\n");
const execFooter = encoded("*1\r\n$4\r\nEXEC\r\n");

export function packet(frames: Uint8Array<ArrayBuffer>[], rest: boolean, transaction: boolean): Uint8Array<ArrayBuffer> {
  if (frames.length === 1 && !transaction) return frames[0]!;
  if (transaction && !rest) frames = [multiHeader, ...frames, execFooter];
  const size = frames.reduce((n, frame) => n + frame.length, rest ? frames.length + 1 : 0);
  const bytes = new Uint8Array(size);
  let at = 0;
  if (rest) bytes[at++] = 91;
  for (const frame of frames) {
    if (rest && at > 1) bytes[at++] = 44;
    bytes.set(frame, at);
    at += frame.length;
  }
  if (rest) bytes[at] = 93;
  return bytes;
}

export function decodeFrame(bytes: Uint8Array): unknown[] {
  let at = 0;
  function next(depth: number): unknown {
    if (depth > 128) throw new Error("Too many nested replies");
    const type = bytes[at++];
    const end = bytes.indexOf(13, at);
    if (end < 0 || bytes[end + 1] !== 10) throw new Error("Invalid RESP line");
    const line = utf8.decode(bytes.subarray(at, end));
    at = end + 2;
    if (type === 43) return line;
    if (type === 45) return new RedisError(line);
    if (!/^-?\d+$/.test(line)) throw new Error("Invalid RESP number");
    const n = Number(line);
    if (type === 58) return Number.isSafeInteger(n) ? n : line;
    if (type !== 36 && type !== 42) throw new Error("Unexpected RESP type");
    if (n === -1) return null;
    if (n < 0 || n > bytes.length - at) throw new Error("Invalid RESP length");
    if (type === 36) {
      const value = bytes.subarray(at, at + n);
      at += n;
      if (bytes[at++] !== 13 || bytes[at++] !== 10) throw new Error("Invalid bulk framing");
      return value;
    }
    const items: unknown[] = [];
    for (let i = 0; i < n; i++) items.push(next(depth + 1));
    return items;
  }
  const results: unknown[] = [];
  while (at < bytes.length) results.push(next(0));
  return results;
}

function strings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(strings);
  return value instanceof Uint8Array ? utf8.decode(value) : value;
}

function parse(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(parse);
  if (typeof value !== "string" || !/^[\s\[{"\dntf-]/.test(value)) return value;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed === "number" && (String(parsed) !== value ||
        (Number.isInteger(parsed) && !Number.isSafeInteger(parsed)))) return value;
    return parsed;
  } catch {
    return value;
  }
}

export function deserialize(call: Call, raw: unknown, automatic: boolean): unknown {
  if (raw instanceof RedisError) return raw;
  const value = call.binary ? raw : decode(call, raw, automatic);
  return call.map ? call.map(value) : value;
}

function decode(call: Call, raw: unknown, automatic: boolean): unknown {
  const value = strings(raw);
  if (!automatic) return value;
  if (Array.isArray(value)) {
    switch (String(call.args[0]).toLowerCase()) {
      case "hgetall": {
        if (!value.length) return null;
        const pairs = [];
        for (let i = 0; i < value.length; i += 2) pairs.push([value[i], parse(value[i + 1])]);
        return Object.fromEntries(pairs);
      }
      case "hmget":
        return value.every((v) => v === null) ? null
          : Object.fromEntries(value.map((v, i) => [call.args[i + 2], parse(v)]));
      case "sscan":
      case "zscan":
      case "hscan":
        return [value[0], parse(value[1])];
      case "keys":
      case "scan":
      case "hkeys":
        return value;
    }
  }
  return parse(value);
}
