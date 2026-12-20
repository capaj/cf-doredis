import { summarize } from "./summary";

export async function latencyChart() {
  const run = await Bun.file(import.meta.dir + "/../results/duel-us-east-1.json").json();
  const { metrics, sequential } = summarize(run, "us-east-1");
  const rows = [
    ["get", "First GET", "256 B"],
    ["repeat", "Second GET", "256 B · same request"],
    ["both", "Both GETs", "Total for the pair"],
    ["chain", "3 dependent GETs", "Session → user → profile"],
    ["batch", "GET pipeline", "8 × 4 KiB"],
    ["set", "SET with expiry", "256 B · confirmed write"],
  ] as const;
  const colors = ["#ff8095", "#48debf"];
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="880" height="578" viewBox="0 0 880 578" role="img" aria-labelledby="title description" font-family="system-ui, sans-serif" fill="#f3f6fb">',
    '<title id="title">Database latency from a Worker in Ashburn, Virginia</title>',
    '<desc id="description">Median and 95th percentile in milliseconds. Each pair shows cf-doredis RPC above Upstash REST. Shorter bars are faster.</desc>',
    '<rect width="880" height="578" rx="16" fill="#101620"/>',
    `<rect x="26" y="25" width="22" height="12" rx="3" fill="${colors[0]}"/>`,
    '<text x="58" y="37" font-size="18" font-weight="600">cf-doredis RPC</text>',
    `<rect x="228" y="25" width="22" height="12" rx="3" fill="${colors[1]}"/>`,
    '<text x="260" y="37" font-size="18" font-weight="600">Upstash REST</text>',
    '<text x="854" y="37" text-anchor="end" font-size="17" fill="#becbda">Milliseconds · lower is faster</text>',
    '<path d="M26 61H854" stroke="#394454"/>',
  ];

  const scale = 8;
  for (const [p, heading] of ["Median", "95th percentile"].entries()) {
    const x = 254 + p * 310;
    svg.push(`<text x="${x}" y="95" font-size="19" font-weight="650">${heading}</text>`);
    for (const tick of [0, 10, 20, 30]) {
      const left = x + tick * scale;
      svg.push(
        `<text x="${left}" y="122" font-size="15" text-anchor="middle" fill="#acbbcf">${tick}</text>`,
        `<path d="M${left} 134V556" stroke="#394454"${tick ? ' stroke-dasharray="3 5"' : ""}/>`,
      );
    }
    for (const [i, [op, label, detail]] of rows.entries()) {
      const y = 165 + i * 72;
      if (p === 0) {
        if (i) svg.push(`<path d="M26 ${y - 36}H854" stroke="#242e3c"/>`);
        svg.push(
          `<text x="26" y="${y - 3}" font-size="19" font-weight="600">${label}</text>`,
          `<text x="26" y="${y + 19}" font-size="16" fill="#acbbcf">${detail}</text>`,
        );
      }
      const result = op === "both" ? sequential : metrics.find(m => m.op === op)!;
      for (const [j, times] of [result.embedded, result.upstash].entries()) {
        const ms = times[p]!;
        const width = ms * scale;
        if (width > 256) throw new Error("Increase the latency chart range");
        const top = y - 19 + j * 24;
        svg.push(
          `<rect x="${x}" y="${top}" width="${width}" height="14" rx="3" fill="${colors[j]}"/>`,
          `<text x="${x + width + 8}" y="${top + 13}" font-size="17" font-weight="600">${ms}</text>`,
        );
      }
    }
  }
  return [...svg, "</svg>", ""].join("\n");
}

if (import.meta.main) await Bun.write(import.meta.dir + "/../../assets/ashburn-latency.svg", await latencyChart());
