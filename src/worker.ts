import type { Env } from "./do";
export { RedisDO } from "./do";

const encoder = new TextEncoder();
function matches(value: string | undefined | null, secret: string) {
  if (!value) return false;
  const a = encoder.encode(value), b = encoder.encode(secret);
  return a.length === b.length && (crypto.subtle as SubtleCrypto & { timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean }).timingSafeEqual(a, b);
}

function authorized(req: Request, token: string) {
  if (matches(req.headers.get("authorization"), "Bearer " + token) ||
      matches(req.headers.get("x-radish-auth"), token)) return true;
  const protocols = req.headers.get("sec-websocket-protocol")?.split(/, */);
  if (!protocols?.includes("radish")) return false;
  const expected = "auth." + btoa(String.fromCharCode(...encoder.encode(token)))
    .replaceAll("=", "").replaceAll("+", "-").replaceAll("/", "_");
  return protocols.some((value) => matches(value, expected));
}

export default {
  fetch(req: Request, env: Env) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return Response.json({ok:true});
    const route = /^\/db\/([^/]+)(\/.*)?$/.exec(url.pathname);
    const query = url.searchParams.get("db");
    const header = req.headers.get("x-radish-db");
    const db = route?.[1] ?? query ?? header ?? "default";
    if ((query !== null && query !== db) || (header !== null && header !== db)) {
      return Response.json({error:"Conflicting database names"}, {status:400});
    }
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(db)) return Response.json({error:"Invalid db"}, {status:400});
    let token = env.RADISH_AUTH_TOKEN;
    if (env.RADISH_DATABASE_TOKENS) {
      const tokens = JSON.parse(env.RADISH_DATABASE_TOKENS);
      token = Object.hasOwn(tokens, db) ? tokens[db] : undefined;
    } else if (!token) {
      return Response.json({error:"Database token required"}, {status:503});
    }
    if (!token || typeof token !== "string" || !authorized(req, token)) {
      return Response.json({error:"Unauthorized"}, {status:401});
    }
    const headers = new Headers(req.headers);
    headers.delete("authorization");
    headers.delete("x-radish-auth");
    if (headers.get("sec-websocket-protocol")?.split(/, */).includes("radish")) {
      headers.set("sec-websocket-protocol", "radish");
    }
    if (route) url.pathname = route[2] ?? "/";
    const forwarded = route
      ? new Request(url.href, { headers, method: req.method, body: req.body })
      : new Request(req, { headers });
    return env.DATABASE.getByName(db).fetch(forwarded);
  }
} satisfies ExportedHandler<Env>;
