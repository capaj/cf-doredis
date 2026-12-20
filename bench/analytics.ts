import { $ } from "bun";

const { CLOUDFLARE_ACCOUNT_ID: account, DOREDIS_NAMESPACE_ID: namespace } = Bun.env;
const [start, end, mode] = Bun.argv.slice(2);
if (!account?.match(/^[0-9a-f]{32}$/i) || !namespace?.match(/^[0-9a-f]{32}$/i) ||
  !start || !end || !(Date.parse(end) > Date.parse(start))) {
  throw new Error("Provide CLOUDFLARE_ACCOUNT_ID, DOREDIS_NAMESPACE_ID, start and end UTC timestamps");
}
const token = Bun.env.CLOUDFLARE_API_TOKEN ?? (await $`bun run wrangler auth token --json`.quiet().json()).token;
const from = new Date(start).toISOString().replace(".000Z", "Z");
const to = new Date(end).toISOString().replace(".000Z", "Z");
const filter = `filter:{namespaceId:"${namespace}",datetime_geq:"${from}",datetime_lt:"${to}"}`;
const query = mode === "--rows" ? `{ viewer { accounts(filter: {accountTag: "${account}"}) {
  durableObjectsPeriodicGroups(limit:100, ${filter}) {
    dimensions { datetimeMinute coloCode objectId }
    sum { rowsRead rowsWritten }
  }
} } }` : `{ viewer { accounts(filter: {accountTag: "${account}"}) {
  durableObjectsInvocationsAdaptiveGroups(limit:100, ${filter}) {
    dimensions { type coloCode status }
    sum { requests errors wallTime }
    quantiles { cpuTimeP50 cpuTimeP95 cpuTimeP99 wallTimeP50 wallTimeP99 }
  }
  durableObjectsPeriodicGroups(limit:100, ${filter}) {
    sum { cpuTime activeTime duration rowsRead rowsWritten inboundWebsocketMsgCount outboundWebsocketMsgCount exceededMemoryErrors exceededCpuErrors }
    quantiles { memoryUsageBytesP50 memoryUsageBytesP99 }
  }
} } }`;
const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
  method: "POST",
  headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
  body: JSON.stringify({query}),
});
const result = await response.json() as { errors?: {message: string}[]; data?: {viewer: {accounts: unknown[]}} };
const data = result.data?.viewer?.accounts?.[0];
if (result.errors?.length || !data) throw new Error(result.errors?.[0]?.message ?? "No data returned");
console.log(JSON.stringify({from, to, queried: new Date(), ...data}, (key, value) =>
  key === "objectId" ? undefined : value, 2));
