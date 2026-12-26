import type { TaskSpan } from "@agentherd/host/api";
import { describe, expect, it } from "vitest";
import { elapsed, rate, timeline, traceTime } from "../src/renderer/src/task-trace.ts";

function item(id: string, kind: TaskSpan["kind"], startedAt: number, parentId?: string): TaskSpan {
  return {
    id,
    taskId: "sample",
    kind,
    startedAt,
    status: "running",
    ...(parentId ? { parentId } : {}),
  };
}

describe("task trace timeline", () => {
  it("groups overlapping steps by parent and measures live work only up to the host clock", () => {
    const spans = [
      item("t", "turn", 100),
      item("p", "prompt", 101, "t"),
      item("a", "tool", 115, "p"),
      item("b", "tool", 130, "p"),
      item("c", "approval", 140, "a"),
    ];
    const [group] = timeline({ spans, now: 150, truncated: false });
    expect(group?.duration).toBe(50);
    expect(group?.range).toBe(50);
    expect(group?.steps.map((s) => [s.span.id, s.depth, elapsed(s.span, 150)])).toEqual([
      ["p", 1, 49],
      ["a", 2, 35],
      ["b", 2, 20],
      ["c", 3, 10],
    ]);
  });
  it("keeps incomplete history separate and never includes time spent offline", () => {
    const lost: TaskSpan = {
      ...item("old", "tool", 1, "gone"),
      status: "interrupted",
      reason: "restart",
    };
    const spans = [lost, item("new", "reopen", 8000), item("init", "initialize", 8010, "new")];
    const groups = timeline({ spans, now: 8120, truncated: true });
    expect(groups.map((g) => g.root.id)).toEqual(["new", "old"]);
    expect(groups[0]?.steps.map((s) => s.span.id)).toEqual(["init"]);
    expect(groups[1]?.duration).toBeNull();
    expect(elapsed({ ...lost, endedAt: 100 }, 8120)).toBe(99);
    expect(elapsed(item("future", "turn", 85), 50)).toBe(0);
  });
  it("keeps true zero samples distinct from unknown rates and durations", () => {
    expect([rate(null), rate(0), rate(2 / 3)]).toEqual(["—", "0%", "66.7%"]);
    expect([traceTime(null), traceTime(0), traceTime(1234), traceTime(61000)]).toEqual([
      "—",
      "0 ms",
      "1.23 s",
      "1 分 1 秒",
    ]);
  });
});
