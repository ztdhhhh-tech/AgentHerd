import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import config, { summarizeRuntime } from "../acp-compat/runtime.ts";

const qwen = "packages/core/test/e2e/qwen.e2e.test.ts";
const history =
  "E2E-AGENT-QWEN-ACCOUNT sets the original Qwen model before prompting the saved session";
const cleanup = "packages/acp-client/test/process-tree.test.ts";
const result = (fullName: string, status: string) => ({ fullName, status });

describe("ACP runtime regressions", () => {
  it("runs each selected file once and keeps Vitest diagnostics out of artifacts", () => {
    const { include, reporters } = config.test;
    expect(include.length).toBeGreaterThan(0);
    expect(new Set(include).size).toBe(include.length);
    expect(include.every((file) => file.startsWith("packages/") && file.endsWith(".test.ts"))).toBe(
      true,
    );
    expect(reporters).toEqual([["json", { stdout: true }]]);
  });

  it("matches both the file and the suite or case, including Windows paths", () => {
    const absolute = fileURLToPath(new URL(`../../${qwen}`, import.meta.url)).replaceAll("/", "\\");
    const testResults = [
      {
        name: absolute,
        status: "failed",
        assertionResults: [
          result(history, "passed"),
          result("E2E-AGENT-QWEN-MODE continues a saved session that reports default", "passed"),
          result("E2E-AGENT-QWEN-ACCOUNT never replays qwen history to pi", "failed"),
          result("E2E-AGENT-QWEN-APPROVALS unrelated case", "passed"),
        ],
      },
      { name: cleanup, status: "passed", assertionResults: [result(history, "passed")] },
    ];
    const rows = summarizeRuntime(
      JSON.stringify({ testResults, success: false, numTotalTests: 5 }),
      1,
    );
    expect(rows.find((r) => r.id === "history-consistency")).toMatchObject({
      passed: 1,
      status: "pass",
    });
    expect(rows.find((r) => r.id === "session-recovery")).toMatchObject({
      passed: 1,
      status: "pass",
    });
    expect(rows.find((r) => r.id === "account-isolation")).toMatchObject({
      failed: 1,
      status: "fail",
    });
    expect(rows.find((r) => r.id === "process-cleanup")?.status).toBe("unverified");
  });

  it("never credits missing tests, a partially skipped group or an unsupported wrapper", () => {
    const testResults = [
      {
        name: cleanup,
        status: "passed",
        assertionResults: [
          result("reaps only the agent's tree after close", "passed"),
          result("reaps only the agent's tree after agent exit", "skipped"),
          result("reaps a Windows .cmd wrapper and its descendants on abort", "skipped"),
        ],
      },
    ];
    const rows = summarizeRuntime(
      JSON.stringify({ testResults, success: true, numTotalTests: 3 }),
      0,
    );
    expect(rows.find((r) => r.id === "process-cleanup")).toMatchObject({
      passed: 1,
      skipped: 1,
      status: "unverified",
    });
    expect(rows.find((r) => r.id === "windows-wrapper")?.status).toBe(
      process.platform === "win32" ? "unverified" : "unsupported",
    );
    expect(rows.some((r) => r.status === "pass")).toBe(false);
  });

  it("keeps a global failure, invalid JSON and a timeout visible without printing their details", () => {
    const report = JSON.stringify({
      success: true,
      numTotalTests: 1,
      testResults: [
        {
          name: qwen,
          status: "passed",
          message: "private diagnostic",
          assertionResults: [result(history, "passed")],
        },
      ],
    });
    for (const rows of [
      summarizeRuntime(report, 1),
      summarizeRuntime("private diagnostic", 1),
      summarizeRuntime(report, null),
      summarizeRuntime(report.replace('"numTotalTests":1', '"numTotalTests":2'), 0),
      summarizeRuntime(report.replace('"status":"passed"', '"status":"unknown"'), 0),
      summarizeRuntime(JSON.stringify({ success: true, testResults: [], numTotalTests: 0 }), 0),
      summarizeRuntime(JSON.stringify({ success: false, testResults: [] }), 0),
    ]) {
      expect(rows.some((row) => row.status === "fail")).toBe(true);
      expect(rows.some((row) => row.status === "pass")).toBe(false);
      expect(JSON.stringify(rows)).not.toContain("private diagnostic");
    }
    const timedOut = summarizeRuntime(report, "timeout");
    expect(timedOut.at(-1)).toMatchObject({ id: "vitest-timeout", status: "fail" });
    expect(timedOut.some((row) => row.status === "pass")).toBe(false);
  });

  it("does not turn a failing test file into a pass when only teardown failed", () => {
    const testResults = [
      {
        name: qwen,
        status: "failed",
        assertionResults: [result(history, "passed")],
      },
    ];
    const rows = summarizeRuntime(
      JSON.stringify({ success: false, testResults, numTotalTests: 1 }),
      1,
    );
    expect(rows.find((row) => row.id === "history-consistency")).toMatchObject({
      passed: 1,
      failed: 0,
      status: "fail",
    });
  });
});
