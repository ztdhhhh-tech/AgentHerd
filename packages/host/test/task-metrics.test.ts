import { randomUUID } from "node:crypto";
import { Store, type TaskSpan } from "@agentherd/core";
import { describe, expect, it, onTestFinished } from "vitest";
import { taskMetricsView } from "../src/task-metrics.ts";

function sample() {
  const store = Store.open(":memory:", { changeLog: false });
  onTestFinished(() => store.close());
  let tick = 0;
  function task(profileId: string) {
    const at = new Date(++tick).toISOString();
    const id = randomUUID();
    store.saveTask({
      task: {
        id,
        title: "example",
        project: "work",
        agent: "example",
        stage: "done",
        lastReport: "",
        startedAt: at,
        updatedAt: at,
        automaticDecisions: [],
      },
      profileId,
      cwd: "project",
      failed: false,
    });
    return id;
  }
  function span(taskId: string, status: TaskSpan["status"], data: Partial<TaskSpan> = {}) {
    const id = randomUUID();
    store.traces.put({ id, taskId, kind: "turn", status, startedAt: ++tick, ...data });
    return id;
  }
  return { store, task, span };
}

describe("task execution metrics", () => {
  it("excludes tasks without spans and unknown durations from rates and percentiles", () => {
    const { store, task, span } = sample();
    task("legacy");
    const id = task("first");
    const other = task("second");
    for (const duration of [0, 40, 10, 20]) {
      span(id, "ok", { startedAt: 50, endedAt: 50 + duration });
    }
    span(id, "error", { startedAt: 100, endedAt: 4100 });
    span(id, "interrupted", { reason: "restart" });
    span(id, "cancelled");
    span(other, "running");
    span(other, "cancelled");
    const data = taskMetricsView(store);
    expect(data.sampled).toBe(3);
    expect(data.traced).toBe(2);
    expect(data.turns).toEqual({
      ok: 4,
      error: 1,
      interrupted: 1,
      cancelled: 2,
      running: 1,
      p50Ms: 10,
      p95Ms: 40,
      successRate: 4 / 6,
    });
    expect(data.agents).toMatchObject([
      {
        agent: "first",
        tasks: 1,
        turns: { ok: 4, error: 1, interrupted: 1, cancelled: 1, running: 0 },
      },
      {
        agent: "second",
        tasks: 1,
        turns: { running: 1, cancelled: 1, p50Ms: null, p95Ms: null, successRate: null },
      },
    ]);
  });

  it("uses nearest ranks across turns and leaves missing durations out of the distribution", () => {
    const { store, task, span } = sample();
    const first = task("local");
    const second = task("other");
    for (let n = 1; n <= 20; n++) {
      span(n === 20 ? second : first, "ok", { startedAt: n * 100, endedAt: n * 101 });
    }
    span(second, "ok");
    const data = taskMetricsView(store);
    expect(data.turns).toMatchObject({ ok: 21, p50Ms: 10, p95Ms: 19 });
    expect(data.agents[1]?.turns).toMatchObject({ ok: 2, p50Ms: 20, p95Ms: 20 });
  });

  it("counts each failure once and distinguishes failed setup from failed turns", () => {
    const { store, task, span } = sample();
    const id = task("probe");
    const setup = span(id, "error", { kind: "startup", reason: "failed", endedAt: 90 });
    span(id, "error", { kind: "initialize", reason: "timeout", parentId: setup });
    const turn = span(id, "error", { reason: "disconnected", endedAt: 100 });
    const prompt = span(id, "error", { kind: "prompt", reason: "failed", parentId: turn });
    span(id, "error", { kind: "tool", reason: "tool-failed", parentId: prompt });
    const retry = span(id, "ok", { endedAt: 115 });
    span(id, "error", { kind: "tool", reason: "tool-failed", parentId: retry });
    span(id, "denied", { kind: "approval", parentId: retry });
    const lost = span(id, "error", { kind: "disconnect", reason: "disconnected", endedAt: 120 });
    const data = taskMetricsView(store);
    expect(data.turns).toMatchObject({ ok: 1, error: 1, successRate: 0.5 });
    expect(data.incidents).toEqual([
      {
        spanId: lost,
        taskId: id,
        kind: "disconnect",
        reason: "disconnected",
        status: "error",
        at: 120,
      },
      { spanId: turn, taskId: id, kind: "turn", reason: "disconnected", status: "error", at: 100 },
      { spanId: setup, taskId: id, kind: "startup", reason: "timeout", status: "error", at: 90 },
    ]);
  });

  it("counts one snapshot per task and keeps different currencies and missing costs separate", () => {
    const { store, task, span } = sample();
    const a = task("local");
    const b = task("local");
    const c = task("other");
    const d = task("other");
    const usd = (amount: number) => ({ currency: "USD", amount });
    span(a, "ok", { usage: { used: 91, size: 100, cost: usd(1) } });
    span(a, "ok", { usage: { used: 50, size: 100, cost: usd(2) } });
    span(b, "running", { usage: { used: 42, size: 200, cost: usd(0.5) } });
    span(c, "ok", { usage: { used: 30, size: 180, cost: { amount: 7, currency: "CNY" } } });
    span(d, "ok", { usage: { used: 11, size: 16, cost: usd(3) } });
    span(d, "ok", { usage: { used: 14, size: 16 } });
    const data = taskMetricsView(store);
    expect(data.costs).toEqual([
      { currency: "CNY", amount: 7, tasks: 1 },
      { currency: "USD", amount: 2.5, tasks: 2 },
    ]);
    expect(data.usage.map(({ taskId, used }) => [taskId, used])).toEqual([
      [d, 14],
      [c, 30],
      [b, 42],
      [a, 50],
    ]);
    expect(data.usage[0]).not.toHaveProperty("cost");
    expect(data.agents).toMatchObject([{ tasks: 2 }, { tasks: 2 }]);
  });

  it("bounds both the sample and the incident list and reports pruned traces", () => {
    const { store, task, span } = sample();
    span(task("too-old"), "error");
    for (let i = 0; i < 99; i++) task("legacy");
    const id = task("recent");
    for (let i = 0; i < 260; i++) span(id, "error", { endedAt: 1000 + i });
    const data = taskMetricsView(store);
    expect(data).toMatchObject({ sampled: 100, traced: 1, truncated: 1 });
    expect(data.agents).toMatchObject([{ agent: "recent", tasks: 1 }]);
    expect(data.incidents).toHaveLength(100);
    expect(data.incidents[0]?.at).toBe(1259);
    expect(data.incidents.at(-1)?.at).toBe(1160);
  });
});
