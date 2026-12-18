import { BenchmarkDB as EmbeddedDB } from "../embedded/owner";

export async function locationCodes() {
  const [trace, cf] = await Promise.all([
    fetch("https://www.cloudflare.com/cdn-cgi/trace", { cache: "no-store" }),
    fetch("https://workers.cloudflare.com/cf.json", { cache: "no-store" }),
  ]);
  if (!trace.ok || !cf.ok) throw new Error("Location check failed");
  return {
    trace: (await trace.text()).match(/^colo=([A-Z]{3})$/m)?.[1] ?? null,
    cf: (await cf.json() as { colo?: string }).colo ?? null,
  };
}

export class BenchmarkDB extends EmbeddedDB {
  async locate() {
    return locationCodes();
  }
}
