import { createModel, judge } from "./model.ts";
import { replay } from "./replay.ts";
import { grade, passed, summarize } from "./score.ts";
import {
  type Charge,
  type Endpoint,
  type EvalCase,
  EvaluationError,
  type JudgeVerdict,
  type Meter,
  type Observation,
  type Prompt,
  type Recording,
  type Result,
  type Usage,
  type Variant,
} from "./types.ts";

export type Candidate = { id: string; fingerprint: string } & (
  | { source: "model"; endpoint: Endpoint; prompt: Prompt }
  | { source: "replay"; recording: Recording }
);

export interface RunOptions {
  cases: EvalCase[];
  repeat: number;
  timeoutMs: number;
  maxRequests: number;
  concurrency: number;
  judge: Endpoint | null;
  prices: Map<string, Usage>;
}

// Shared across variants, cases, turns, tool rounds and the optional judge.
class Budget {
  remaining: number;
  constructor(limit: number) {
    this.remaining = limit;
  }
  take() {
    if (this.remaining <= 0) throw new EvaluationError("request-limit");
    this.remaining--;
  }
}

function metering(budget: Budget, price?: Usage) {
  let requests = 0;
  let reported = 0;
  let input = 0;
  let output = 0;
  const meter: Meter = {
    before() {
      budget.take();
      requests++;
    },
    after(usage) {
      if (!usage) return;
      reported++;
      input += usage.input;
      output += usage.output;
    },
  };
  function read(): Charge {
    const known = requests > 0 && requests === reported && Number.isSafeInteger(input + output);
    return {
      requests,
      reported,
      input: known ? input : null,
      output: known ? output : null,
      costUSD: known && price ? (input * price.input + output * price.output) / 1_000_000 : null,
    };
  }
  return { meter, read };
}

async function runCase(
  candidate: Candidate,
  item: EvalCase,
  trial: number,
  options: RunOptions,
  budget: Budget,
): Promise<Result> {
  const subject = metering(
    budget,
    candidate.source === "model" ? options.prices.get(candidate.endpoint.model) : undefined,
  );
  const grader = metering(
    budget,
    options.judge ? options.prices.get(options.judge.model) : undefined,
  );
  const turns: Result["turns"] = [];
  let verdict: JudgeVerdict | null = null;
  let durationMs: number | null = null;
  let judgeMs: number | null = null;
  const start = performance.now();
  const signal = AbortSignal.timeout(options.timeoutMs);
  const deadline = () => {
    if (signal.aborted || performance.now() - start >= options.timeoutMs)
      throw new EvaluationError("timeout");
  };
  let error: Result["error"];
  try {
    const observed: Observation[] = [];
    if (candidate.source === "replay") {
      const recorded = candidate.recording.cases.find((row) => row.id === item.id);
      if (!recorded) throw new EvaluationError("replay-mismatch");
      observed.push(
        ...(await replay(
          recorded.turns,
          item.turns.map((t) => t.prompt),
          signal,
        )),
      );
      if (observed.length !== item.turns.length) throw new EvaluationError("replay-mismatch");
      for (const [i, turn] of item.turns.entries()) {
        const reply = observed[i];
        if (!reply) throw new EvaluationError("replay-mismatch");
        turns.push(grade(turn, reply));
      }
    } else {
      const respond = createModel(
        candidate.endpoint,
        candidate.prompt.system,
        item.facts,
        subject.meter,
      );
      for (const turn of item.turns) {
        deadline();
        const reply = await respond(turn.prompt, signal);
        observed.push(reply);
        turns.push(grade(turn, reply));
      }
    }
    deadline();
    durationMs = Math.round(performance.now() - start);
    if (options.judge) {
      const judgeStart = performance.now();
      const result = await judge(options.judge, item, observed, grader.meter, signal);
      deadline();
      verdict = result;
      judgeMs = Math.round(performance.now() - judgeStart);
    }
  } catch (problem) {
    error = signal.aborted
      ? "timeout"
      : problem instanceof EvaluationError
        ? problem.code
        : "internal";
  }
  return {
    caseId: item.id,
    trial,
    status: error ? "error" : passed(turns, verdict) ? "pass" : "fail",
    ...(error ? { error } : {}),
    durationMs,
    judgeMs,
    turns,
    judge: verdict,
    candidate: subject.read(),
    grader: grader.read(),
  };
}

/** Process one variant at a time. Workers claim jobs synchronously and preserve dataset order. */
export async function run(candidates: Candidate[], options: RunOptions): Promise<Variant[]> {
  const budget = new Budget(options.maxRequests);
  const jobs = options.cases.flatMap((item) =>
    Array.from({ length: options.repeat }, (_, i) => ({ item, trial: i + 1 })),
  );
  const variants: Variant[] = [];
  for (const c of candidates) {
    let next = 0;
    const results: Result[] = [];
    const worker = async () => {
      for (;;) {
        const index = next++;
        const job = jobs[index];
        if (!job) return;
        results[index] = await runCase(c, job.item, job.trial, options, budget);
      }
    };
    await Promise.all(Array.from({ length: Math.min(jobs.length, options.concurrency) }, worker));
    variants.push({
      id: c.id,
      source: c.source,
      fingerprint: c.fingerprint,
      model: c.source === "model" ? c.endpoint.model : null,
      prompt: c.source === "model" ? c.prompt.id : null,
      summary: summarize(results),
      results,
    });
  }
  return variants;
}
