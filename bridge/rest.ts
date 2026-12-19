import { MAX_REQUEST_BYTES, MAX_ARGUMENTS, MAX_QUEUED_COMMANDS } from "../sdk/limits.js";
import { formatDouble } from "../src/dtoa.js";
import { encodeReply } from "./resp.js";
import { concatBytes, type SessionExecutor } from "./session.js";
import { encodeUtf8, type Command, type Reply } from "../src/types.js";

const headers = { "cache-control": "no-store" };
const utf8 = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });

class BadRequest extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

async function bodyBytes(request: Request): Promise<Uint8Array> {
  const sizeError = new BadRequest("Request exceeds 8 MiB", 413);
  if (Number(request.headers.get("content-length")) > MAX_REQUEST_BYTES) throw sizeError;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return concatBytes(parts);
    size += value.byteLength;
    if (size > MAX_REQUEST_BYTES) {
      await reader.cancel();
      throw sizeError;
    }
    parts.push(value);
  }
}

function commandsFromJson(bytes: Uint8Array, batch: boolean): Command[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    throw new BadRequest("Expected a JSON command or array of commands");
  }
  const commands = batch ? parsed : [parsed];
  if (!Array.isArray(commands) || !commands.length || commands.length > MAX_QUEUED_COMMANDS) {
    throw new BadRequest(`Expected 1 to ${MAX_QUEUED_COMMANDS} commands`);
  }
  let remaining = MAX_ARGUMENTS;
  return commands.map((args: unknown) => {
    if (!Array.isArray(args) || !args.length || typeof args[0] !== "string") {
      throw new BadRequest("Expected a command name followed by arguments");
    }
    remaining -= args.length;
    if (remaining < 0) throw new BadRequest("Too many arguments", 413);
    return args.map((arg: unknown) => {
      if (typeof arg !== "string" && (typeof arg !== "number" || !Number.isFinite(arg) ||
        (Number.isInteger(arg) && !Number.isSafeInteger(arg)))) {
        throw new BadRequest("Use strings for large integers and non-numeric arguments");
      }
      return encodeUtf8(String(arg));
    });
  });
}

function commandFromPath(url: URL, body: Uint8Array, hasBody: boolean): Command {
  let args: Uint8Array[];
  try {
    args = url.pathname.slice(1).split("/").map((s) => encodeUtf8(decodeURIComponent(s)));
  } catch {
    throw new BadRequest("Invalid URL encoding");
  }
  if (hasBody) args.push(body);
  for (const [option, value] of url.searchParams) {
    if (option === "db" || option === "_token") continue;
    args.push(encodeUtf8(option));
    if (value) args.push(encodeUtf8(value));
  }
  if (args.length > MAX_ARGUMENTS) throw new BadRequest("Too many arguments", 413);
  return args;
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

function result(reply: Reply, encoded: boolean): unknown {
  const text = (value: string) => encoded ? base64(encodeUtf8(value)) : value;
  switch (reply.kind) {
    case "bulk": return encoded ? base64(reply.value) : utf8.decode(reply.value);
    case "simple": return reply.value === "OK" ? "OK" : text(reply.value);
    case "integer": {
      const n = Number(reply.value);
      return Number.isSafeInteger(n) ? n : text(String(reply.value));
    }
    case "double": return text(formatDouble(reply.value));
    case "boolean": return Number(reply.value);
    case "map": return reply.value.flatMap(([k, v]) => [result(k, encoded), result(v, encoded)]);
    case "set":
    case "push":
    case "array": return reply.value.map((item) => result(item, encoded));
    case "error": return { error: reply.value };
    case "null":
    case "nullArray": return null;
  }
}

const fail = (error: string, status = 400) => Response.json({ error }, { status, headers });

export async function handleRest(request: Request, executor: SessionExecutor): Promise<Response> {
  const url = new URL(request.url);
  const transaction = url.pathname === "/multi-exec";
  const batch = transaction || url.pathname === "/pipeline";
  const format = request.headers.get("upstash-response-format")?.toLowerCase() ?? "json";
  const encoding = request.headers.get("upstash-encoding")?.toLowerCase();
  const encoded = encoding === "base64";
  if ((encoding && !encoded) || (format !== "json" && (format !== "resp2" || encoded || transaction))) {
    return fail("Unsupported response format or encoding");
  }
  if (request.method !== "POST" && request.method !== "PUT" &&
      (request.method !== "GET" || batch || url.pathname === "/")) {
    return fail("Unsupported HTTP method", 405);
  }

  let commands: Command[];
  try {
    const body = await bodyBytes(request);
    commands = batch || url.pathname === "/"
      ? commandsFromJson(body, batch)
      : [commandFromPath(url, body, request.body !== null)];
  } catch (cause) {
    if (cause instanceof BadRequest) return fail(cause.message, cause.status);
    throw cause;
  }

  const executed = executor.request(commands, Date.now(), transaction);
  if (executed.kind === "error") return fail(executed.value);
  if (executed.kind !== "array") throw new Error("Missing command responses");
  const replies = executed.value;
  const status = !batch && replies[0]?.kind === "error" ? 400 : 200;
  if (format === "resp2") {
    return new Response(concatBytes(replies.map((reply) => encodeReply(reply, 2))), {
      status,
      headers: { ...headers, "content-type": "application/octet-stream" },
    });
  }
  const messages = replies.map((reply) =>
    reply.kind === "error" ? { error: reply.value } : { result: result(reply, encoded) },
  );
  return Response.json(batch ? messages : messages[0], { status, headers });
}
