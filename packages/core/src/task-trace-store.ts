import type { SQLOutputValue } from "node:sqlite";
import { sessionUsage } from "@agentherd/acp-client";
import type { HerdDb } from "./change-log.ts";
import {
  type TaskSpan,
  traceKinds,
  traceReasons,
  traceStatuses,
  traceTools,
} from "./task-trace.ts";

export const TASK_SPAN_LIMIT = 256;
const UUID = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

// No agent-supplied id, tool title, argument, exception or note is a trace field.
function valid(span: TaskSpan): boolean {
  return (
    typeof span.id === "string" &&
    UUID.test(span.id) &&
    typeof span.taskId === "string" &&
    UUID.test(span.taskId) &&
    (span.parentId === undefined ||
      (typeof span.parentId === "string" && UUID.test(span.parentId))) &&
    traceKinds.includes(span.kind) &&
    traceStatuses.includes(span.status) &&
    (span.reason === undefined || traceReasons.includes(span.reason)) &&
    (span.tool === undefined || traceTools.includes(span.tool)) &&
    Number.isSafeInteger(span.startedAt) &&
    span.startedAt >= 0 &&
    (span.endedAt === undefined ||
      (Number.isSafeInteger(span.endedAt) &&
        span.endedAt >= span.startedAt &&
        span.status !== "running"))
  );
}

type Row = Record<string, SQLOutputValue>;

function fromRow(row: Row): TaskSpan | undefined {
  const usage = sessionUsage({
    used: row.used,
    size: row.size,
    cost: { amount: row.amount, currency: row.currency },
  });
  const span = {
    taskId: row.task_id,
    id: row.span_id,
    ...(row.parent_id === null ? {} : { parentId: row.parent_id }),
    kind: row.kind,
    ...(row.tool === null ? {} : { tool: row.tool }),
    startedAt: row.started_at,
    ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
    status: row.status,
    ...(row.reason === null ? {} : { reason: row.reason }),
    ...(usage ? { usage } : {}),
  } as TaskSpan;
  return valid(span) ? span : undefined;
}

type TraceWindow = { spans: TaskSpan[]; truncated: boolean };

/** A different process can be running a one-off command in the same home. Signal 0
 * only tests existence. Leave the span alone on access errors or an ambiguous PID. */
function staleWriter(pid: SQLOutputValue | undefined): pid is number {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff)
    return false;
  // Full restore runs before this host starts any work of its own.
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** A bounded window per task, written and replayed through the same connection as tasks. */
export class TaskTraceStore {
  private readonly db: HerdDb;
  private readonly atomic: (run: () => void) => void;

  constructor(db: HerdDb, atomic: (run: () => void) => void) {
    this.db = db;
    this.atomic = atomic;
  }

  put(span: TaskSpan): void {
    if (!valid(span)) return;
    const usage = sessionUsage(span.usage);
    // The insert and any eviction are a single changeset, also inside a caller's transaction.
    this.atomic(() => {
      const changed = this.db
        .prepare(`INSERT INTO task_spans
        (task_id,span_id,parent_id,kind,tool,started_at,ended_at,status,reason,used,size,amount,currency,writer_pid)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(task_id,span_id) DO UPDATE SET
          ended_at=excluded.ended_at, status=excluded.status, reason=excluded.reason,
          writer_pid=excluded.writer_pid,
          tool=COALESCE(excluded.tool, task_spans.tool),
          used=COALESCE(excluded.used, task_spans.used), size=COALESCE(excluded.size, task_spans.size),
          amount=CASE WHEN excluded.used IS NULL THEN task_spans.amount ELSE excluded.amount END,
          currency=CASE WHEN excluded.used IS NULL THEN task_spans.currency ELSE excluded.currency END
        WHERE task_spans.status='running' AND task_spans.writer_pid=? AND task_spans.kind=excluded.kind
          AND task_spans.started_at=excluded.started_at AND task_spans.parent_id IS excluded.parent_id`)
        .run(
          span.taskId,
          span.id,
          span.parentId ?? null,
          span.kind,
          span.tool ?? null,
          span.startedAt,
          span.endedAt ?? null,
          span.status,
          span.reason ?? null,
          usage?.used ?? null,
          usage?.size ?? null,
          usage?.cost?.amount ?? null,
          usage?.cost?.currency ?? null,
          span.status === "running" ? process.pid : null,
          process.pid,
        );
      // Most writes are updates or still below the limit. Check the task index before sorting.
      if (
        !changed.changes ||
        !this.db
          .prepare("SELECT 1 FROM task_spans WHERE task_id=? LIMIT 1 OFFSET ?")
          .get(span.taskId, TASK_SPAN_LIMIT)
      )
        return;
      // Keep an open parent while its tools finish. The cap still applies if all spans are open.
      this.db
        .prepare(`DELETE FROM task_spans WHERE seq IN (
        SELECT seq FROM task_spans WHERE task_id = ?
        ORDER BY (status='running') DESC, (status='running' AND parent_id IS NULL) DESC,
          COALESCE(ended_at,started_at) DESC, (parent_id IS NULL) DESC, started_at DESC, seq DESC
        LIMIT -1 OFFSET ?
      )`)
        .run(span.taskId, TASK_SPAN_LIMIT);
      this.db
        .prepare(`UPDATE task_spans SET truncated=1 WHERE seq=(
        SELECT seq FROM task_spans WHERE task_id=? ORDER BY started_at DESC, seq DESC LIMIT 1
      )`)
        .run(span.taskId);
    });
  }

  list(taskId: string): TaskSpan[] {
    return this.recent([taskId]).get(taskId)?.spans ?? [];
  }

  truncated(taskId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM task_spans WHERE task_id=? AND truncated=1 LIMIT 1")
        .get(taskId) !== undefined
    );
  }

  /** Fetch at most 100 tasks for the overview without one round trip per task. */
  recent(taskIds: readonly string[]): Map<string, TraceWindow> {
    const ids = taskIds.slice(0, 100);
    const windows = new Map<string, TraceWindow>();
    if (!ids.length) return windows;
    const rows = this.db
      .prepare(`SELECT * FROM task_spans WHERE task_id IN (${ids.map(() => "?").join(",")})
      ORDER BY task_id, started_at, seq`)
      .all(...ids);
    for (const row of rows) {
      const span = fromRow(row);
      if (!span) continue;
      let entry = windows.get(span.taskId);
      if (!entry) {
        entry = { spans: [], truncated: false };
        windows.set(span.taskId, entry);
      }
      entry.spans.push(span);
      if (row.truncated === 1) entry.truncated = true;
    }
    return windows;
  }

  /** A dead writer gives no reliable end time. Keep the PID private to the store. */
  interrupt(taskId: string, _at: number): void {
    this.interruptStale(taskId);
  }

  interruptAll(_at: number): void {
    this.interruptStale(null);
  }

  private interruptStale(taskId: string | null): void {
    this.atomic(() => {
      const filter = "status='running' AND (? IS NULL OR task_id=?)";
      const writers = this.db
        .prepare(`SELECT DISTINCT writer_pid FROM task_spans WHERE ${filter}`)
        .all(taskId, taskId);
      for (const { writer_pid } of writers) {
        if (!staleWriter(writer_pid)) continue;
        this.db
          .prepare(`UPDATE task_spans SET status='interrupted', reason='restart', writer_pid=NULL
          WHERE ${filter} AND writer_pid=?`)
          .run(taskId, taskId, writer_pid);
      }
    });
  }
}
