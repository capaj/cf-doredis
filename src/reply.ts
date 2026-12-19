import type { Reply } from "./types.js";
import { formatDouble } from "./dtoa.js";

export type ProtocolVersion = 2 | 3;

const RESP2_NULL_BULK = "$-1\r\n";
const RESP2_NULL_ARRAY = "*-1\r\n";
const RESP3_NULL = "_\r\n";
const RESP2_TRUE = ":1\r\n";
const RESP2_FALSE = ":0\r\n";
const RESP3_TRUE = "#t\r\n";
const RESP3_FALSE = "#f\r\n";

export const nullLiteral = (kind: "null" | "nullArray", version: ProtocolVersion): string => {
  if (version === 3) return RESP3_NULL;
  return kind === "null" ? RESP2_NULL_BULK : RESP2_NULL_ARRAY;
};

export const booleanLiteral = (value: boolean, version: ProtocolVersion): string => {
  if (version === 3) return value ? RESP3_TRUE : RESP3_FALSE;
  return value ? RESP2_TRUE : RESP2_FALSE;
};

const FRAMING_BYTES = /[\r\n]/g;
const FRAMING_REPLACEMENT = " ";

export const sanitizeLine = (text: string): string => text.replace(FRAMING_BYTES, FRAMING_REPLACEMENT);

export const mapHeaderCount = (pairs: number, version: ProtocolVersion): number =>
  version === 3 ? pairs : pairs * 2;

const utf8Length = (text: string): number => {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) {
      bytes += 1;
    } else if (unit < 0x800) {
      bytes += 2;
    } else if (unit >= 0xd800 && unit <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
};

export const bulkSize = (payload: number): number => 1 + payload.toString().length + 2 + payload + 2;

const aggregateSize = (
  count: number,
  items: readonly Reply[],
  version: ProtocolVersion,
): number => {
  let total = 1 + count.toString().length + 2;
  for (const item of items) total += sizeOf(item, version);
  return total;
};

export const sizeOf = (reply: Reply, version: ProtocolVersion): number => {
  switch (reply.kind) {
    case "simple":
    case "error":
      return 1 + utf8Length(sanitizeLine(reply.value)) + 2;

    case "integer":
      return 1 + reply.value.toString().length + 2;

    case "bulk":
      return bulkSize(reply.value.length);

    case "array":
      return aggregateSize(reply.value.length, reply.value, version);

    case "double": {
      const text = formatDouble(reply.value);
      return version === 3 ? 1 + text.length + 2 : bulkSize(text.length);
    }

    case "boolean":
      return booleanLiteral(reply.value, version).length;

    case "map": {
      const pairs = reply.value;
      let total = 1 + mapHeaderCount(pairs.length, version).toString().length + 2;
      for (const [key, value] of pairs) {
        total += sizeOf(key, version) + sizeOf(value, version);
      }
      return total;
    }

    case "set":
    case "push":
      return aggregateSize(reply.value.length, reply.value, version);

    case "null":
    case "nullArray":
      return nullLiteral(reply.kind, version).length;
  }
};
