// Execution evidence is optional. Never persist prompts, arguments, peer IDs or error text.
import { randomUUID } from "node:crypto";
import {
  AcpDisconnectedError,
  AcpTimeoutError,
  AgentSpawnError,
  InitialModeError,
  type PermissionRequest,
  type SessionUpdateEvent,
  type SessionUsage,
} from "@agentherd/acp-client";
import type { HerdContext } from "./herd-context.ts";

export const traceKinds = [
  "startup",
  "reopen",
  "fallback",
  "turn",
  "workspace",
  "initialize",
  "newSession",
  "loadSession",
  "model",
  "mode",
  "prompt",
  "firstOutput",
  "tool",
  "approval",
  "sync",
  "report",
  "verification",
  "disconnect",
] as const;
export const traceStatuses = [
  "running",
  "ok",
  "error",
  "cancelled",
  "interrupted",
  "denied",
] as const;
export const traceReasons = [
  "timeout",
  "disconnected",
  "spawn",
  "initial-mode",
  "failed",
  "cancelled",
  "stopped",
  "restart",
  "incomplete",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "tool-failed",
  "mode-drift",
] as const;
export const traceTools = [
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "other",
] as const;
export type TraceKind = (typeof traceKinds)[number];
export type TraceStatus = (typeof traceStatuses)[number];
export type TraceReason = (typeof traceReasons)[number];
export type TraceTool = (typeof traceTools)[number];

export interface TaskSpan {
  id: string;
  taskId: string;
  parentId?: string;
  kind: TraceKind;
  /** Unix milliseconds on this device's clock. An interrupted span can have no known end. */
  startedAt: number;
  endedAt?: number;
  status: TraceStatus;
  reason?: TraceReason;
  tool?: TraceTool;
  usage?: SessionUsage;
}

type Source = Pick<HerdContext, "clock" | "store">;
type Root = "startup" | "reopen" | "fallback" | "turn" | "disconnect";
type Outcome = Exclude<TraceStatus, "running">;

function failure(error: unknown): TraceReason {
  if (error instanceof AcpTimeoutError) return "timeout";
  if (error instanceof AcpDisconnectedError) return "disconnected";
  if (error instanceof InitialModeError) return "initial-mode";
  if (error instanceof AgentSpawnError) return "spawn";
  return "failed";
}

function toolName(kind: string | undefined): TraceTool {
  return traceTools.find((t) => t === kind) ?? "other";
}

/** One attempt in a task. Sequential phases can contain concurrent tools and approvals. */
export class TaskTrace {
  private readonly source: Source;
  private readonly root: TaskSpan;
  private current: TaskSpan | undefined;
  private readonly tools = new Map<string, TaskSpan>();
  private readonly approvals = new Map<string, TaskSpan>();
  private first = false;
  private lost = false;
  private lastUsageAt = -Infinity;

  constructor(
    source: Source,
    taskId: string,
    kind: Root,
    startedAt = source.clock.now().getTime(),
  ) {
    this.source = source;
    this.root = { id: randomUUID(), taskId, kind, startedAt, status: "running" };
    this.save(this.root);
  }

  get id(): string {
    return this.root.id;
  }

  private now() {
    return this.source.clock.now().getTime();
  }

  private save(span: TaskSpan) {
    try {
      this.source.store.traces.put(span);
    } catch {
      // A telemetry failure cannot change the task, prevent a reply or grant a permission.
    }
  }

  private child(kind: TraceKind, parent = this.root, at = this.now()): TaskSpan {
    return {
      id: randomUUID(),
      taskId: this.root.taskId,
      parentId: parent.id,
      kind,
      startedAt: at,
      status: "running",
    };
  }

  private end(span: TaskSpan, status: Outcome, reason?: TraceReason, at = this.now()) {
    if (span.status !== "running") return;
    span.status = status;
    span.endedAt = Math.max(span.startedAt, at);
    if (reason) span.reason = reason;
    this.save(span);
  }

  /** Model and workspace selection can precede allocating a task ID. */
  completed(kind: "model" | "workspace", start: number, end: number, degraded = false) {
    this.end(
      this.child(kind, this.root, start),
      degraded ? "error" : "ok",
      degraded ? "failed" : undefined,
      end,
    );
  }

  phase(kind: TraceKind) {
    if (this.root.status !== "running") return;
    this.endPhase();
    this.current = this.child(kind);
    this.save(this.current);
  }

  endPhase(status: Outcome = "ok", reason?: TraceReason) {
    if (!this.current) return;
    for (const entry of [...this.tools.values(), ...this.approvals.values()]) {
      if (entry.status === "running")
        this.end(
          entry,
          status === "cancelled" ? "cancelled" : "interrupted",
          reason ?? "incomplete",
        );
    }
    this.tools.clear();
    this.approvals.clear();
    this.end(this.current, status, reason);
    this.current = undefined;
  }

  phaseError(error: unknown) {
    this.endPhase("error", failure(error));
  }

  finish(status: Outcome = "ok", reason?: TraceReason) {
    this.endPhase(status, reason);
    this.end(this.root, status, reason);
  }

  fail(error: unknown, stopped = false) {
    if (stopped) this.finish("cancelled", "stopped");
    else this.finish("error", this.lost ? "disconnected" : failure(error));
  }

  stopReason(stop: string, phaseOnly = false) {
    const status = stop === "end_turn" ? "ok" : stop === "cancelled" ? "cancelled" : "error";
    const why =
      stop === "end_turn" ? undefined : (traceReasons.find((r) => r === stop) ?? "failed");
    if (phaseOnly) this.endPhase(status, why);
    else this.finish(status, why);
  }

  disconnect() {
    if (this.root.status !== "running" || this.lost) return;
    this.lost = true;
    this.end(this.child("disconnect", this.current), "error", "disconnected");
  }

  update(event: SessionUpdateEvent) {
    const phase = this.current;
    if (!phase || (phase.kind !== "prompt" && phase.kind !== "report")) return;
    if (event.type === "usage" && event.usage) {
      // Each update replaces the previous context and cumulative session cost.
      this.root.usage = event.usage;
      const now = this.now();
      if (now - this.lastUsageAt >= 1000) {
        this.lastUsageAt = now;
        this.save(this.root);
      }
      return;
    }
    if (!this.first && phase.kind === "prompt" && event.type === "message" && event.text) {
      this.first = true;
      this.end(this.child("firstOutput", phase, phase.startedAt), "ok");
    }
    const key = event.toolCallId;
    if (key === undefined || (event.type !== "tool_call" && event.type !== "tool_call_update"))
      return;
    let span = this.tools.get(key);
    if (!span) {
      if (event.type !== "tool_call") return;
      // Keep in-flight calls but make room for newer calls in long turns.
      if (this.tools.size >= 256) {
        const done = [...this.tools].find(([, value]) => value.status !== "running");
        if (!done) return;
        this.tools.delete(done[0]);
      }
      span = this.child("tool", phase);
      span.tool = toolName(event.toolCall?.kind);
      this.tools.set(key, span);
      this.save(span);
    }
    if (event.status === "completed") this.end(span, "ok");
    if (event.status === "failed") this.end(span, "error", "tool-failed");
  }

  /** Observe the ACP result without replacing the one-shot responder. */
  permission(request: PermissionRequest): void {
    const parent = this.current;
    if (!parent || this.approvals.size >= 256) return;
    const tool = this.tools.get(request.toolCallId);
    const span = this.child("approval", tool?.status === "running" ? tool : parent);
    span.tool = toolName(request.toolCall.kind);
    this.approvals.set(request.requestId, span);
    this.save(span);
  }

  answered(requestId: string, outcome: "allow" | "deny" | "cancelled") {
    const span = this.approvals.get(requestId);
    if (!span) return;
    this.approvals.delete(requestId);
    this.end(span, outcome === "allow" ? "ok" : outcome === "deny" ? "denied" : "cancelled");
  }
}
