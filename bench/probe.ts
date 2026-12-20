export interface Endpoint { url:string; token:string }
export type Snapshot = Record<string,number> & {boot:string};

export async function metrics({url,token}:Endpoint, db:string) {
  const res = await fetch(url + "/_metrics?db=" + db, {headers:{Authorization:"Bearer " + token}});
  if (!res.ok) throw new Error("Missing metrics: " + res.status + " " + (await res.text()).slice(0,200));
  return await res.json() as Snapshot;
}

export function delta(before:Snapshot, after:Snapshot) {
  if (before.boot !== after.boot) throw new Error("Object restarted during sample");
  return Object.fromEntries(["rowsRead","rowsWritten","kvReads","kvWrites","statements","setAlarms","alarms","connections","messages","rest","handlerMs"]
    .filter(k => before[k] !== undefined && after[k] !== undefined)
    .map(k=>[k,after[k]! - before[k]!]));
}

export async function wire({url,token}: Endpoint, db:string) {
  const ws = new WebSocket(url.replace(/^http/,"ws") + "/connect?db=" + db, ["radish","auth."+Buffer.from(token).toString("base64url")]);
  ws.binaryType = "arraybuffer";
  await new Promise<void>((resolve,reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("WS upgrade failed"));
  });
  const send = async (command:string | Uint8Array) => {
    return await new Promise<Uint8Array>((resolve,reject)=>{
      const timer = setTimeout(()=> { ws.close(); reject(new Error("WebSocket timeout")) }, 8000);
      ws.onclose = () => { clearTimeout(timer); reject(new Error("Socket closed")) };
      ws.onmessage = event => {
        clearTimeout(timer);
        resolve(new Uint8Array(event.data as ArrayBuffer));
      };
      ws.send(typeof command === "string" ? new TextEncoder().encode(command+"\r\n") : command);
    });
  };
  return { send, close:()=>ws.close() };
}

export async function probe(endpoint:Endpoint) {
  const db = "probe-" + crypto.randomUUID();
  const start = performance.now();
  const sock = await wire(endpoint,db);
  const dec = new TextDecoder();
  const results:Record<string,unknown> = {};
  async function check(command:string, expected:string) {
    const actual = dec.decode(await sock.send(command));
    if (actual !== expected) throw new Error(command + " unexpected " + JSON.stringify(actual));
  }
  try {
    await check("PING","+PONG\r\n");
    results.firstPingWithConnectMs = performance.now()-start;
    let last = await metrics(endpoint,db);
    results.openAndPing = last;
    const mark = async (label:string) => {
      const current = await metrics(endpoint,db);
      results[label] = delta(last,current);
      last = current;
    };
    for (const [label,cmd,reply] of [
      ["insert","SET a 1","+OK"],["overwrite","SET a 2","+OK"],["get","GET a","$1\r\n2"],
      ["miss","GET absent","$-1"],["incr","INCR a",":3"],["incrNew","INCR b",":1"],
      ["ttlInsert","SET c 1 PX 600000","+OK"],["ttlLater","SET d 1 PX 660000","+OK"],
      ["ttlOverwrite","SET d 2 PX 640000","+OK"],["ttlIncr","INCR d",":3"],
      ["ttlGet","GET c","$1\r\n1"],["ttlDel","DEL c",":1"],["del","DEL a",":1"],
      ["zadd","ZADD z 1 a 2 b 3 c",":3"],["zrem","ZREM z a",":1"],["zcard","ZCARD z",":2"]
    ] as const) {
      const actual=dec.decode(await sock.send(cmd));
      if (actual !== reply+"\r\n") results[label+"Mismatch"] = actual;
      await mark(label);
    }
    await check("SET e 1 PX 1000","+OK\r\n");
    await mark("ttlEarlier");
    await Bun.sleep(2400);
    await mark("gc");
    await check("GET e","$-1\r\n");
    await mark("expiredGet");
    await check("FLUSHDB","+OK\r\n");
    await mark("flush");
    return results;
  } finally {sock.close()}
}
