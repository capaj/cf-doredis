import { expect, test } from "bun:test";
import { regions, samples, type Region } from "../bench/duel/cases";
import type { Run } from "../bench/d1/cases";
import { report, summarize } from "../bench/d1/summary";

async function load(region: Region, prefix = ""): Promise<Run> {
  return Bun.file(import.meta.dir + `/../bench/results/d1-${prefix}${region}.json`).json();
}

test("replicated D1 tables reproduce and identify actual replica hits", async () => {
  expect(await report()).toBe(await Bun.file(import.meta.dir + "/../bench/d1/results.md").text());
  for (const region of regions) {
    const us = region === "us-east-1";
    const run = await load(region, us ? "weur-" : "");
    const results = summarize(run, region, run.before.us?.name ?? run.before.name, us ? "WEUR" : "ENAM");
    for (const row of results) expect(row.wins + row.ties + row.losses).toBe(samples);
    const gets = run.observations.filter(r => r.trial === "get");
    expect(gets.filter(r => r.d1First)).toHaveLength(samples / 2);
    expect(gets.filter(r => !r.timing.route.primary)).toHaveLength(samples);
  }
});

test("incomplete or mixed-primary D1 runs stay out of the comparison", async () => {
  const us = await load("us-east-1", "weur-first-");
  const eu = await load("eu-central-1", "weur-first-");
  expect(() => summarize(us, us.region, us.before.name, "WEUR")).toThrow("Missing samples");
  expect(() => summarize(eu, eu.region, us.before.name, "WEUR")).toThrow("Invalid timing or routing");
});

test("reject changed placement, order, duplicates and incorrect D1 controls", async () => {
  const run = await load("eu-central-1");
  const check = () => summarize(run, run.region, run.before.us!.name, "ENAM");
  const first = run.observations[0]!;
  first.d1First = !first.d1First;
  expect(check).toThrow("Unexpected observation");
  first.d1First = !first.d1First;
  const control = run.observations.find(r => r.trial === "primary")!;
  control.timing.route.primary = false;
  expect(check).toThrow("Invalid timing or routing");
  control.timing.route.primary = true;
  run.after.us!.object.trace = "XXX";
  expect(check).toThrow("Shared DO mismatch");
  run.after.us!.object.trace = "IAD";
  run.observations[1] = first;
  expect(check).toThrow("Unexpected observation");
});
