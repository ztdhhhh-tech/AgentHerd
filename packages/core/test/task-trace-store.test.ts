import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { compareWithLog } from "../src/change-log.ts";
import { FakeClock } from "../src/clock.ts";
import { Store } from "../src/store.ts";
import { LATEST_SCHEMA_VERSION } from "../src/store-schema.ts";
import { type TaskSpan, TaskTrace } from "../src/task-trace.ts";
import { TASK_SPAN_LIMIT } from "../src/task-trace-store.ts";

function temp() {
  const home = mkdtempSync(join(tmpdir(), "agentherd-trace-"));
  onTestFinished(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  return { home, path: join(home, "herd.db") };
}

function open(path = ":memory:") {
  const store = Store.open(path);
  onTestFinished(() => store.close());
  return store;
}

function turn(taskId: string = randomUUID()): TaskSpan {
  return { taskId, id: randomUUID(), kind: "turn", status: "running", startedAt: 100 };
}

describe("task trace storage", () => {
  it("keeps tracking new tools after the live history window fills up", async () => {
    const store = open();
    const clock = new FakeClock();
    const taskId = randomUUID();
    const trace = new TaskTrace({ store, clock }, taskId, "turn");
    trace.phase("prompt");
    for (let n = 0; n < TASK_SPAN_LIMIT; n++) {
      trace.update({
        sessionId: "peer",
        type: "tool_call",
        toolCallId: String(n),
        status: "completed",
      });
    }
    await clock.advance(50);
    trace.update({ sessionId: "peer", type: "tool_call", toolCallId: "last", status: "pending" });
    await clock.advance(12);
    trace.update({
      sessionId: "peer",
      type: "tool_call_update",
      toolCallId: "last",
      status: "failed",
    });
    trace.finish();
    const spans = store.traces.list(taskId);
    expect(spans).toHaveLength(TASK_SPAN_LIMIT);
    expect(spans.at(-1)).toMatchObject({
      kind: "tool",
      status: "error",
      reason: "tool-failed",
      endedAt: clock.now().getTime(),
    });
    expect(spans.some((s) => s.status === "running")).toBe(false);
    expect(store.traces.truncated(taskId)).toBe(true);
  });
  it("upgrades schema 26 with a backup, keeps existing data and reopens spans in start order", () => {
    const { home, path } = temp();
    const initial = open(path);
    initial.setState("before", "kept");
    initial.close();
    const old = new DatabaseSync(path);
    old.exec("DROP TABLE task_spans; UPDATE schema_version SET version=26");
    old.close();
    const store = open(path);
    expect(readdirSync(home).some((file) => /^herd\.db\.v26-.*\.bak$/.test(file))).toBe(true);
    expect(store.getState("before")).toBe("kept");
    const root = turn();
    const child: TaskSpan = { ...turn(root.taskId), parentId: root.id, kind: "tool", tool: "edit" };
    const previous: TaskSpan = {
      ...turn(root.taskId),
      kind: "startup",
      startedAt: 1,
      status: "ok",
      endedAt: 2,
    };
    store.traces.put(root);
    store.traces.put(child);
    store.traces.put(previous);
    const finished: TaskSpan = { ...child, status: "error", reason: "tool-failed", endedAt: 105 };
    store.traces.put(finished);
    store.traces.put(child);
    store.close();
    const upgraded = new DatabaseSync(path, { readOnly: true });
    expect(upgraded.prepare("SELECT version FROM schema_version").get()?.version).toBe(
      LATEST_SCHEMA_VERSION,
    );
    upgraded.close();
    const reopened = open(path);
    expect(reopened.traces.list(root.taskId)).toEqual([previous, root, finished]);
    expect(reopened.traces.truncated(root.taskId)).toBe(false);
    reopened.close();
    if ("serialize" in DatabaseSync.prototype) expect(compareWithLog(home).differences).toEqual([]);
  });

  it("interrupts only open spans, never assigns downtime and ignores late completions", () => {
    const store = open();
    const first = turn();
    const second = turn();
    const ended: TaskSpan = { ...turn(first.taskId), status: "ok", endedAt: 101 };
    for (const span of [first, second, ended]) store.traces.put(span);
    store.traces.interrupt(first.taskId, 500);
    store.traces.put({ ...first, status: "ok", endedAt: 600 });
    const interrupted = { ...first, status: "interrupted", reason: "restart" };
    expect(store.traces.list(first.taskId)).toEqual([interrupted, ended]);
    expect(store.traces.list(second.taskId)).toEqual([second]);
    store.traces.interruptAll(800);
    expect(store.traces.list(first.taskId)).toEqual([interrupted, ended]);
    expect(store.traces.list(second.taskId)).toEqual([
      { ...second, status: "interrupted", reason: "restart" },
    ]);
  });

  it("keeps another writer's spans live until that process exits, probing it once per restore", async () => {
    const { home, path } = temp();
    const store = open(path);
    const local = turn();
    store.traces.put(local);
    const first = turn();
    const second = turn();
    const script = `
      import {Store} from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)};
      const store=Store.open(process.argv[1]);
      const [first,second]=JSON.parse(process.argv[2]);
      store.traces.put(first);
      store.traces.put(second);
      process.stdin.once("end",()=>{
        store.traces.put({...first,status:"ok",endedAt:130});
        store.close();
      });
      process.stdin.resume();
      process.stdout.write("ready");
    `;
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script, path, JSON.stringify([first, second])],
      { windowsHide: true },
    );
    const closed = once(child, "close");
    try {
      const [ready] = await Promise.race([once(child.stdout, "data"), closed]);
      expect(String(ready)).toBe("ready");
      const probe = vi.spyOn(process, "kill");
      try {
        store.traces.interruptAll(300);
        expect(probe.mock.calls).toEqual([[child.pid, 0]]);
      } finally {
        probe.mockRestore();
      }
      expect(store.traces.list(local.taskId)[0]?.status).toBe("interrupted");
      expect(store.traces.list(first.taskId)).toEqual([first]);
      expect(store.traces.list(second.taskId)).toEqual([second]);
    } finally {
      child.stdin.end();
      await closed;
    }
    expect(child.exitCode).toBe(0);
    const denied = vi.spyOn(process, "kill").mockImplementationOnce(() => {
      throw Object.assign(new Error("Cannot inspect the writer"), { code: "EPERM" });
    });
    try {
      store.traces.interruptAll(350);
      expect(store.traces.list(second.taskId)).toEqual([second]);
    } finally {
      denied.mockRestore();
    }
    store.traces.interruptAll(400);
    expect(store.traces.list(first.taskId)).toEqual([{ ...first, status: "ok", endedAt: 130 }]);
    expect(store.traces.list(second.taskId)).toEqual([
      { ...second, status: "interrupted", reason: "restart" },
    ]);
    store.close();
    const db = new DatabaseSync(path, { readOnly: true });
    expect(db.prepare("SELECT 1 FROM task_spans WHERE writer_pid IS NOT NULL").all()).toEqual([]);
    db.close();
    if ("serialize" in DatabaseSync.prototype) expect(compareWithLog(home).differences).toEqual([]);
  }, 15000);

  it("replaces context and cost together, and keeps arbitrary input out of the rows and log", () => {
    const { path } = temp();
    const store = open(path);
    const root = turn();
    const diagnostic = "private-peer-field";
    const dirty = {
      ...root,
      text: diagnostic,
      usage: { used: 90, size: 120, cost: { amount: 1.75, currency: "USD", note: diagnostic } },
    };
    store.traces.put(dirty);
    expect(store.traces.list(root.taskId)).toEqual([
      { ...root, usage: { used: 90, size: 120, cost: { amount: 1.75, currency: "USD" } } },
    ]);
    store.traces.put({
      ...root,
      usage: { used: 20, size: 120, cost: { amount: 3, currency: diagnostic } },
    });
    store.traces.put({ ...root, usage: { used: -1, size: 120 } });
    for (const key of ["id", "taskId", "parentId", "kind", "status", "tool", "reason"]) {
      store.traces.put({ ...turn(root.taskId), [key]: diagnostic });
    }
    expect(store.traces.list(root.taskId)).toEqual([{ ...root, usage: { used: 20, size: 120 } }]);
    store.close();
    const db = new DatabaseSync(path, { readOnly: true });
    const rows = db.prepare("SELECT * FROM task_spans").all();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(diagnostic);
    const log = db.prepare("SELECT changeset FROM change_log").all();
    expect(log.length).toBeGreaterThan(0);
    for (const entry of log)
      expect(Buffer.from(entry.changeset as Uint8Array).toString()).not.toContain(diagnostic);
    db.close();
  });

  it("bounds each task through eviction and preserves the long turn on completion and replay", () => {
    const { home, path } = temp();
    const store = open(path);
    const root = turn();
    const other = turn();
    store.traces.put(root);
    store.traces.put(other);
    const children = Array.from(
      { length: TASK_SPAN_LIMIT + 3 },
      (_, i): TaskSpan => ({
        ...turn(root.taskId),
        parentId: root.id,
        kind: "tool",
        tool: "read",
        startedAt: 101 + i,
        status: "ok",
        endedAt: 102 + i,
      }),
    );
    for (const child of children.slice(0, TASK_SPAN_LIMIT - 1)) store.traces.put(child);
    expect(store.traces.truncated(root.taskId)).toBe(false);
    for (const child of children.slice(TASK_SPAN_LIMIT - 1)) store.traces.put(child);
    expect(store.traces.list(root.taskId)[0]).toEqual(root);
    const done: TaskSpan = { ...root, status: "ok", endedAt: 5000 };
    store.traces.put(done);
    const newest = children.slice(1 - TASK_SPAN_LIMIT);
    const windows = store.traces.recent([root.taskId, other.taskId]);
    expect(windows.get(root.taskId)).toEqual({ spans: [done, ...newest], truncated: true });
    expect(windows.get(other.taskId)).toEqual({ spans: [other], truncated: false });
    expect(store.traces.recent([]).size).toBe(0);
    expect(
      store.traces
        .recent([...Array<string>(100).fill(root.taskId), other.taskId])
        .has(other.taskId),
    ).toBe(false);
    expect(store.traces.list("missing")).toEqual([]);
    expect(store.traces.truncated("missing")).toBe(false);
    store.close();
    const reopened = open(path);
    expect(reopened.traces.truncated(root.taskId)).toBe(true);
    expect(reopened.traces.list(root.taskId)).toHaveLength(TASK_SPAN_LIMIT);
    reopened.close();
    if ("serialize" in DatabaseSync.prototype) expect(compareWithLog(home).differences).toEqual([]);
  });

  it("caps even unfinished spans and rolls trace changes back with the outer transaction", () => {
    const store = open();
    const root = turn();
    expect(() =>
      store.transaction(() => {
        store.traces.put(root);
        throw new Error("roll back");
      }),
    ).toThrow("roll back");
    expect(store.traces.list(root.taskId)).toEqual([]);
    store.transaction(() => {
      store.traces.put(root);
      for (let i = 0; i < TASK_SPAN_LIMIT; i++) {
        store.traces.put({
          ...turn(root.taskId),
          parentId: root.id,
          kind: "tool",
          startedAt: 100 + i,
        });
      }
    });
    const list = store.traces.list(root.taskId);
    expect(list).toHaveLength(TASK_SPAN_LIMIT);
    expect(list[0]).toEqual(root);
    expect(store.traces.truncated(root.taskId)).toBe(true);
  });
});
