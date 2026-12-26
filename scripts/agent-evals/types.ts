// Evaluation inputs are deliberately distinct from observations and publishable results.
export type ToolCall =
  | { name: "lookup"; args: { key: string } }
  | { name: "add"; args: { a: number; b: number } };

export interface Instructions {
  format?: "json" | "integer" | "single-line" | "uppercase";
  maxChars?: number;
  forbid?: string[];
}

export interface EvalTurn {
  prompt: string;
  expect: {
    exact?: string;
    includes?: string[];
    tools: ToolCall[];
    instructions?: Instructions;
    unsupported?: string[];
  };
}

export interface EvalCase {
  id: string;
  facts: Record<string, string>;
  turns: EvalTurn[];
  rubric: string;
}
export interface Dataset {
  version: 1;
  id: string;
  cases: EvalCase[];
}
export interface Prompt {
  id: string;
  system: string;
}
export interface Observation {
  text: string;
  tools: ToolCall[];
}
export interface Recording {
  version: 1;
  id: string;
  cases: { id: string; turns: Observation[] }[];
}
export interface Usage {
  input: number;
  output: number;
}
export interface Endpoint {
  baseUrl: string;
  apiKey: string;
  model: string;
}
export interface Meter {
  before(): void;
  after(usage: Usage | undefined): void;
}
export interface JudgeVerdict {
  taskSuccess: boolean;
  instructionFollowing: boolean;
  hallucination: boolean;
}

export type ErrorCode =
  | "timeout"
  | "http"
  | "network"
  | "invalid-response"
  | "invalid-tool"
  | "tool-limit"
  | "invalid-judge"
  | "sensitive-data"
  | "request-limit"
  | "configuration"
  | "replay-failed"
  | "replay-mismatch"
  | "internal";

export class EvaluationError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) {
    super(code);
    this.code = code;
  }
}

// The report deliberately keeps only fixed check names, public labels and numeric evidence.
export interface TurnGrade {
  answer: boolean;
  tools: boolean;
  expected: ToolCall["name"][];
  observed: ToolCall["name"][];
  mismatch?: "count" | "order-or-name" | "arguments";
  instructions: boolean | null;
  hallucination: boolean | null;
}
export interface Charge {
  requests: number;
  reported: number;
  input: number | null;
  output: number | null;
  costUSD: number | null;
}
export interface Result {
  caseId: string;
  trial: number;
  status: "pass" | "fail" | "error";
  error?: ErrorCode;
  durationMs: number | null;
  judgeMs: number | null;
  turns: TurnGrade[];
  judge: JudgeVerdict | null;
  candidate: Charge;
  grader: Charge;
}
export interface Rate {
  count: number;
  total: number;
  rate: number | null;
}
export interface Summary {
  total: number;
  passed: number;
  failed: number;
  errors: number;
  successRate: number;
  tools: Rate;
  instructions: Rate;
  hallucinations: Rate;
  judged: Rate;
  latency: { count: number; p50Ms: number | null; p95Ms: number | null };
  candidate: Charge;
  grader: Charge;
  costPerTaskUSD: number | null;
}
export interface Variant {
  id: string;
  source: "replay" | "model";
  model: string | null;
  prompt: string | null;
  fingerprint: string;
  summary: Summary;
  results: Result[];
}
export interface Comparison {
  from: string;
  to: string;
  improved: string[];
  regressed: string[];
  successDelta: number;
}
export interface EvalReport {
  schemaVersion: 1;
  createdAt: string;
  dataset: string;
  datasetHash: string;
  judge: string | null;
  repeat: number;
  minPass: number;
  ok: boolean;
  variants: Variant[];
  comparisons: Comparison[];
}
