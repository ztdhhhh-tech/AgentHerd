import { describe, expect, it } from "vitest";
import { html } from "../agent-evals/html.ts";
import { summarize } from "../agent-evals/score.ts";
import type { Charge, EvalReport, Result } from "../agent-evals/types.ts";

const none: Charge = { requests: 0, reported: 0, input: null, output: null, costUSD: null };
function row(trial: number): Result {
  return {
    trial,
    caseId: "trace-gap",
    status: "pass",
    durationMs: 1250,
    judgeMs: null,
    turns: [
      {
        answer: true,
        tools: true,
        expected: [],
        observed: [],
        instructions: true,
        hallucination: null,
      },
    ],
    judge: null,
    candidate: none,
    grader: none,
  };
}

function sample(results: Result[]): EvalReport {
  return {
    schemaVersion: 1,
    createdAt: "2026-12-26T00:00:00Z",
    dataset: "agent-tasks",
    datasetHash: "abc",
    judge: null,
    repeat: results.length,
    minPass: 0.85,
    ok: results.every((r) => r.status === "pass"),
    variants: [
      {
        id: "reference",
        source: "replay",
        model: null,
        prompt: null,
        fingerprint: "def",
        summary: summarize(results),
        results,
      },
    ],
    comparisons: [],
  };
}

describe("offline evaluation HTML", () => {
  it("shows coverage, missing data, timing, tool failures and paired case IDs", () => {
    const fail: Result = {
      ...row(2),
      status: "fail",
      turns: [
        {
          answer: true,
          tools: false,
          expected: ["lookup", "add"],
          observed: ["add", "lookup"],
          mismatch: "order-or-name",
          instructions: false,
          hallucination: true,
        },
      ],
    };
    const report = sample([row(1), fail]);
    report.comparisons = [
      {
        from: "previous",
        to: "reference",
        improved: [],
        regressed: ["trace-gap#2"],
        successDelta: -0.5,
      },
    ];
    const output = html(report);
    expect(output).toContain("Minimum success 85%");
    expect(output).toContain("1 / 2");
    expect(output).toContain("0 / 1");
    expect(output).toContain("1 / 1");
    expect(output).toContain("-50 pp");
    expect(output).toContain("trace-gap#2");
    expect(output).toContain("1.25 s");
    expect(output).toContain("<td>—</td>");
    expect(output).not.toContain("$0");
    expect(output.match(/<details>/g)).toHaveLength(2);
    expect(output).toContain("Trial 2");
    expect(output).toContain("Tool name or order differs");
    expect(output).toContain("Expected lookup → add");
    expect(output).toContain("Observed add → lookup");
    expect(output).toContain("Flagged");
  });

  it("separates usage, judge failures and unknown cost from free requests", () => {
    const candidate = { requests: 1, reported: 1, input: 1101, output: 12, costUSD: 0 };
    const grader = { requests: 1, reported: 1, input: 113, output: 45, costUSD: 0.00021 };
    const report = sample([
      {
        ...row(1),
        candidate,
        grader,
        judgeMs: 56,
        status: "fail",
        judge: { taskSuccess: false, instructionFollowing: true, hallucination: false },
      },
      {
        ...row(2),
        candidate: { ...none, requests: 1 },
        status: "error",
        error: "timeout",
        turns: [],
        durationMs: null,
      },
    ]);
    report.judge = "grader";
    const output = html(report);
    expect(output).toContain("Candidate</th><td>1 / 2</td>");
    expect(output).toContain("Judge</th><td>1 / 1</td>");
    expect(output).toContain("1,101");
    expect(output).toContain("<td>$0</td>");
    expect(output).toContain("<td>$0.00021</td>");
    expect(output).toContain("Judge · Task");
    expect(output).toContain("56 ms");
    expect(output).toContain("Error · timeout");
    expect(output).not.toMatch(/NaN|undefined|null/);
  });

  it("escapes labels and renders portable markup without embedding raw report data", () => {
    const label = '</style><script>alert("x")</script>&';
    const report = sample([{ ...row(1), caseId: label }]);
    report.dataset = label;
    report.judge = label;
    report.variants = report.variants.map((v) => ({
      ...v,
      id: label,
      source: "model",
      model: label,
      prompt: label,
      fingerprint: label,
    }));
    report.comparisons = [
      { from: label, to: label, successDelta: 0.25, improved: [label], regressed: [] },
    ];
    const output = html({ ...report, ...{ injected: "private-message" } });
    expect(output).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;");
    expect(output).not.toMatch(/<script|<link|https?:\/\/|private-message/);
    expect(output).toContain("default-src 'none'");
    expect(output).toContain("+25 pp");
    expect(output).toContain('href="#variant-0"');
    expect(output).toContain('id="variant-0"');
  });
});
