import { expect, it } from "vitest";
import { benchmark, holdout, tasks, tools } from "../tool-evals/benchmark.ts";

it("uses disjoint labels for 200 inert tools and reports misses separately from failed calls", async () => {
  const names = new Set(tools.map((t) => t.name));
  expect(names.size).toBe(200);
  const main = new Set<string>(tasks.map(([, expected]) => expected));
  for (const [, expected] of [...tasks, ...holdout]) expect(names.has(expected)).toBe(true);
  for (const [, expected] of holdout) expect(main.has(expected)).toBe(false);
  const report = await benchmark();
  expect(report.model).toBe("lexical");
  expect(report.demand.top1).toBeGreaterThanOrEqual(25);
  expect(report.demand.recall5).toBeGreaterThanOrEqual(report.demand.top1);
  expect(report.demand.correctCalls).toBe(report.demand.top1);
  expect(report.demand.successfulResponses).toBe(report.demand.attempts);
  expect(report.demand.successfulResponses).toBeGreaterThan(report.demand.correctCalls);
  expect(report.demand.estimatedTokens).toBeLessThan(report.full.estimatedTokens * 0.2);
  expect((await benchmark(undefined, "holdout")).queries).toBe(20);
});
