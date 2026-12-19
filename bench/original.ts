import { DurableObject } from "cloudflare:workers";
import { Store } from "../.baseline/src/store";
import { SessionExecutor } from "../.baseline/src/session";
import { inMemoryColdBucket } from "../.baseline/src/tier/bucket";
import { Meter } from "../src/meter";

interface Env { DATABASE: DurableObjectNamespace; DOREDIS_AUTH_TOKEN: string }

export class Original extends DurableObject<Env> {
  meter = new Meter();
  sql = this.meter.wrap(this.ctx.storage.sql);
  store = new Store(this.sql);
  executor = new SessionExecutor({
    sql: this.sql, store: this.store, bucket: inMemoryColdBucket(),
    peers: () => this.ctx.getWebSockets(),
    atomically: (run) => this.ctx.storage.transactionSync(run),
  });

  override async fetch(req: Request) {
    if (new URL(req.url).pathname === "/_metrics") {
      return Response.json({ ...this.meter, bytes: this.sql.databaseSize, scheduled: await this.ctx.storage.getAlarm() });
    }
    const [client, peer] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(peer);
    this.executor.open(peer);
    this.meter.connections++;
    return new Response(null, {status:101, webSocket:client, headers:{"sec-websocket-protocol":"radish"}});
  }

  async rearm() {
    const next = this.store.nextExpiry();
    if (next !== null) {
      this.meter.setAlarms++;
      await this.ctx.storage.setAlarm(next);
    }
  }

  override async webSocketMessage(peer: WebSocket, message: ArrayBuffer | string) {
    const start = Date.now();
    this.meter.messages++;
    await this.executor.message(peer, typeof message === "string" ? new TextEncoder().encode(message) : new Uint8Array(message), start);
    await this.rearm();
    this.meter.handlerMs += Date.now() - start;
  }

  override webSocketClose(peer: WebSocket) { this.executor.close(peer); peer.close() }

  override async alarm() {
    this.meter.alarms++;
    this.store.sweep();
    this.executor.reap();
    await this.executor.relieve();
    await this.rearm();
  }
}

export default {
  fetch(req: Request, env: Env) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return new Response("OK");
    const token = env.DOREDIS_AUTH_TOKEN;
    if (!token || !(req.headers.get("authorization") === "Bearer " + token ||
        req.headers.get("sec-websocket-protocol")?.split(/, */).includes("auth." + btoa(token).replaceAll("=","").replaceAll("+","-").replaceAll("/","_")))) {
      return new Response(null, {status:401});
    }
    return env.DATABASE.getByName(url.searchParams.get("db") ?? "default").fetch(req);
  }
};
