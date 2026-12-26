// The task overview reads a bounded sample on demand. It never needs the transcript.
import type { Store, TaskSpan } from "@agentherd/core";
import type { TaskMetricsView, TurnMetrics } from "./api.ts";

const TASK_LIMIT = 100;
const INCIDENT_LIMIT = 100;

function turnMetrics(turns: TaskSpan[]): TurnMetrics {
  const counts = { ok: 0, error: 0, interrupted: 0, cancelled: 0, running: 0 };
  const durations: number[] = [];
  for (const { status, startedAt, endedAt } of turns) {
    if (status === "denied") continue;
    counts[status]++;
    if (status === "ok" && endedAt !== undefined && endedAt >= startedAt)
      durations.push(endedAt - startedAt);
  }
  durations.sort((a, b) => a - b);
  const percentile = (p: number) => durations[Math.ceil(p * durations.length) - 1] ?? null;
  const attempts = counts.ok + counts.error + counts.interrupted;
  return {
    ...counts,
    successRate: attempts === 0 ? null : counts.ok / attempts,
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
  };
}

function incidents(spans: TaskSpan[]): TaskMetricsView["incidents"] {
  // Fold a failing chain into one incident. A failed tool that the agent recovered
  // from is visible in the task detail but does not mark the turn as failed.
  const result: TaskMetricsView["incidents"] = [];
  const reasons = new Map<string, TaskSpan["reason"]>();
  for (let i = spans.length - 1; i >= 0; i--) {
    const span = spans[i];
    if (span.status !== "error" && span.status !== "interrupted") continue;
    const reason =
      !span.reason || span.reason === "failed" || span.reason === "incomplete"
        ? (reasons.get(span.id) ?? span.reason)
        : span.reason;
    if (span.parentId !== undefined) {
      if (reason && !reasons.has(span.parentId)) reasons.set(span.parentId, reason);
      continue;
    }
    result.push({
      spanId: span.id,
      taskId: span.taskId,
      kind: span.kind,
      status: span.status,
      ...(reason === undefined ? {} : { reason }),
      at: span.endedAt ?? span.startedAt,
    });
  }
  return result;
}

export function taskMetricsView(store: Store | undefined): TaskMetricsView {
  const tasks = store?.tasks(TASK_LIMIT) ?? [];
  const traces = store?.traces.recent(tasks.map(({ task }) => task.id));
  const byAgent = new Map<string, { tasks: number; turns: TaskSpan[] }>();
  const costs = new Map<string, TaskMetricsView["costs"][number]>();
  const usage: TaskMetricsView["usage"] = [];
  const failures: TaskMetricsView["incidents"] = [];
  let truncated = 0;
  let traced = 0;
  for (const { task, profileId } of tasks) {
    const trace = traces?.get(task.id);
    if (!trace?.spans.length || !store) continue;
    traced++;
    if (trace.truncated) truncated++;
    const agent = store.memory.redact(profileId);
    const group = byAgent.get(agent) ?? { tasks: 0, turns: [] };
    const turns = trace.spans.filter((s) => s.kind === "turn" && s.parentId === undefined);
    group.tasks++;
    group.turns.push(...turns);
    byAgent.set(agent, group);
    failures.push(...incidents(trace.spans));

    // ACP reports context occupancy and a cumulative session cost. A task can
    // compact context, change sessions or stop reporting cost between turns.
    const last = turns.findLast((s) => s.usage !== undefined);
    if (!last?.usage) continue;
    const { used, size, cost } = last.usage;
    usage.push({
      taskId: task.id,
      at: last.endedAt ?? last.startedAt,
      used,
      size,
      ...(cost === undefined ? {} : { cost }),
    });
    if (!cost) continue;
    const { currency, amount } = cost;
    const total = costs.get(currency) ?? { currency, amount: 0, tasks: 0 };
    total.amount += amount;
    total.tasks++;
    costs.set(currency, total);
  }

  const agents = Array.from(byAgent, ([agent, group]) => ({
    agent,
    tasks: group.tasks,
    turns: turnMetrics(group.turns),
  }));
  return {
    sampled: tasks.length,
    traced,
    truncated,
    turns: turnMetrics(Array.from(byAgent.values()).flatMap((group) => group.turns)),
    agents: agents.sort((a, b) => b.tasks - a.tasks || a.agent.localeCompare(b.agent)),
    incidents: failures.sort((a, b) => b.at - a.at).slice(0, INCIDENT_LIMIT),
    costs: Array.from(costs.values())
      .filter((item) => Number.isFinite(item.amount))
      .sort((a, b) => a.currency.localeCompare(b.currency)),
    usage: usage.sort((a, b) => b.at - a.at),
  };
}
