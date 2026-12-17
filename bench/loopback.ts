const serve = Bun.serve;
Bun.serve = ((config: Parameters<typeof serve>[0]) =>
  serve({ ...config, hostname: "127.0.0.1" } as Parameters<typeof serve>[0])) as typeof serve;
