import type { VerificationRecord, VerificationSpec } from "./task-verification.ts";

export interface WorkflowNode {
  id: string;
  title: string;
  profileId: string;
  model?: string;
  prompt: string;
  needs: string[];
  approval: boolean;
  retries: number;
  verify?: VerificationSpec;
}

export interface WorkflowPlan {
  goal: string;
  project?: string;
  concurrency: number;
  nodes: WorkflowNode[];
}

export type WorkflowStatus =
  | "running"
  | "waiting"
  | "paused"
  | "succeeded"
  | "failed"
  | "cancelled";
export type WorkflowStepStatus =
  | "pending"
  | "waiting"
  | "running"
  | "succeeded"
  | "failed"
  | "blocked"
  | "conflict"
  | "interrupted"
  | "cancelled";

export interface WorkflowStep extends WorkflowNode {
  status: WorkflowStepStatus;
  attempts: number;
  taskId?: string;
  startedAt?: string;
  endedAt?: string;
  output?: string;
  error?: string;
  conflicts?: string[];
  conflictCount?: number;
  approved?: boolean;
  checks?: VerificationRecord[];
}
export interface WorkflowRun extends Omit<WorkflowPlan, "nodes"> {
  id: string;
  revision: number;
  status: WorkflowStatus;
  nodes: WorkflowStep[];
  createdAt: string;
  updatedAt: string;
  summary: string;
}

export type WorkflowAction =
  | { type: "pause" | "resume" | "cancel" }
  | { type: "approve" | "reject" | "resolve"; nodeId: string }
  | { type: "retry"; nodeId: string; prompt?: string }
  | { type: "rework"; nodeId: string; prompt: string };

export interface WorkflowDraft {
  goal: string;
  project?: string;
  concurrency: number;
  profiles: string[];
}

export interface WorkflowLaunch {
  node: WorkflowNode;
  project?: string;
  prompt: string;
  signal: AbortSignal;
  onTask: (taskId: string) => void;
}

export type WorkflowOutcome =
  | { status: "succeeded"; output: string }
  | { status: "failed"; error: string; retryable?: boolean }
  | { status: "conflict"; conflicts: string[]; output: string };
