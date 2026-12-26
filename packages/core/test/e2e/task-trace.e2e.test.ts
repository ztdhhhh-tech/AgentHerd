// E2E-TASK-TRACE. Use the real stdio client. Advance only the owner's clock so
// the approval and first reply have deterministic durations even on a slow host.
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { FakeClock } from "../../src/clock.ts";
import { Herd } from "../../src/herd.ts";
import { Store } from "../../src/store.ts";
import type { TaskSpan, TraceKind } from "../../src/task-trace.ts";
import { Workspaces } from "../../src/workspace.ts";

const BIN = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
const DONE = "load_session: true\nturns:\n  - - message: done\n";
const ASK = `
turns:
  - - usage: {used: 100, size: 4096, cost: {amount: 0.01, currency: USD}}
    - tool_call:
        id: private-tool-id
        kind: execute
        title: private-title
        command: "rm -rf ./*"
        raw_input: {detail: private-argument}
        status: pending
    - request_permission:
        toolCall: {id: private-tool-id, title: private-title, kind: execute, command: "rm -rf ./*"}
        expect: deny
        on_reject: continue
    - tool_call: {id: private-tool-id, title: private-title, kind: execute, status: failed}
    - message: private-answer
    - message: private-tail
    - usage: {used: 120, size: 4096, cost: {amount: 0.02, currency: USD}}
    - usage: {used: 120, size: 4096, cost: {amount: 0.02, currency: USD}}
`;

async function setup(script: string, newSessionMs?: number) {
  const home = mkdtempSync(join(tmpdir(), "agentherd-task-trace-"));
  const file = join(home, "mock.yaml");
  writeFileSync(file, script);
  const clock = new FakeClock();
  let close = async () => {};
  onTestFinished(async () => {
    await close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  async function boot() {
    await close();
    const channel = new FakeChannel("owner");
    const store = Store.open(join(home, "herd.db"));
    const herd = new Herd({
      home,
      userHome: home,
      store,
      clock,
      channel,
      mode: "assist",
      locale: "en",
      binding: { channelId: "fake", ownerId: "owner", data: {} },
      profiles: [
        {
          id: "mock",
          name: "Mock",
          command: [process.execPath, BIN, "--script", file],
          env: {},
          exporter: null,
        },
      ],
      ...(newSessionMs === undefined ? {} : { acpTimeouts: { newSession: newSessionMs } }),
      taskCopies: false,
    });
    close = async () => {
      await herd.stop();
      store.close();
    };
    await herd.start();
    return { herd, channel, store, home, clock, restart: boot };
  }
  return boot();
}

function one(spans: TaskSpan[], kind: TraceKind, parent?: TaskSpan): TaskSpan {
  const matches = spans.filter((s) => s.kind === kind && s.parentId === parent?.id);
  expect(matches, kind).toHaveLength(1);
  return matches[0] as TaskSpan;
}

async function approval(channel: FakeChannel) {
  const { view } = await channel.waitFor((m) => m.view.kind === "item" && !m.view.final);
  if (view.kind !== "item") throw new Error("Expected an approval");
  return view.itemId;
}

describe("E2E-TASK-TRACE", () => {
  it("retains the workspace error when startup succeeds in the original directory", async () => {
    const { herd, store, home } = await setup(DONE);
    const create = vi
      .spyOn(Workspaces.prototype, "create")
      .mockRejectedValueOnce(new Error("private-path"));
    try {
      const { taskId, turn } = await herd.startTask("mock", home, "Go");
      await turn;
      const spans = store.traces.list(taskId);
      const startup = one(spans, "startup");
      expect(startup.status).toBe("ok");
      expect(one(spans, "workspace", startup).status).toBe("error");
      expect(JSON.stringify(spans)).not.toContain("private-path");
    } finally {
      create.mockRestore();
    }
  });
  it("links the live approval to its tool and records the owner's wait, first output and last usage snapshot", async () => {
    const { herd, store, home, clock, channel } = await setup(ASK);
    const { taskId, turn } = await herd.startTask("mock", home, "private-owner", "private-prompt");
    const itemId = await approval(channel);
    const live = store.traces.list(taskId);
    const startup = one(live, "startup");
    expect(startup.status).toBe("ok");
    for (const kind of ["initialize", "newSession"] as const)
      expect(one(live, kind, startup).status).toBe("ok");
    const root = one(live, "turn");
    const prompt = one(live, "prompt", root);
    const tool = one(live, "tool", prompt);
    const pending = one(live, "approval", tool);
    expect(
      [root, prompt, tool, pending].every((s) => s.status === "running" && s.endedAt === undefined),
    ).toBe(true);
    expect(pending.tool).toBe("execute");
    await clock.advance(375);
    await channel.tap(itemId, "deny");
    expect((await turn).stopReason).toBe("end_turn");
    const spans = store.traces.list(taskId);
    expect(one(spans, "approval", tool)).toMatchObject({
      id: pending.id,
      status: "denied",
      endedAt: pending.startedAt + 375,
    });
    expect(one(spans, "tool", prompt)).toMatchObject({
      id: tool.id,
      status: "error",
      reason: "tool-failed",
    });
    expect(one(spans, "firstOutput", prompt)).toMatchObject({
      startedAt: prompt.startedAt,
      endedAt: prompt.startedAt + 375,
      status: "ok",
    });
    expect(one(spans, "report", root).status).toBe("ok");
    expect(one(spans, "turn")).toMatchObject({
      status: "ok",
      endedAt: root.startedAt + 375,
      usage: { used: 120, size: 4096, cost: { amount: 0.02, currency: "USD" } },
    });
    expect(
      spans.every(
        (s) => s.taskId === taskId && s.endedAt !== undefined && s.endedAt >= s.startedAt,
      ),
    ).toBe(true);
    for (const value of ["private-", "mock-1", "rm -rf", "agentherd-task-trace-", itemId])
      expect(JSON.stringify(spans)).not.toContain(value);
  });

  it("preserves earlier turns and gives a resumed session a distinct load and follow-up", async () => {
    const first = await setup(DONE);
    const { taskId, turn } = await first.herd.startTask("mock", first.home, "Start");
    await turn;
    await first.herd.promptTask(taskId, "One more");
    const saved = first.store.traces.list(taskId);
    expect(saved.filter((s) => s.kind === "turn")).toHaveLength(2);
    await first.clock.advance(500);
    const { herd, store } = await first.restart();
    expect(store.traces.list(taskId)).toEqual(saved);
    await herd.promptTask(taskId, "Continue after restart");
    const after = store.traces.list(taskId).slice(saved.length);
    const reopen = one(after, "reopen");
    expect(one(after, "loadSession", reopen).status).toBe("ok");
    expect(after.some((s) => s.kind === "newSession")).toBe(false);
    const resumed = one(after, "turn");
    expect(one(after, "prompt", resumed).status).toBe("ok");
    expect(saved.some((s) => s.id === resumed.id)).toBe(false);
  });

  it("closes the prompt and the pending approval on cancellation", async () => {
    const { herd, home, channel, store } = await setup(
      ASK.replace("expect: deny", "expect: cancelled"),
    );
    const { taskId, turn } = await herd.startTask("mock", home, "Cancel");
    await approval(channel);
    await herd.cancelTurn(taskId);
    expect((await turn).stopReason).toBe("cancelled");
    const spans = store.traces.list(taskId);
    const root = one(spans, "turn");
    expect(root.status).toBe("cancelled");
    const prompt = one(spans, "prompt", root);
    expect(prompt.status).toBe("cancelled");
    expect(one(spans, "approval", one(spans, "tool", prompt)).status).toBe("cancelled");
    expect(spans.some((s) => s.status === "running" || s.kind === "firstOutput")).toBe(false);
  });

  it("identifies the timed out startup request without inventing a turn", async () => {
    const { herd, home, store } = await setup(`hang_on: session/new\n${DONE}`, 250);
    await expect(herd.startTask("mock", home, "Start")).rejects.toThrow(/session\/new timed out/);
    const [task] = herd.tasks();
    if (!task) throw new Error("Expected the failed task");
    const spans = store.traces.list(task.id);
    const startup = one(spans, "startup");
    expect(startup).toMatchObject({ status: "error", reason: "timeout" });
    expect(one(spans, "initialize", startup).status).toBe("ok");
    expect(one(spans, "newSession", startup)).toMatchObject({ status: "error", reason: "timeout" });
    expect(spans.some((s) => s.kind === "turn" || s.status === "running")).toBe(false);
  });

  it("keeps a failed connection visible without storing the agent's diagnostics", async () => {
    const { herd, home, store } = await setup(
      "turns:\n  - - stderr: private-diagnostic\n    - crash: 42\n",
    );
    const { taskId, turn } = await herd.startTask("mock", home, "Fail");
    await expect(turn).rejects.toThrow();
    const spans = store.traces.list(taskId);
    const root = one(spans, "turn");
    expect(root).toMatchObject({ status: "error", reason: "disconnected" });
    expect(one(spans, "disconnect", one(spans, "prompt", root)).status).toBe("error");
    expect(JSON.stringify(spans)).not.toContain("private-diagnostic");
  });

  it("still asks the owner and delivers the denial if trace storage fails", async () => {
    const { herd, home, store, channel } = await setup(ASK);
    const writes = vi.spyOn(store.traces, "put").mockImplementation(() => {
      throw new Error("trace unavailable");
    });
    const { turn } = await herd.startTask("mock", home, "Run");
    const id = await approval(channel);
    await channel.tap(id, "deny");
    expect((await turn).stopReason).toBe("end_turn");
    expect(store.decisionsFor(id)).toMatchObject([{ action: "deny", source: "human" }]);
    expect(writes).toHaveBeenCalled();
    writes.mockRestore();
  });
});
