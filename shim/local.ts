import { dirname, extname, join } from "node:path";

export async function startLocalWorker(
  entry: string, vars: Record<string, string>, config?: string, persistTo?: string,
) {
  const wrangler = join(dirname(require.resolve("wrangler/package.json")), "bin/wrangler.js");
  const child = Bun.spawn([
    "node", wrangler, "dev", entry,
    "--local", "--ip", "127.0.0.1", "--port", "0", "--inspector-port", "0",
    "--show-interactive-dev-session=false",
    ...Object.entries(vars).flatMap(([name, value]) => ["--var", name + ":" + value]),
    ...(config ? ["--config", config] : []),
    ...(persistTo ? ["--persist-to", persistTo] : []),
  ], {
    stdout: "pipe", stderr: "inherit",
    env: {...process.env, NO_COLOR: "1", WRANGLER_HIDE_BANNER: "true", WRANGLER_SEND_METRICS: "false"},
  });
  const stop = async () => {
    if (child.exitCode === null) child.kill();
    await child.exited;
  };
  const timer = setTimeout(stop, 20000);
  try {
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let output = "";
    for (;;) {
      const {done, value} = await reader.read();
      if (done) throw new Error("Wrangler failed to start the local Worker");
      output = (output + decoder.decode(value)).slice(-8192);
      const url = output.match(/Ready on (http:\/\/127\.0\.0\.1:\d+)\s/)?.[1];
      if (!url) continue;
      reader.releaseLock();
      void child.stdout.pipeTo(new WritableStream()).catch(() => {});
      return {url, stop, exited: child.exited};
    }
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function localBridge(binding: string, db: string, config?: string, persistTo?: string) {
  if (!/^[a-zA-Z_]\w*$/.test(binding) || !/^[A-Za-z0-9._:-]{1,128}$/.test(db)) {
    throw new Error("Invalid binding or database name");
  }
  const token = crypto.randomUUID();
  const worker = await startLocalWorker(join(import.meta.dir, "../bridge/local" + extname(import.meta.path)), {
    DOREDIS_BINDING: binding, DOREDIS_DATABASE_TOKENS: JSON.stringify({[db]: token}),
  }, config, persistTo);
  try {
    const health = await fetch(worker.url + "/health", {signal: AbortSignal.timeout(5000)});
    if (!health.ok) throw new Error("Local binding unavailable. Check --binding and --config");
    const upstream = worker.url + "/connect?db=" + encodeURIComponent(db);
    return {upstream, authToken: token, stop: worker.stop, exited: worker.exited};
  } catch (error) {
    await worker.stop();
    throw error;
  }
}
