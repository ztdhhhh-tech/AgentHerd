// Exercise actual ACP processes and Workspaces. Gate writes on two real pending permissions
// so neither task can complete before both worktrees have the same base snapshot.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { type AgentModels, Herd } from "../../src/herd.ts";
import { Store } from "../../src/store.ts";
import type { WorkflowNode, WorkflowRun } from "../../src/workflow-types.ts";
import { Workspaces } from "../../src/workspace.ts";

const BIN = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
const pause = `
turns:
  - - request_permission:
        toolCall: {id: hold, title: "Check changes", kind: execute, command: "pnpm test"}
        expect: allow
    - message: done
`;
const success = "turns:\n  - - message: done\n";

function node(id: string, needs: string[] = []): WorkflowNode {
  return {
    id,
    needs,
    title: id,
    profileId: id,
    prompt: `Run step ${id}`,
    approval: false,
    retries: 0,
  };
}

async function fixture(
  scripts: Record<string, string>,
  options: { models?: AgentModels; nested?: boolean } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "workflow tasks "));
  const project = join(dir, "repo");
  const home = join(options.nested ? project : dir, "herd");
  mkdirSync(project);
  mkdirSync(home);
  const store = Store.open(":memory:");
  const channel = new FakeChannel();
  const tokens: string[] = [];
  const herd = new Herd({
    home,
    userHome: dir,
    store,
    channel,
    mode: "observe",
    locale: "en",
    boardDebounceMs: 5,
    binding: { ownerId: "owner", channelId: "fake", data: {} },
    ...(options.models ? { agentModels: options.models } : {}),
    profiles: Object.entries(scripts).map(([id, script]) => {
      const file = join(home, `${id}.yaml`);
      writeFileSync(file, script);
      return {
        id,
        name: id,
        command: [process.execPath, BIN, "--script", file],
        env: {},
        exporter: null,
        ...(id === "qwen" ? { ownModels: true } : {}),
      };
    }),
    mcpServer: (token) => {
      tokens.push(token);
      return { name: "agentherd", command: "relay", args: [], env: [{ name: "T", value: token }] };
    },
  });
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await herd.stop();
    store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 6 });
  });
  await herd.start();
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: project, encoding: "utf8", windowsHide: true });
  function initialize() {
    git("init", "--quiet", "-b", "main");
    git("config", "user.name", "Local fixture");
    git("config", "user.email", "local@example.com");
    git("config", "core.autocrlf", "false");
    mkdirSync(join(project, "app"));
    writeFileSync(join(project, "app", "shared.txt"), "initial\n");
    git("add", "--", "app/shared.txt");
    git("commit", "-qm", "Initial state");
  }
  function start(nodes: WorkflowNode[], folder?: string) {
    const run = herd.workflows.start({
      goal: "Coordinate changes",
      concurrency: 2,
      nodes,
      ...(folder ? { project: folder } : {}),
    });
    const current = () => {
      const latest = herd.workflows.get(run.id);
      if (!latest) throw new Error("Missing workflow");
      return latest;
    };
    const until = async (ready: (value: WorkflowRun) => boolean) => {
      const end = Date.now() + 30000;
      while (Date.now() < end) {
        const latest = current();
        if (ready(latest)) return latest;
        await sleep(20);
      }
      throw new Error("Workflow did not reach expected state");
    };
    return { current, until };
  }
  return { herd, store, channel, project, home, initialize, start, git, tokens };
}

describe("E2E-WORKFLOW-TASKS", () => {
  it("isolates parallel edits, leaves the first copy-back intact and waits for conflict resolution", async () => {
    const { initialize, project, start, store, channel, herd, git } = await fixture({
      left: pause,
      right: pause,
      review: success,
    });
    initialize();
    const folder = join(project, "app");
    const { until } = start(
      [node("left"), node("right"), node("review", ["left", "right"])],
      folder,
    );
    await until(() => store.openItems().filter((i) => i.messageRef).length === 2);
    const [a, b] = store.openItems();
    if (!a || !b) throw new Error("Missing permissions");
    expect(a.cwd).not.toBe(b.cwd);
    for (const item of [a, b]) {
      expect(store.task(item.sessionId)?.workspace?.kind).toBe("copy");
      expect(item.cwd).not.toBe(folder);
      expect(readFileSync(join(item.cwd, "shared.txt"), "utf8")).toBe("initial\n");
    }
    writeFileSync(join(a.cwd, "shared.txt"), "first\n");
    writeFileSync(join(b.cwd, "shared.txt"), "second\n");
    expect(readFileSync(join(folder, "shared.txt"), "utf8")).toBe("initial\n");
    await channel.tap(a.id, "allow", "stranger");
    expect(store.openItems()).toHaveLength(2);
    await channel.tap(a.id, "allow");
    await until((run) => run.nodes.some((s) => s.status === "succeeded"));
    await channel.tap(b.id, "allow");
    const conflict = await until((run) => run.nodes.some((s) => s.status === "conflict"));
    const step = conflict.nodes.find((s) => s.status === "conflict");
    if (!step) throw new Error("Missing conflict");
    expect(step.taskId).toBe(b.sessionId);
    expect(step.conflicts).toEqual(["app/shared.txt"]);
    expect(conflict.nodes.find((s) => s.id === "review")?.taskId).toBeUndefined();
    expect(readFileSync(join(folder, "shared.txt"), "utf8")).toBe("first\n");
    expect(git("diff", "--cached", "--name-only")).toBe("");
    expect(existsSync(a.cwd) || existsSync(b.cwd)).toBe(false);
    await herd.takeTaskVersion(b.sessionId);
    expect(readFileSync(join(folder, "shared.txt"), "utf8")).toBe("second\n");
    herd.workflows.act(conflict.id, conflict.revision, { type: "resolve", nodeId: step.id });
    const done = await until((run) => run.status === "succeeded");
    expect(done.nodes.every((s) => s.attempts === 1)).toBe(true);
    expect(herd.openTasks()).toHaveLength(0);
  }, 90000);

  it("does not fall back to running in the owner's work directory", async () => {
    const { project, start, store } = await fixture({ run: success });
    const blocked = await start([node("run")], project).until((run) => run.status === "failed");
    expect(blocked.nodes[0]?.taskId).toBeUndefined();
    expect(store.tasks()).toHaveLength(0);
  }, 45000);

  it("keeps workflow attempts closed to automated continuation and lets the owner follow up", async () => {
    const { store, herd, start } = await fixture({ worker: success });
    const done = await start([node("worker")]).until((run) => run.status === "succeeded");
    const taskId = done.nodes[0]?.taskId;
    if (!taskId) throw new Error("Missing task");
    expect(store.getState(`workflow.task.${taskId}`)).toBe(true);
    for (const source of ["herder", "pull-request"] as const)
      await expect(herd.promptTask(taskId, "Resume automatically", [], source)).rejects.toThrow(
        /workflow/,
      );
    expect(store.prompts(taskId)).toHaveLength(1);
    expect((await herd.promptTask(taskId, "Inspect that result")).stopReason).toBe("end_turn");
    expect(store.prompts(taskId).map((t) => t.text)).toEqual([
      "Run step worker",
      "Inspect that result",
    ]);
    expect(herd.workflows.get(done.id)).toEqual(done);
  }, 30000);

  it("cancels a stalled model check before any agent can start", async () => {
    const check = vi.fn(() => new Promise<{ ok: true }>(() => {}));
    const launchFor = vi.fn(() => ({ env: {} }));
    const { herd, store, start } = await fixture(
      { app: success },
      { models: { list: () => [{ ref: "test/chosen", agents: ["app"] }], check, launchFor } },
    );
    const { until } = start([node("app")]);
    const live = await until(() => check.mock.calls.length === 1);
    herd.workflows.act(live.id, live.revision, { type: "cancel" });
    await herd.workflows.settle();
    expect(launchFor).not.toHaveBeenCalled();
    expect(store.tasks()).toHaveLength(0);
  }, 10000);

  it("never snapshots the private home above a nested project", async () => {
    const { initialize, home, project, start, store, git } = await fixture(
      { run: success },
      { nested: true },
    );
    initialize();
    await start([node("run")], join(project, "app")).until((run) => run.status === "failed");
    expect(store.tasks()).toHaveLength(0);
    expect(existsSync(join(home, "worktrees"))).toBe(false);
    expect(git("for-each-ref", "refs/agentherd")).toBe("");
  }, 45000);

  it("does not release dependents if the worktree could not synchronize", async () => {
    const { initialize, project, start } = await fixture({ run: success, next: success });
    initialize();
    vi.spyOn(Workspaces.prototype, "afterTurn").mockRejectedValue(
      new Error("private sync message"),
    );
    const { until } = start([node("run"), node("next", ["run"])], project);
    const result = await until((run) => run.status === "failed");
    expect(result.nodes[0]).toMatchObject({
      status: "failed",
      error: "Workspace synchronization failed.",
    });
    expect(result.nodes[1]?.taskId).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("private sync message");
  }, 45000);

  it("pins a selected model and never reruns a crash after the prompt", async () => {
    const next = vi.fn(async () => ({ profileId: "fallback", model: "local/another" }));
    const launchFor = vi.fn(() => ({ env: {} }));
    const { start, store } = await fixture(
      { run: "turns:\n  - - crash: 42\n", fallback: success },
      {
        models: {
          list: () => [
            { ref: "local/fixed", agents: ["run"] },
            { ref: "local/another", agents: ["fallback"] },
          ],
          launchFor,
          next,
        },
      },
    );
    const result = await start([{ ...node("run"), model: "local/fixed", retries: 2 }]).until(
      (run) => run.status === "failed",
    );
    expect(result.nodes[0]?.attempts).toBe(1);
    expect(store.tasks()).toHaveLength(1);
    expect(launchFor).toHaveBeenCalledWith("run", "local/fixed");
    expect(next).not.toHaveBeenCalled();
  }, 30000);

  it("cancels a hanging handshake and sibling approval without dispatching a waiting dependent", async () => {
    const { start, store, herd } = await fixture({
      slow: "hang_on: initialize\nturns: []\n",
      ready: pause,
      next: success,
    });
    const { until } = start([node("slow"), node("ready"), node("next", ["ready"])]);
    const active = await until(
      (run) => run.nodes.filter((s) => s.taskId).length === 2 && store.openItems().length === 1,
    );
    const first = active.nodes[0]?.taskId;
    if (!first) throw new Error("Missing startup");
    expect(store.prompts(first)).toHaveLength(0);
    herd.workflows.act(active.id, active.revision, { type: "cancel" });
    await until(
      (run) =>
        run.status === "cancelled" &&
        store.openItems().length === 0 &&
        herd.openTasks().length === 0,
    );
    expect(store.tasks()).toHaveLength(2);
    expect(store.prompts(first)).toHaveLength(0);
  }, 30000);

  it("does not add agent context or a second prompt to an explicit owner-only request", async () => {
    const { start, store } = await fixture({ qwen: "turns:\n  - - echo_prompt: {}\n" });
    const prompt = "Read the current state once. ".repeat(50);
    const result = await start([
      { ...node("qwen"), title: "Private workflow label", prompt },
    ]).until((run) => run.status === "succeeded");
    const step = result.nodes[0];
    if (!step?.taskId) throw new Error("Missing task");
    expect(store.prompts(step.taskId).map((r) => r.text)).toEqual([prompt]);
    expect(store.task(step.taskId)?.task.title).not.toContain("Private workflow label");
    expect(step.output).not.toContain("Private workflow label");
  }, 30000);

  it.each(["dropped", "failed", "progress", "waiting", "blocked"])(
    "does not promote a non-ready %s report into a successful node",
    async (state) => {
      const { start, store, herd, channel, tokens } = await fixture({ run: pause, next: success });
      const { until } = start([node("run"), node("next", ["run"])]);
      await until(() => store.openItems().some((item) => item.messageRef));
      const item = store.openItems()[0];
      if (!item || !tokens[0]) throw new Error("No task");
      await expect(herd.promptTask(item.sessionId, "extra prompt")).rejects.toThrow(/workflow/);
      await herd.mcp(tokens[0], {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "herd_report", arguments: { state, summary: "Needs attention" } },
      });
      await channel.tap(item.id, "allow");
      const done = await until((run) => run.status === "failed");
      expect(done.nodes[1]?.taskId).toBeUndefined();
      expect(store.prompts(item.sessionId)).toHaveLength(1);
      expect(herd.openTasks()).toHaveLength(0);
    },
    30000,
  );
});
