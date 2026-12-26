// These are AgentHerd's own regressions. They say nothing about a CLI in the matrix.
import { execFile } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface RuntimeCheck {
  id: string;
  status: "pass" | "fail" | "unsupported" | "unverified";
  passed: number;
  failed: number;
  skipped: number;
}

const root = fileURLToPath(new URL("../../", import.meta.url));
const core = "packages/core/test/e2e/";
const client = "packages/acp-client/test/";
const qwen = `${core}qwen.e2e.test.ts`;
const tree = `${client}process-tree.test.ts`;

// Each group matches a file and a Vitest full name (suite and case). The Qwen fixtures
// restart the Herd on the same database and record what each new ACP process received.
const groups = [
  {
    id: "session-recovery",
    file: qwen,
    name: /^E2E-AGENT-QWEN-MODE (continues a |stops without replay or fallback after )/,
  },
  {
    id: "history-consistency",
    file: qwen,
    name: /^E2E-AGENT-QWEN-ACCOUNT sets the original Qwen model before prompting the (saved|replacement) session$/,
  },
  {
    id: "account-isolation",
    file: qwen,
    name: /^E2E-AGENT-QWEN-ACCOUNT (never replays |never switches from |only reopens |stops when )/,
  },
  { id: "timeout", file: `${core}acp-timeout.e2e.test.ts`, name: /^E2E-ACP-STARTUP-TIMEOUT / },
  { id: "crash", file: `${core}agent-exit.e2e.test.ts`, name: /^E2E-AGENT-LIFECYCLE / },
  {
    id: "connection-loss",
    file: `${client}lifecycle.test.ts`,
    name: /^(reaps a live agent |revokes approval |cancels open approvals |keeps the real exit code |leaves a quiet turn )/,
  },
  { id: "process-cleanup", file: tree, name: /^reaps only the agent's tree / },
  { id: "windows-wrapper", file: tree, name: /^reaps a Windows \.cmd wrapper / },
];

const files = [...new Set(groups.map((group) => group.file))];

// Vitest 5 writes output.json by default. Use this module as its config so the raw
// report, which can contain diagnostic text and local paths, stays in the pipe.
export default {
  test: {
    include: files,
    reporters: [["json", { stdout: true }]],
    silent: true,
    maxWorkers: 1,
    testTimeout: 15_000,
    hookTimeout: 30_000,
  },
};

function unchecked(id: string): RuntimeCheck {
  return { id, status: "unverified", passed: 0, failed: 0, skipped: 0 };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function summarizeRuntime(
  stdout: string,
  exitCode: number | null | "timeout",
): RuntimeCheck[] {
  const checks = groups.map(({ id }) => unchecked(id));
  const failedRun = (id = "vitest") => [...checks, { ...unchecked(id), status: "fail" as const }];
  if (exitCode === "timeout") return failedRun("vitest-timeout");
  if (exitCode === null) return failedRun();
  let report: unknown;
  try {
    report = JSON.parse(stdout);
  } catch {
    return failedRun();
  }
  if (
    !record(report) ||
    typeof report.success !== "boolean" ||
    (report.success && exitCode !== 0) ||
    !Array.isArray(report.testResults)
  ) {
    return failedRun();
  }
  let unmappedFailure = false;
  let total = 0;
  const seen = new Set<string>();
  for (const file of report.testResults) {
    if (
      !record(file) ||
      typeof file.name !== "string" ||
      !Array.isArray(file.assertionResults) ||
      (file.status !== "passed" && file.status !== "failed")
    ) {
      return failedRun();
    }
    const path = file.name.replaceAll("\\", "/");
    const fileName = files.find(
      (name) => path === name || path === join(root, name).replaceAll("\\", "/"),
    );
    if (!fileName || seen.has(fileName)) return failedRun();
    seen.add(fileName);
    total += file.assertionResults.length;
    let failedAssertion = false;
    for (const test of file.assertionResults) {
      if (!record(test) || typeof test.fullName !== "string") return failedRun();
      const { fullName, status } = test;
      if (
        status !== "passed" &&
        status !== "failed" &&
        status !== "skipped" &&
        status !== "pending" &&
        status !== "todo"
      )
        return failedRun();
      const index = groups.findIndex((g) => g.file === fileName && g.name.test(fullName));
      const check = checks[index];
      if (status === "failed") {
        failedAssertion = true;
        if (!check) unmappedFailure = true;
      }
      if (!check) continue;
      if (status === "passed") check.passed++;
      else if (status === "failed") check.failed++;
      else check.skipped++;
    }
    if (file.status === "failed" && !failedAssertion) {
      // A setup or teardown error may leave no failed assertions in a failing file.
      for (const [index, check] of checks.entries()) {
        if (groups[index]?.file === fileName) check.status = "fail";
      }
    }
  }
  if (!total || total !== report.numTotalTests) return failedRun();
  for (const check of checks) {
    if (check.status === "fail" || check.failed > 0) check.status = "fail";
    else if (check.skipped === 0 && check.passed > 0) check.status = "pass";
    else if (
      check.id === "windows-wrapper" &&
      process.platform !== "win32" &&
      check.passed === 0 &&
      check.skipped > 0
    )
      check.status = "unsupported";
  }
  // A process error or suite failure may not belong to any individual assertion.
  if (
    unmappedFailure ||
    ((exitCode !== 0 || !report.success) && !checks.some((c) => c.status === "fail"))
  ) {
    return failedRun();
  }
  return checks;
}

export function runRuntime(): Promise<RuntimeCheck[]> {
  const runner = join(root, "node_modules", "vitest", "vitest.mjs");
  const args = [runner, "run", "--config", fileURLToPath(import.meta.url)];
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      args,
      {
        cwd: root,
        encoding: "utf8",
        windowsHide: true,
        timeout: 180_000,
        killSignal: "SIGKILL",
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout) => {
        const code = !error
          ? 0
          : error.killed && error.signal === "SIGKILL"
            ? "timeout"
            : typeof error.code === "number"
              ? error.code
              : null;
        resolve(summarizeRuntime(stdout, code));
      },
    );
  });
}
