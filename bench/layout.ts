import { local } from "./local";
const server = await local("layout", 18428);
const results = [];
try {
  for (const bytes of [64,256,1024,4096,65536]) {
    for (const layout of ["partial", "rowid", "full"]) {
      const res = await fetch(server.url + "/?layout=" + layout + "&bytes=" + bytes,
        {headers:{Authorization:"Bearer " + server.token}});
      if (!res.ok) throw new Error(await res.text());
      results.push({layout,...await res.json() as object});
    }
  }
  console.table(results);
  await Bun.write("bench/results/layout.json", JSON.stringify({runtime:"local workerd",results},null,2)+"\n");
} finally { await server.stop() }
