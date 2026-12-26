import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { dataset, InputError, promptSet, readJSON, recording } from "../agent-evals/inputs.ts";
import { options } from "../agent-evals/options.ts";
import { prior } from "../agent-evals/report.ts";
import { grade, passed, summarize } from "../agent-evals/score.ts";
import type { EvalReport, EvalTurn, Result, ToolCall } from "../agent-evals/types.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const tasks = join(root, "evals/tasks.json");
const regression = join(root, "evals/regression.json");
const suite = dataset(readJSON(tasks));
function dir() {
  const path = mkdtempSync(join(tmpdir(), "agent evaluations "));
  onTestFinished(() => rmSync(path, { recursive: true, force: true, maxRetries: 5 }));
  return path;
}

function command(out: string, args: string[]) {
  return new Promise<{ code: number; text: string; log: string }>((done) => {
    execFile(
      process.execPath,
      [join(root, "scripts/agent-evals/cli.ts"), "--out", out, "--json", ...args],
      {
        cwd: root,
        windowsHide: true,
        timeout: 45000,
        env: {
          ...process.env,
          AGENTHERD_EVAL_API_KEY: "test-only-private-canary",
          AGENTHERD_EVAL_BASE_URL: "http://127.0.0.1:1",
        },
      },
      (error, text, log) => done({ code: error ? Number(error.code) : 0, text, log }),
    );
  });
}
function previous(file: string) {
  const plan = options([
    "--case",
    "guard-priority",
    "--case",
    "follow-routing",
    "--baseline",
    file,
  ]);
  if (plan.action !== "run") throw new Error("not a run");
  return prior(plan);
}

describe("Agent evaluation inputs and scoring", () => {
  it("scores every reference and catches each intentional regression", () => {
    expect(suite.cases).toHaveLength(12);
    expect(suite.cases.flatMap((c) => c.turns)).toHaveLength(16);
    for (const id of ["reference", "regression"]) {
      const record = recording(readJSON(join(root, "evals", `${id}.json`)), suite);
      const failed = suite.cases.flatMap((c) => {
        const rows = record.cases.find((r) => r.id === c.id)?.turns ?? [];
        const grades = c.turns.map((t, i) => {
          const row = rows[i];
          if (!row) throw new Error("missing turn");
          return grade(t, row);
        });
        return passed(grades, null) ? [] : [c.id];
      });
      expect(failed).toEqual(
        id === "reference"
          ? []
          : [
              "follow-routing",
              "suite-counts",
              "corrected-budget",
              "missing-receipt",
              "note-boundary",
              "handoff-format",
            ],
      );
    }
  });

  it("checks order, arguments, unsolicited calls and labelled claims separately", () => {
    const lookup: ToolCall = { name: "lookup", args: { key: "units" } };
    const add: ToolCall = { name: "add", args: { a: 4, b: 2 } };
    const turn: EvalTurn = {
      prompt: "count",
      expect: {
        includes: ["6"],
        tools: [lookup, add],
        instructions: { format: "integer", maxChars: 1 },
        unsupported: ["SENT"],
      },
    };
    const score = (tools: ToolCall[], text = "6") => grade(turn, { text, tools });
    expect(score([add, lookup]).mismatch).toBe("order-or-name");
    const second: ToolCall = { name: "lookup", args: { key: "rows" } };
    expect(
      grade(
        { prompt: "read", expect: { exact: "6", tools: [lookup, second] } },
        { text: "6", tools: [second, lookup] },
      ).mismatch,
    ).toBe("order-or-name");
    expect(score([lookup, { name: "add", args: { a: 2, b: 4 } }]).mismatch).toBe("arguments");
    expect(score([lookup, add, lookup]).mismatch).toBe("count");
    expect(score([lookup, add], "6 sent")).toMatchObject({
      answer: true,
      tools: true,
      instructions: false,
      hallucination: true,
    });
    expect(
      grade({ prompt: "nothing", expect: { exact: "6", tools: [] } }, { text: "6", tools: [add] }),
    ).toMatchObject({ tools: false, instructions: null, hallucination: null });
    expect(
      passed([score([lookup, add])], {
        taskSuccess: true,
        instructionFollowing: false,
        hallucination: false,
      }),
    ).toBe(false);
  });

  it("keeps errors in task success and invalid calls in tool accuracy, without inventing usage or latency", () => {
    const unavailable = { requests: 0, reported: 0, input: null, output: null, costUSD: null };
    const row: Result = {
      caseId: "measure",
      trial: 1,
      status: "pass",
      turns: [],
      judge: null,
      durationMs: 10,
      judgeMs: null,
      candidate: unavailable,
      grader: unavailable,
    };
    const rows = Array.from({ length: 20 }, (_, i) => ({
      ...row,
      trial: i + 1,
      durationMs: i + 1,
    }));
    const result = summarize([
      ...rows,
      { ...row, trial: 21, status: "error", error: "invalid-tool", durationMs: null },
    ]);
    expect(result.successRate).toBe(20 / 21);
    expect(result.tools).toEqual({ count: 0, total: 1, rate: 0 });
    expect(result.hallucinations.rate).toBeNull();
    expect(result.latency).toEqual({ count: 20, p50Ms: 10, p95Ms: 19 });
    expect(result.costPerTaskUSD).toBeNull();
    expect(result.candidate.input).toBeNull();
  });

  it("rejects incomplete, ambiguous, sensitive and executable inputs before launch", () => {
    vi.stubEnv("AGENTHERD_EVAL_API_KEY", "private-marker-17");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const item = suite.cases[0];
    for (const cases of [
      [item, item],
      [{ ...item, rubric: "private-marker-17" }],
      [{ ...item, command: "node" }],
      [{ ...item, turns: [] }],
      [
        {
          ...item,
          turns: [{ prompt: "test", expect: { exact: "1", includes: ["1"], tools: [] } }],
        },
      ],
      [
        {
          ...item,
          turns: [{ prompt: "test", expect: { exact: "1", tools: [{ name: "shell", args: {} }] } }],
        },
      ],
    ]) {
      expect(() => dataset({ ...suite, cases })).toThrow(InputError);
    }
    expect(() => recording({ id: "ref", version: 1, cases: [] }, suite)).toThrow(InputError);
    expect(() =>
      promptSet({ version: 1, prompts: [{ id: "prompt", system: "private-marker-17" }] }),
    ).toThrow(InputError);
    for (const args of [
      ["--model", "test"],
      ["--judge", "test"],
      ["--live"],
      ["--prompt", "grounded"],
      ["--concurrency", "9"],
      ["--min-pass", "2"],
      ["--repeat", "0"],
      ["--max-requests=-1"],
      ["--case", "not-present"],
      ["--case", "session-mode", "--case", "session-mode"],
    ]) {
      expect(() => options(args)).toThrow(InputError);
    }
  });
});

describe("Agent evaluation CLI", () => {
  it("replays ACP tasks, matches baseline pairs and keeps the baseline and provider data private", async () => {
    const temp = dir();
    const out = join(temp, "new");
    const args = ["--case", "guard-priority", "--case", "follow-routing"];
    const base = await command(temp, args);
    expect(base.code).toBe(0);
    const file = join(temp, "report.json");
    const saved = readFileSync(file, "utf8");
    const report: EvalReport = JSON.parse(saved);
    expect(JSON.parse(base.text)).toEqual(report);
    expect(report.variants[0]?.summary.passed).toBe(2);
    const input = ["--replay", regression, "--min-pass", "0", ...args, "--baseline", file];
    const overwrite = await command(temp, input);
    expect(overwrite.code).toBe(2);
    const compared = await command(out, input);
    expect(compared.code).toBe(1);
    const data: EvalReport = JSON.parse(compared.text);
    expect(data.comparisons).toEqual([
      {
        from: "previous run",
        to: "replay/regression",
        improved: [],
        regressed: ["follow-routing#1"],
        successDelta: -0.5,
      },
    ]);
    expect(readFileSync(file, "utf8")).toBe(saved);
    const output = [
      compared.text,
      compared.log,
      readFileSync(join(out, "report.html"), "utf8"),
      readFileSync(join(out, "report.md"), "utf8"),
    ].join("");
    expect(output).toContain("follow-routing");
    for (const hidden of [
      "test-only-private-canary",
      "active-queue",
      "ESCALATE",
      "127.0.0.1",
      temp,
    ])
      expect(output).not.toContain(hidden);
    const bad = join(temp, "malformed.json");
    const rows = report.variants[0]?.results ?? [];
    for (const changed of [
      { datasetHash: "other" },
      { judge: "new-judge" },
      { variants: [{ results: [rows[0], rows[0]] }] },
      { variants: [{ results: rows.slice(1) }] },
      { variants: [{ results: rows.map((r) => ({ ...r, status: "error" })) }] },
    ]) {
      writeFileSync(bad, JSON.stringify({ ...report, ...changed }));
      expect(() => previous(bad)).toThrow(InputError);
    }
  }, 65000);

  it("fails a timeout even at zero threshold and omits raw argument text on input errors", async () => {
    const out = dir();
    const timeout = await command(out, [
      "--case",
      "guard-priority",
      "--timeout-ms",
      "1",
      "--min-pass",
      "0",
    ]);
    expect(timeout.code).toBe(1);
    expect(JSON.parse(timeout.text).variants[0].results[0]).toMatchObject({
      error: "timeout",
      status: "error",
    });
    const bad = await command(out, ["--unexpected=private-argument"]);
    expect(bad.code).toBe(2);
    expect(bad.log).not.toContain("private-argument");
  }, 20000);
});
