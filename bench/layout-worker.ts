import { DurableObject } from "cloudflare:workers";

type Env = { DATABASE: DurableObjectNamespace; DOREDIS_AUTH_TOKEN: string };

export class Layout extends DurableObject<Env> {
  override async fetch(req: Request) {
    const params = new URL(req.url).searchParams;
    const bytes = Number(params.get("bytes"));
    const keys = bytes === 65536 ? 64 : 1024;
    const rowid = params.get("layout") === "rowid";
    const full = params.get("layout") === "full";
    if (![64, 256, 1024, 4096, 65536].includes(bytes)) return new Response(null, {status:400});
    const sql = this.ctx.storage.sql;
    const result = this.ctx.storage.transactionSync(() => {
      sql.exec(`CREATE TABLE meta (key BLOB PRIMARY KEY NOT NULL, type TEXT NOT NULL,
        expire_at INTEGER, card INTEGER, val BLOB) ${rowid ? "" : "WITHOUT ROWID"}`);
      sql.exec("CREATE INDEX deadlines ON meta(expire_at)" + (full ? "" : " WHERE expire_at IS NOT NULL"));
      const input = new Uint8Array(bytes).fill(97);
      const key = (i: number) => new TextEncoder().encode("cache:item:" + String(i).padStart(6,"0"));
      const put = "INSERT INTO meta(key,type,val,expire_at) VALUES (?, 'string', ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET type='string',val=excluded.val,card=NULL,expire_at=excluded.expire_at";
      const start = sql.databaseSize;
      let insertWrites = 0;
      for (let i=0; i<keys; i++) insertWrites += sql.exec(put, key(i), input, null).rowsWritten;
      const expansion = (sql.databaseSize - start) / (keys * bytes);
      const hit = sql.exec("SELECT val FROM meta WHERE key=?",key(0));
      hit.one();
      const overwrite = sql.exec(put,key(0),input,null).rowsWritten;
      const replace = sql.exec("INSERT OR REPLACE INTO meta(key,type,val) VALUES (?, 'string', ?)",key(0),input).rowsWritten;
      const expire = sql.exec(put,key(0),input,1234567).rowsWritten;
      const remove = sql.exec("DELETE FROM meta WHERE key=?",key(0)).rowsWritten;
      return { bytes, keys, expansion, insert:insertWrites/keys, hitReads:hit.rowsRead, overwrite, replace, expire, remove };
    });
    return Response.json(result);
  }
}

export default {
  async fetch(req: Request, env: Env) {
    if (new URL(req.url).pathname === "/health") return new Response("ok");
    if (req.headers.get("Authorization") !== "Bearer " + env.DOREDIS_AUTH_TOKEN) return new Response(null,{status:401});
    return env.DATABASE.get(env.DATABASE.newUniqueId()).fetch(req);
  },
};
