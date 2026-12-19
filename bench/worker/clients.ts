import { Redis as Rest } from "@upstash/redis/cloudflare";

export function rest(url: string, token: string, enableAutoPipelining = false) {
  return new Rest({
    url, token, retry: false, enableAutoPipelining, automaticDeserialization: false,
    enableTelemetry: false, signal: () => AbortSignal.timeout(5000),
  });
}

export function direct(namespace: DurableObjectNamespace, db = "default") {
  let stub: DurableObjectStub | undefined;
  async function send(commands: unknown[][]) {
    stub ??= namespace.getByName(db);
    const batch = commands.length > 1;
    const response = await stub.fetch("https://db.internal/" + (batch ? "pipeline" : ""), {
      method: "POST",
      body: JSON.stringify(batch ? commands : commands[0]),
    });
    const data = await response.json() as { result: unknown } | { result: unknown }[];
    if (!response.ok) throw new Error("Binding error");
    return (Array.isArray(data) ? data : [data]).map(row => row.result);
  }
  return {
    send,
    get: async (key: string) => (await send([["GET", key]]))[0],
    set: async (key: string, value: string, { ex }: { ex: number }) =>
      (await send([["SET", key, value, "EX", ex]]))[0],
    pipeline() {
      const commands: string[][] = [];
      return {
        get(key: string) { commands.push(["GET", key]); },
        exec() { return send(commands); },
      };
    },
  };
}
