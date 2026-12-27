// Only the local owner can attach checks to a reviewed workflow. No model chooses a program.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { killTree } from "@agentherd/acp-client";
import type { Item } from "@agentherd/protocol";
import type { Following, HerdContext } from "./herd-context.ts";
import { decide } from "./pipeline.ts";
import { HERDER_LABEL } from "./result-check.ts";
import type { Store } from "./store.ts";
import { runGit, type TaskWorkspace } from "./workspace.ts";

export interface VerificationSpec {
  files: string[];
  commit: boolean;
  test?: string;
  corrections: number;
}
export type CheckStatus = "passed" | "failed" | "unverified";
export interface TestReceipt {
  status: CheckStatus | "refused" | "timeout" | "cancelled";
  exitCode: number | null;
  passed: number;
  failed: number;
}
export interface VerificationRecord {
  turnId: string;
  at: string;
  round: number;
  status: CheckStatus;
  files: { path: string; status: CheckStatus }[];
  commit?: string | null;
  test?: TestReceipt & { path: string };
  correcting: boolean;
}
export interface WorkspaceFacts {
  applied: number;
  conflicts: number;
  commit?: string;
}
export function validEvidencePath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    path.length <= 200 &&
    path
      .split("/")
      .every(
        (part) =>
          /^[\p{L}\p{N}_][\p{L}\p{N} ._-]*$/u.test(part) &&
          !/[. ]$/.test(part) &&
          !/^((?:con|aux|prn|nul|com\d|lpt\d)(?:\..*)?|node_modules|venv)$/i.test(part),
      )
  );
}
export function verificationSpec(raw: unknown, redact: (s: string) => string): VerificationSpec {
  const invalid = () => new Error("Invalid workflow verification");
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    Object.keys(raw).some((k) => !["files", "test", "commit", "corrections"].includes(k))
  )
    throw invalid();
  const { files, commit, test, corrections } = raw as VerificationSpec;
  if (
    !Array.isArray(files) ||
    files.length > 12 ||
    new Set(files).size !== files.length ||
    typeof commit !== "boolean" ||
    !Number.isInteger(corrections) ||
    corrections < 0 ||
    corrections > 2 ||
    (!files.length && !commit && !test)
  )
    throw invalid();
  const checked = Array.from(files, (file) => {
    if (!validEvidencePath(file) || redact(file) !== file) throw invalid();
    return file;
  });
  if (
    test !== undefined &&
    (!validEvidencePath(test) ||
      !/(?:^|\.)(test|spec)\.[cm]?[jt]s$/i.test(test) ||
      redact(test) !== test)
  )
    throw invalid();
  return { files: checked, commit, corrections, ...(test ? { test } : {}) };
}

function inside(root: string, path: string) {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== "" && part !== ".." && !part.startsWith(`..${sep}`);
}

/** Never follow symlinks, including a linked parent directory, out of a worktree. */
function localFile(ws: TaskWorkspace, path: string) {
  if (!ws.root || ws.kind !== "copy" || !validEvidencePath(path)) throw new Error("Unsafe file");
  const root = realpathSync.native(ws.root);
  const cwd = realpathSync.native(ws.cwd);
  if (
    lstatSync(ws.root).isSymbolicLink() ||
    relative(root, cwd) !== relative(resolve(ws.root), resolve(ws.cwd)) ||
    (root !== cwd && !inside(root, cwd))
  )
    throw new Error("Unsafe workspace");
  let target = cwd;
  for (const part of path.split("/")) {
    target = join(target, part);
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink() || !inside(cwd, realpathSync.native(target)))
      throw new Error("Linked file");
  }
  if (!lstatSync(target).isFile()) return;
  return target;
}

const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A test must not supply its own deliverable or change during approval. */
async function evidenceVersion(ws: TaskWorkspace, spec: VerificationSpec) {
  if (!spec.test || !localFile(ws, spec.test)) return;
  const files: (string | null)[] = [];
  for (const path of [spec.test, ...spec.files]) {
    const file = localFile(ws, path);
    if (!file) {
      files.push(null);
      continue;
    }
    if (lstatSync(file).size > 8 * 1024 * 1024) return;
    files.push(
      createHash("sha256")
        .update(await readFile(file))
        .digest("hex"),
    );
  }
  const head = (await git(ws, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (!oid.test(head)) return;
  return JSON.stringify({ files, head });
}
async function git(ws: TaskWorkspace, args: string[]) {
  return runGit(["--no-replace-objects", ...args], {
    cwd: ws.cwd,
    env: { GIT_LITERAL_PATHSPECS: "1", GIT_OPTIONAL_LOCKS: "0" },
  });
}

/** The detached task HEAD must advance from its original snapshot. Sync commits do not move HEAD. */
export async function verifiedCommit(ws: TaskWorkspace): Promise<string | null> {
  if (ws.kind !== "copy" || !ws.start || !oid.test(ws.start)) return null;
  const head = (await git(ws, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (!oid.test(head) || head === ws.start) return null;
  const base = (await git(ws, ["merge-base", ws.start, head])).trim();
  if (base !== ws.start) return null;
  const changed = await git(ws, [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--name-only",
    "-z",
    ws.start,
    head,
    "--",
    ".",
  ]);
  return changed ? head : null;
}

export async function changedFile(
  ws: TaskWorkspace,
  path: string,
  requireCommit: boolean,
): Promise<CheckStatus> {
  try {
    if (!localFile(ws, path)) return "failed";
    const baseline = ws.baseline ?? ws.start;
    if (!baseline || !oid.test(baseline)) return "unverified";
    const diff = (rev: string) =>
      git(ws, [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--name-only",
        "-z",
        rev,
        "--",
        path,
      ]);
    const added = await git(ws, ["ls-files", "--others", "--exclude-standard", "-z", "--", path]);
    if (requireCommit && (added || (await diff("HEAD")))) return "failed";
    return added || (await diff(baseline)) ? "passed" : "failed";
  } catch {
    return "unverified";
  }
}

function skipped(status: TestReceipt["status"] = "unverified"): TestReceipt {
  return { status, exitCode: null, passed: 0, failed: 0 };
}

/** Invoke a single local Node test file without a shell, after a separate owner decision.
 * A clean environment limits credential inheritance. Repository code still runs with OS user rights.
 */
export async function runNodeTest(
  ws: TaskWorkspace,
  path: string,
  signal: AbortSignal,
  timeoutMs = 60000,
): Promise<TestReceipt> {
  if (signal.aborted) return skipped("cancelled");
  const file = localFile(ws, path);
  if (!file || !/(?:^|\.)(test|spec)\.[cm]?[jt]s$/i.test(path)) return skipped();
  const home = mkdtempSync(join(tmpdir(), "agentherd-check-"));
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    TEMP: home,
    TMP: home,
    TMPDIR: home,
    CI: "true",
    NO_COLOR: "1",
    ELECTRON_RUN_AS_NODE: "1",
  };
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|LANG|LC_ALL)$/i.test(name))
      env[name] = value;
  }
  try {
    return await new Promise<TestReceipt>((resolve) => {
      const child = spawn(
        process.execPath,
        ["--test", "--test-reporter=tap", "--test-concurrency=1", file],
        {
          cwd: ws.cwd,
          env,
          windowsHide: true,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      let termination: TestReceipt["status"] | undefined;
      let tail = "";
      const stop = (reason: TestReceipt["status"]) => {
        if (termination || child.exitCode !== null || child.signalCode !== null) return;
        termination = reason;
        if (process.platform !== "win32" && child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
            return;
          } catch {
            /* The runner may have exited. */
          }
        }
        killTree(child, "SIGKILL");
      };
      const abort = () => stop("cancelled");
      const timer = setTimeout(() => stop("timeout"), timeoutMs);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      // TAP's final counters are bounded. Never persist test text or process diagnostics.
      child.stdout.on("data", (chunk: Buffer) => {
        tail = (tail + chunk.toString("utf8")).slice(-4096);
      });
      child.on("error", () => {
        termination ??= "unverified";
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (termination || signal.aborted) {
          resolve(skipped(termination ?? "cancelled"));
          return;
        }
        const counters = Array.from(
          tail.matchAll(
            /^# pass (\d+)\r?\n# fail (\d+)\r?\n# cancelled (\d+)\r?\n# skipped (\d+)\r?\n# todo (\d+)/gm,
          ),
        ).at(-1);
        const passed = Number(counters?.[1] ?? 0),
          failed = Number(counters?.[2] ?? 0);
        // Node can mark a file that defines no tests as a successful file-level subtest.
        const namedTest = Array.from(tail.matchAll(/^# Subtest: (.+)$/gm)).some(
          (m) => !m[1]?.trim().endsWith(basename(file)),
        );
        const status =
          code === null || !counters || Number(counters[3]) !== 0
            ? "unverified"
            : code !== 0 || failed > 0
              ? "failed"
              : passed > 0 && namedTest && Number(counters[4]) === 0 && Number(counters[5]) === 0
                ? "passed"
                : "unverified";
        resolve({ status, exitCode: code, passed, failed });
      });
    });
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function confirm(
  ctx: HerdContext,
  f: Following,
  path: string,
  signal: AbortSignal,
): Promise<boolean> {
  const { store, clock } = ctx;
  if (signal.aborted || f.ended) return false;
  const command = `node --test --test-reporter=tap --test-concurrency=1 "${path}"`;
  const title =
    ctx.opts.locale === "en" ? "Run project test in the task copy" : "在任务副本运行项目测试";
  const item: Item = {
    id: randomUUID(),
    sessionId: f.task.id,
    cwd: f.cwd,
    profileId: f.profile.id,
    kind: "permission",
    state: "open",
    createdAt: clock.now().toISOString(),
    risk: "high",
    title,
    body: command,
    toolCall: { kind: "execute", title, command, paths: [path] },
  };
  const rule = decide(item, {
    mode: ctx.mode(),
    rules: store.listRules(),
    home: ctx.opts.userHome,
    ...(ctx.opts.extraGuards ? { extraGuards: ctx.opts.extraGuards } : {}),
  });
  if (rule.decision.action === "deny") return false;
  store.insertItem(item);
  ctx.registry.set(f.task.id, "waiting-approval");
  try {
    const approved = await new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const finish = (allow: boolean) => {
        if (settled) return false;
        settled = true;
        signal.removeEventListener("abort", abort);
        resolve(allow);
        return true;
      };
      const abort = () => finish(false);
      signal.addEventListener("abort", abort, { once: true });
      const detail =
        ctx.opts.locale === "en"
          ? "This runs project code, including uncommitted changes, with your OS permissions."
          : "将以当前系统用户权限运行项目代码，包含尚未提交的更改。";
      void ctx.inbox
        .add(
          item,
          { answer: (a) => finish(a === "allow"), expire: abort },
          rule.decision.reason,
          f.task.title,
          "owner-check",
          detail,
        )
        .catch(reject);
    });
    return approved && !signal.aborted && !f.ended;
  } finally {
    if (!f.ended) ctx.registry.set(f.task.id, "working");
  }
}

export function verificationLog(store: Store, id: string): VerificationRecord[] {
  return store.getState<VerificationRecord[]>(`task.verification.v1.${id}`) ?? [];
}

/** Every correction is a new ACP turn under the same approvals and routing budget. */
export async function verifyTurn(
  ctx: HerdContext,
  f: Following,
  turnId: string,
  spec: VerificationSpec,
  round: number,
  signal: AbortSignal,
) {
  const ws = f.workspace;
  const key = `task.verification.v1.${f.task.id}`;
  const result: VerificationRecord = {
    turnId,
    at: ctx.clock.now().toISOString(),
    round,
    files: [],
    status: "unverified",
    correcting: false,
  };
  if (ws?.kind === "copy" && !signal.aborted) {
    if (spec.test) {
      const path = spec.test;
      let receipt = skipped();
      try {
        const before = await evidenceVersion(ws, spec);
        if (ctx.store.refusedSteps(f.task.id).length) receipt = skipped("refused");
        else if (before) {
          const allowed = await confirm(ctx, f, path, signal);
          if (!allowed) receipt = skipped(signal.aborted ? "cancelled" : "refused");
          else if (before === (await evidenceVersion(ws, spec))) {
            receipt = await runNodeTest(ws, path, signal);
            if (before !== (await evidenceVersion(ws, spec))) receipt = skipped();
          }
        }
      } catch {
        receipt = skipped();
      }
      result.test = { ...receipt, path };
    }
    if (!signal.aborted && !f.ended) {
      const statuses: CheckStatus[] = [];
      for (const path of spec.files) {
        const status = await changedFile(ws, path, spec.commit);
        result.files.push({ path, status });
        statuses.push(status);
      }
      if (spec.commit) {
        try {
          result.commit = await verifiedCommit(ws);
          statuses.push(result.commit ? "passed" : "failed");
        } catch {
          statuses.push("unverified");
        }
      }
      if (result.test)
        statuses.push(
          result.test.status === "passed"
            ? "passed"
            : result.test.status === "failed"
              ? "failed"
              : "unverified",
        );
      if (statuses.length && !statuses.includes("unverified"))
        result.status = statuses.includes("failed") ? "failed" : "passed";
    }
  }
  if (signal.aborted || f.ended) result.status = "unverified";
  const missing = result.files.filter((r) => r.status === "failed").map((r) => r.path);
  const failedTest = result.test?.status === "failed";
  const retry =
    result.status === "failed" &&
    (missing.length > 0 || failedTest) &&
    round <= spec.corrections &&
    !f.ended &&
    !signal.aborted &&
    !f.pushNote &&
    ctx.store.refusedSteps(f.task.id).length === 0 &&
    !ctx.store.actions.forTask(f.task.id).some((a) => a.state === "unsure");
  result.correcting = !!retry;
  const history = verificationLog(ctx.store, f.task.id);
  ctx.store.setState(key, [...history, result].slice(-3));
  ctx.store.audit("task.verification", {
    taskId: f.task.id,
    round,
    status: result.status,
    correcting: result.correcting,
  });
  const prompt = retry
    ? [
        HERDER_LABEL,
        "The owner's existing checks did not pass. Correct only the missing work within the original request. Do not change the checks, repeat refused steps, publish, send or grant any permissions. Report any remaining gap.",
        ...(missing.length ? [`Required changes still missing: ${JSON.stringify(missing)}`] : []),
        ...(failedTest
          ? [
              `The approved test returned exit code ${result.test?.exitCode}. Fix the cause, not the test.`,
            ]
          : []),
      ].join("\n")
    : undefined;
  return { result, prompt };
}
