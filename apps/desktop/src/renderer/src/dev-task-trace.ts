// Browser preview only. Keep the task ids in sync with dev-fixtures.ts.
import type { TaskMetricsView, TaskSpan, TaskTraceView, TurnMetrics } from "@agentherd/host/api";

const started = Date.now() - 22_600;
const costs = { s1: 0.0237, s2: 0.0181, s5: 0.0062 };
const snapshots = [
  {
    taskId: "s1",
    used: 48320,
    size: 128000,
    at: started + 12500,
    cost: { amount: costs.s1, currency: "USD" },
  },
  {
    taskId: "s2",
    used: 21690,
    size: 65536,
    at: started + 10600,
    cost: { amount: costs.s2, currency: "USD" },
  },
  {
    taskId: "s5",
    used: 8027,
    size: 128000,
    at: started - 30000,
    cost: { amount: costs.s5, currency: "USD" },
  },
];

export function sampleTaskTrace(taskId: string): TaskTraceView {
  const spans: TaskSpan[] = [];
  const now = Date.now();
  if (taskId === "s3" || taskId === "s4") return { now, spans, truncated: false };
  const add = (
    id: string,
    kind: TaskSpan["kind"],
    start: number,
    end: number | undefined,
    parentId?: string,
    rest: Partial<TaskSpan> = {},
  ) => {
    spans.push({
      id,
      kind,
      taskId,
      startedAt: started + start,
      ...(end === undefined ? { status: "running" } : { endedAt: started + end, status: "ok" }),
      ...(parentId ? { parentId } : {}),
      ...rest,
    });
  };
  add("start", "startup", -39700, -37850);
  add("init", "initialize", -39700, -38300, "start");
  add("new", "newSession", -38300, -37850, "start");
  const running = taskId === "s1" || taskId === "s2";
  const failed = taskId === "s6";
  if (running) {
    add("first", "turn", -37600, -6000, undefined, { usage: { used: 4800, size: 65536 } });
    add("call", "prompt", -37600, -6800, "first");
    add("token", "firstOutput", -37600, -34100, "call");
    add("search", "tool", -31500, -14500, "call", { tool: "search" });
    add("sent", "report", -6800, -6000, "first");
  }
  const snapshot = snapshots.find((s) => s.taskId === taskId);
  const failure = failed ? { status: "error" as const, reason: "failed" as const } : {};
  add("next", "turn", 0, running ? undefined : 18200, undefined, {
    ...failure,
    ...(snapshot
      ? { usage: { used: snapshot.used, size: snapshot.size, cost: snapshot.cost } }
      : {}),
  });
  add("workspace", "workspace", 0, 820, "next");
  add("prompt", "prompt", 820, running ? undefined : 15600, "next", failure);
  add("text", "firstOutput", 820, 2940, "prompt");
  add("read", "tool", 3180, 5710, "prompt", { tool: "read" });
  add("edit", "tool", 6030, 10460, "prompt", { tool: "edit" });
  add("exec", "tool", 10950, running ? undefined : 15500, "prompt", {
    tool: "execute",
    ...(failed ? { status: "error", reason: "tool-failed" } : {}),
  });
  add("permission", "approval", 11100, taskId === "s1" ? undefined : 12450, "exec", {
    tool: "execute",
  });
  if (!running) add("report", "report", 15600, 18200, "next");
  return { now, spans, truncated: false };
}

export function sampleTaskMetrics(): TaskMetricsView {
  const metrics = (
    ok: number,
    error: number,
    running: number,
    duration: number | null,
  ): TurnMetrics => ({
    ok,
    error,
    running,
    interrupted: 0,
    cancelled: 0,
    successRate: ok / (ok + error),
    p50Ms: duration,
    p95Ms: duration,
  });
  return {
    sampled: 7,
    traced: 5,
    truncated: 0,
    turns: { ...metrics(4, 1, 2, 31600), p50Ms: 18200 },
    agents: [
      { agent: "claude", tasks: 1, turns: metrics(1, 0, 1, 31600) },
      { agent: "codex", tasks: 1, turns: metrics(1, 0, 1, 31600) },
      { agent: "pi", tasks: 1, turns: metrics(1, 0, 0, 18200) },
      { agent: "zcode", tasks: 1, turns: metrics(1, 0, 0, 18200) },
      { agent: "omp", tasks: 1, turns: metrics(0, 1, 0, null) },
    ],
    costs: [{ currency: "USD", amount: 0.048, tasks: 3 }],
    incidents: [
      {
        spanId: "next",
        taskId: "s6",
        kind: "turn",
        status: "error",
        reason: "tool-failed",
        at: started + 18200,
      },
    ],
    usage: snapshots,
  };
}
