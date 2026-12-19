import { MAX_REQUEST_BYTES } from "../sdk/limits.js";
import { RedisDO as EmbeddedDO, type Env as EmbeddedEnv } from "../src/do.js";
import { encodeUtf8 } from "../src/types.js";
import { SessionExecutor } from "./session.js";
import { handleRest } from "./rest.js";

export interface Env extends EmbeddedEnv {
  DATABASE: DurableObjectNamespace;
  DOREDIS_AUTH_TOKEN?: string;
  DOREDIS_DATABASE_TOKENS?: string;
  RADISH_AUTH_TOKEN?: string;
  RADISH_DATABASE_TOKENS?: string;
}

export class RedisDO extends EmbeddedDO {
  declare readonly executor: SessionExecutor;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, (host, expiry) => new SessionExecutor({
      ...host,
      bucket: null,
      peers: () => ctx.getWebSockets(),
      beforeReply: () => expiry.flush(),
    }));
  }

  override async fetch(req: Request) {
    const path = new URL(req.url).pathname;
    if (path === "/_metrics" && this.meter) {
      return Response.json({
        ...this.meter,
        layout: this.store.meta.integer ? "integer" : "blob",
        bytes: this.store.databaseBytes(),
        scheduled: await this.ctx.storage.getAlarm(),
      }, {headers: {"cache-control": "no-store"}});
    }
    if (path === "/connect") {
      if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return new Response("WebSocket required", {status:426});
      }
      const { 0: client, 1: peer } = new WebSocketPair();
      this.ctx.acceptWebSocket(peer);
      this.executor.open(peer);
      if (this.meter) this.meter.connections++;
      await this.expiry.flush();
      const headers = new Headers();
      const protocol = req.headers.get("Sec-WebSocket-Protocol");
      if (protocol === "doredis" || protocol === "radish") headers.set("Sec-WebSocket-Protocol", protocol);
      return new Response(null, {status:101, webSocket:client, headers});
    }
    const start = Date.now();
    if (this.meter) this.meter.rest++;
    try {
      return await handleRest(req, this.executor);
    } finally {
      await this.expiry.flush();
      if (this.meter) this.meter.handlerMs += Date.now() - start;
    }
  }

  override async webSocketMessage(peer: WebSocket, message: string | ArrayBuffer) {
    const start = Date.now();
    if (this.meter) this.meter.messages++;
    const bytes = typeof message === "string" ? encodeUtf8(message) : new Uint8Array(message);
    if (bytes.length > MAX_REQUEST_BYTES) {
      peer.close(1009, "Frame exceeds 8 MiB");
      return;
    }
    await this.executor.message(peer, bytes, start);
    if (this.meter) this.meter.handlerMs += Date.now() - start;
  }

  override webSocketClose(peer: WebSocket, code: number) {
    this.executor.close(peer);
    if (code !== 1006 && peer.readyState !== WebSocket.CLOSED) peer.close();
  }

  override webSocketError(peer: WebSocket) {
    this.executor.close(peer);
  }
}
