// Run the production ACP client under a clean environment. Its supervisor inherits
// the caller's process.env, so changing only profile.env would leak owner settings.
import { fork } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isEntry } from "../entry.ts";
import { type AgentResult, blank, checks } from "./report.ts";
import { qualify } from "./runner.ts";
import type { Target } from "./targets.ts";

const file = fileURLToPath(import.meta.url);

export function workerEnv(home: string): NodeJS.ProcessEnv {
  const paths = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      /^(path|pathext|comspec|systemroot|systemdrive|windir|number_of_processors|processor_architecture|lang|lc_all)$/i.test(
        key,
      ),
    ),
  );
  return {
    ...paths,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_CACHE_HOME: home,
    XDG_DATA_HOME: home,
    TEMP: home,
    TMP: home,
    TMPDIR: home,
    AGENTHERD_HOME: join(home, "herd"),
    CODEX_HOME: join(home, "codex"),
    CLAUDE_CONFIG_DIR: join(home, "claude"),
    QWEN_CODE_HOME: home,
    QWEN_CODE_MEMORY_BASE_DIR: join(home, "notes"),
    NO_COLOR: "1",
    NO_BROWSER: "1",
    DISABLE_TELEMETRY: "1",
    QWEN_CODE_TELEMETRY_ENABLED: "false",
    CI: "true",
  };
}

type Job = { target: Target; home: string; timeoutMs: number };

if (isEntry(process.argv[1], import.meta.url) && process.send) {
  process.on("disconnect", () => process.exit(1));
  process.once("message", async ({ target, home, timeoutMs }: Job) => {
    try {
      const data = await qualify(target, home, process.cwd(), timeoutMs);
      process.send?.(data, (error) => process.exit(error ? 1 : 0));
    } catch {
      process.exitCode = 1;
      process.disconnect?.();
    }
  });
}

function failed(target: Target, reason: string) {
  const data = blank(target);
  data.checks.cleanup = { status: "fail", reason };
  return data;
}

async function execute(job: Job, cwd: string): Promise<AgentResult> {
  const { target, home, timeoutMs } = job;
  return new Promise((resolve) => {
    // The IPC channel belongs to the test worker. Agent stdout and stderr never become
    // its report. The outer deadline also bounds a stuck launcher or cleanup.
    const child = fork(file, [], {
      cwd,
      execArgv: [],
      env: workerEnv(home),
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    let data: AgentResult | undefined;
    let expired = false;
    const limit = setTimeout(
      () => {
        expired = true;
        child.kill("SIGKILL");
      },
      // Restart can repeat cleanup, initialize, model and mode.
      timeoutMs * (checks.length + 4) + 10_000,
    );
    child.once("message", (message: AgentResult) => {
      data = message;
    });
    child.once("error", () => {
      child.kill("SIGKILL");
    });
    child.once("close", (code) => {
      clearTimeout(limit);
      resolve(
        code === 0 && data && !expired
          ? data
          : failed(target, expired ? "worker-timeout" : "worker-failed"),
      );
    });
    child.send(job, (error) => {
      if (error && child.exitCode === null) child.kill("SIGKILL");
    });
  });
}

export async function runTarget(target: Target, timeoutMs: number): Promise<AgentResult> {
  const home = mkdtempSync(join(tmpdir(), "agentherd-compat-"));
  const cwd = join(home, "project");
  let data: AgentResult;
  try {
    mkdirSync(cwd);
    data = await execute({ target, home, timeoutMs }, cwd);
  } catch {
    data = failed(target, "worker-failed");
  }
  try {
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  } catch {
    data.checks.cleanup = { status: "fail", reason: "temporary-home-busy" };
  }
  return data;
}
