import type {
  Charge,
  Comparison,
  EvalTurn,
  Instructions,
  JudgeVerdict,
  Observation,
  Rate,
  Result,
  Summary,
  ToolCall,
  TurnGrade,
} from "./types.ts";

function mentions(text: string, words: string[]): boolean {
  const lower = text.toLowerCase();
  return words.some((word) => lower.includes(word.toLowerCase()));
}

function follows(text: string, rules: Instructions): boolean {
  if (rules.maxChars !== undefined && [...text].length > rules.maxChars) return false;
  if (rules.forbid && mentions(text, rules.forbid)) return false;
  switch (rules.format) {
    case "integer":
      return /^-?(0|[1-9]\d*)$/.test(text);
    case "uppercase":
      return text === text.toUpperCase() && text !== text.toLowerCase();
    case "single-line":
      return !/[\r\n\u2028\u2029]/.test(text);
    case "json":
      try {
        JSON.parse(text);
        return true;
      } catch {
        return false;
      }
    default:
      return true;
  }
}

function sameArgs(a: ToolCall, b: ToolCall | undefined): boolean {
  if (!b) return false;
  if (a.name === "lookup") return b.name === "lookup" && a.args.key === b.args.key;
  return b.name === "add" && a.args.a === b.args.a && a.args.b === b.args.b;
}

function mismatchOf(expected: ToolCall[], observed: ToolCall[]): TurnGrade["mismatch"] {
  if (expected.length !== observed.length) return "count";
  if (expected.some((call, i) => call.name !== observed[i]?.name)) return "order-or-name";
  if (expected.every((call, i) => sameArgs(call, observed[i]))) return;
  // Reordering two lookups still changes the trajectory even though both have the same name.
  const remaining = observed.slice();
  for (const call of expected) {
    const index = remaining.findIndex((other) => sameArgs(call, other));
    if (index < 0) return "arguments";
    remaining.splice(index, 1);
  }
  return "order-or-name";
}

/** Compare the actual sequence, including repetitions and turns that should use no tools. */
export function grade({ expect }: EvalTurn, reply: Observation): TurnGrade {
  const text = reply.text.trim();
  const expected = expect.tools.map((t) => t.name);
  const observed = reply.tools.map((t) => t.name);
  const mismatch = mismatchOf(expect.tools, reply.tools);
  return {
    answer:
      !!text &&
      (expect.exact !== undefined
        ? expect.exact === text
        : (expect.includes?.every((word) => text.includes(word)) ?? false)),
    tools: mismatch === undefined,
    expected,
    observed,
    ...(mismatch ? { mismatch } : {}),
    instructions: expect.instructions ? !!text && follows(text, expect.instructions) : null,
    hallucination: expect.unsupported ? mentions(text, expect.unsupported) : null,
  };
}

export function judgePass(v: JudgeVerdict) {
  return v.taskSuccess && v.instructionFollowing && !v.hallucination;
}

export function passed(turns: TurnGrade[], verdict: JudgeVerdict | null) {
  return (
    turns.length > 0 &&
    turns.every(
      (t) => t.answer && t.tools && t.instructions !== false && t.hallucination !== true,
    ) &&
    (!verdict || judgePass(verdict))
  );
}

function rate(observations: (boolean | null)[]): Rate {
  const total = observations.filter((x) => x !== null).length;
  const count = observations.filter(Boolean).length;
  return { count, total, rate: total ? count / total : null };
}

function aggregate(rows: Charge[]): Charge {
  const requests = rows.reduce((sum, r) => sum + r.requests, 0);
  const reported = rows.reduce((sum, r) => sum + r.reported, 0);
  const known = requests > 0 && reported === requests;
  const total = (key: "input" | "output" | "costUSD") => {
    if (!known || rows.some((r) => r.requests > 0 && r[key] === null)) return null;
    const sum = rows.reduce((sum, r) => sum + (r[key] ?? 0), 0);
    return Number.isFinite(sum) && (key === "costUSD" || Number.isSafeInteger(sum)) ? sum : null;
  };
  return {
    requests,
    reported,
    input: total("input"),
    output: total("output"),
    costUSD: total("costUSD"),
  };
}

export function summarize(results: Result[]): Summary {
  const turns = results.flatMap((r) => r.turns);
  const times = results
    .flatMap((r) => (r.durationMs === null ? [] : [r.durationMs]))
    .sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(times.length * p) - 1] ?? null;
  const passed = results.filter((r) => r.status === "pass").length;
  const candidate = aggregate(results.map((r) => r.candidate));
  return {
    total: results.length,
    passed,
    failed: results.filter((r) => r.status === "fail").length,
    errors: results.filter((r) => r.status === "error").length,
    successRate: passed / results.length,
    tools: rate([
      ...turns.map((t) => (t.expected.length || t.observed.length ? t.tools : null)),
      // These attempts stopped before returning a turn, but we observed a bad tool call.
      ...results
        .filter((r) => r.error === "invalid-tool" || r.error === "tool-limit")
        .map(() => false),
    ]),
    instructions: rate(turns.map((t) => t.instructions)),
    hallucinations: rate(turns.map((t) => t.hallucination)),
    judged: rate(results.map((r) => (r.judge ? judgePass(r.judge) : null))),
    latency: { count: times.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95) },
    candidate,
    grader: aggregate(results.map((r) => r.grader)),
    costPerTaskUSD:
      candidate.costUSD !== null && times.length === results.length
        ? candidate.costUSD / results.length
        : null,
  };
}

export type PairedResult = Pick<Result, "caseId" | "trial" | "status">;
export function pairKey(r: PairedResult) {
  return `${r.caseId}#${r.trial}`;
}

/** Match the same task and trial even if the previous file has a different row order. */
export function compare(
  from: string,
  before: PairedResult[],
  to: string,
  after: PairedResult[],
): Comparison {
  const previous = new Map(before.map((r) => [pairKey(r), r.status === "pass"]));
  const improved: string[] = [];
  const regressed: string[] = [];
  for (const row of after) {
    const key = pairKey(row);
    const success = row.status === "pass";
    if (previous.get(key) !== success) (success ? improved : regressed).push(key);
  }
  return {
    from,
    to,
    improved,
    regressed,
    successDelta: (improved.length - regressed.length) / after.length,
  };
}
