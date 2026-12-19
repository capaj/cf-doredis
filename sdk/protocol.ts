import { MAX_BULK_BYTES } from "./limits.js";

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
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });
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

export function validateCommand(call: Call) {
  const name = call.args[0];
  if (typeof name !== "string" || !/^[a-zA-Z0-9._-]+$/.test(name) || reserved.has(name.toLowerCase())) {
    throw new TypeError("Expected a single Redis command. Use multi() for transactions");
  }
}

export function argumentsFor(call: Call) {
  validateCommand(call);
  return call.args.map(value => {
    const bytes = value instanceof Uint8Array ? value : encoded(stringify(value));
    if (bytes.length > MAX_BULK_BYTES) throw new RangeError("Redis argument exceeds 8 MB transport limit");
    return value instanceof Uint8Array ? new Uint8Array(value) : bytes;
  });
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
