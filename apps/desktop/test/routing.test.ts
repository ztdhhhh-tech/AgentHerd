import { expect, it } from "vitest";
import { evalScores, routingPolicy } from "../src/renderer/src/routing.ts";

it("imports only a matching measured model and never persists observations", () => {
  const variant = {
    model: "vendor/model",
    source: "model",
    prompt: "brief",
    results: [{ status: "pass", output: "private" }, { status: "fail" }],
  };
  const report = {
    schemaVersion: 1,
    variants: [
      variant,
      { ...variant, source: "replay" },
      { ...variant, results: [{ status: "error" }] },
    ],
  };
  expect(evalScores(report, "gateway/vendor/model")).toEqual([
    { label: "brief", passed: 1, total: 2 },
  ]);
  expect(evalScores(report, "svc/another")).toEqual([]);
});
it("keeps unpriced and zero-priced models distinct and refuses a partial quote", () => {
  const row = { input: "", output: "", window: "", tools: true };
  expect(routingPolicy(true, "cost", "", "", new Map([["x", row]])).models).toEqual([]);
  expect(() =>
    routingPolicy(true, "cost", "", "", new Map([["x", { ...row, input: "0" }]])),
  ).toThrow();
  expect(
    routingPolicy(true, "cost", "500", "0", new Map([["x", { ...row, input: "0", output: "0" }]])),
  ).toMatchObject({
    dailyTokens: 500,
    taskUsd: 0,
    models: [{ ref: "x", rate: { input: 0, output: 0 } }],
  });
});
