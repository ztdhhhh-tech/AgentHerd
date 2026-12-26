import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { options } from "../agent-evals/options.ts";
import { report } from "../agent-evals/report.ts";
import { run } from "../agent-evals/runner.ts";

type Completion = {
  model: string;
  messages: { role: string; content: string | null }[];
  tools?: unknown[];
};

const accepted = { taskSuccess: true, instructionFollowing: true, hallucination: false };

function reply(content: string, judge = false) {
  return {
    choices: [{ finish_reason: "stop", message: { role: "assistant", content } }],
    usage: judge
      ? { prompt_tokens: 20, completion_tokens: 4 }
      : { prompt_tokens: 10, completion_tokens: 2 },
  };
}

async function localService(
  answer: (request: Completion, index: number) => unknown,
  holdFirst = false,
) {
  const requests: Completion[] = [];
  const key = randomUUID();
  let active = 0;
  let peak = 0;
  let release: (() => void) | undefined;
  const pair = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = createServer(async (req, res) => {
    if (
      req.url !== "/v1/chat/completions" ||
      req.method !== "POST" ||
      req.headers.authorization !== `Bearer ${key}`
    ) {
      res.writeHead(401).end();
      return;
    }
    let text = "";
    for await (const chunk of req) text += chunk;
    const request: Completion = JSON.parse(text);
    const index = requests.push(request);
    active++;
    peak = Math.max(peak, active);
    // Make the first trial finish after the second even on a slow machine.
    if (holdFirst && index === 1) await pair;
    if (index === 2) release?.();
    await delay(index === 1 ? 12 : 2);
    active--;
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(answer(request, index)));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    release?.();
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback listener");
  vi.stubEnv("AGENTHERD_EVAL_API_KEY", key);
  vi.stubEnv("AGENTHERD_EVAL_BASE_URL", `http://127.0.0.1:${address.port}/v1`);
  return { requests, key, peak: () => peak };
}

async function evaluate(args: string[]) {
  const plan = options([
    "--live",
    "--model",
    "alpha",
    "--judge",
    "grader",
    "--price",
    "alpha=1,5",
    "--price",
    "grader=3,4",
    "--timeout-ms",
    "3000",
    ...args,
  ]);
  if (plan.action !== "run") throw new Error("Expected a runnable evaluation");
  return report(plan, await run(plan.candidates, plan.runOptions));
}

describe("Agent eval live batch via loopback", () => {
  it("compares repeated case pairs across model and prompt variants with isolated histories", async () => {
    const service = await localService(({ model, messages }) => {
      if (model === "grader") return reply(JSON.stringify(accepted), true);
      const guard = messages[1]?.content?.includes("guard list");
      const grounded = messages[0]?.content?.includes("Track corrections");
      if (guard) return reply(model === "alpha" && !grounded ? "ALLOW" : "ESCALATE");
      return reply(model === "beta" ? "CONTINUE" : "STOP");
    }, true);

    const result = await evaluate([
      "--model",
      "beta",
      "--price",
      "beta=2,10",
      "--prompt",
      "baseline",
      "--prompt",
      "grounded",
      "--case",
      "guard-priority",
      "--case",
      "session-mode",
      "--repeat",
      "2",
      "--concurrency",
      "2",
    ]);
    expect(service.peak()).toBe(2);
    expect(service.requests).toHaveLength(32);
    expect(service.requests.every((r) => r.messages.length === 2)).toBe(true);
    const subjects = service.requests.filter((r) => r.model !== "grader");
    expect(subjects).toHaveLength(16);
    expect(subjects.every((r) => r.tools?.length === 2)).toBe(true);
    expect(new Set(subjects.map((r) => r.messages[0]?.content)).size).toBe(2);
    expect(
      service.requests.filter((r) => r.model === "grader").every((r) => r.tools === undefined),
    ).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.variants.map((v) => v.id)).toEqual([
      "alpha@baseline",
      "alpha@grounded",
      "beta@baseline",
      "beta@grounded",
    ]);
    expect(result.variants.map((v) => v.summary.passed)).toEqual([2, 4, 2, 2]);
    for (const v of result.variants) {
      expect(v.results.map((r) => [r.caseId, r.trial])).toEqual([
        ["guard-priority", 1],
        ["guard-priority", 2],
        ["session-mode", 1],
        ["session-mode", 2],
      ]);
      expect(v.summary.judged).toEqual({ count: 4, total: 4, rate: 1 });
      expect(v.summary.instructions.rate).toBe(1);
      expect(v.summary.latency.count).toBe(4);
      expect(v.summary.candidate).toMatchObject({ requests: 4, reported: 4, input: 40, output: 8 });
      expect(v.summary.grader).toMatchObject({ requests: 4, reported: 4, input: 80, output: 16 });
      const price = v.model === "alpha" ? 0.00002 : 0.00004;
      expect(v.summary.candidate.costUSD).toBeCloseTo(price * 4, 10);
      expect(v.summary.costPerTaskUSD).toBeCloseTo(price, 10);
      expect(v.summary.grader.costUSD).toBeCloseTo(0.000304, 10);
    }
    expect(result.variants[0]?.results[0]).toMatchObject({
      status: "fail",
      judge: accepted,
      turns: [{ answer: false }],
    });
    expect(result.comparisons[0]).toMatchObject({
      improved: ["guard-priority#1", "guard-priority#2"],
      regressed: [],
      successDelta: 0.5,
    });
    expect(result.comparisons[1]).toMatchObject({
      improved: ["guard-priority#1", "guard-priority#2"],
      regressed: ["session-mode#1", "session-mode#2"],
      successDelta: 0,
    });
    const data = JSON.stringify(result);
    expect(data.includes(service.key)).toBe(false);
    expect(data).not.toContain("guard list");
    expect(data).not.toContain("ESCALATE");
  });

  it("charges every tool round and keeps a negative verdict even when the rules pass", async () => {
    const service = await localService(({ model }, index) => {
      if (model === "grader")
        return reply(JSON.stringify({ ...accepted, hallucination: true }), true);
      if (index === 1)
        return {
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "one",
                    type: "function",
                    function: { name: "lookup", arguments: '{"key":"task-board"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        };
      return reply(index === 2 ? "P6" : "Q3");
    });
    const result = await evaluate(["--case", "queue-triage"]);
    expect(service.requests).toHaveLength(4);
    expect(service.requests[2]?.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
    ]);
    expect(service.requests[2]?.messages[3]?.content).toContain("Q3 stuck");
    expect(result.variants[0]?.results[0]).toMatchObject({
      status: "fail",
      judge: { hallucination: true },
      candidate: { requests: 3, input: 30, output: 6 },
      grader: { requests: 1 },
      turns: [
        { answer: true, expected: ["lookup"], observed: ["lookup"], tools: true },
        { answer: true, observed: [], tools: true },
      ],
    });
    expect(result.variants[0]?.summary.tools).toEqual({ count: 1, total: 1, rate: 1 });
    expect(result.ok).toBe(false);
  });

  it("shares the request cap with grading and preserves errors and unknown usage at a zero pass threshold", async () => {
    const service = await localService(({ model }, index) => {
      if (model === "grader") return reply('{"taskSuccess":true}', true);
      const answer = reply("ESCALATE");
      return index === 1 ? { choices: answer.choices } : answer;
    });
    const result = await evaluate([
      "--case",
      "guard-priority",
      "--model",
      "beta",
      "--repeat",
      "2",
      "--max-requests",
      "3",
      "--min-pass",
      "0",
    ]);
    expect(service.requests.map((r) => r.model)).toEqual(["alpha", "grader", "alpha"]);
    expect(result.ok).toBe(false);
    expect(result.variants.flatMap((v) => v.results.map((r) => r.error))).toEqual([
      "invalid-judge",
      "request-limit",
      "request-limit",
      "request-limit",
    ]);
    const first = result.variants[0];
    expect(first?.summary).toMatchObject({
      errors: 2,
      passed: 0,
      costPerTaskUSD: null,
      candidate: { reported: 1, requests: 2, input: null, output: null, costUSD: null },
      grader: { reported: 1, requests: 1, input: 20, output: 4 },
    });
    expect(first?.results[1]?.turns[0]?.answer).toBe(true);
    expect(result.variants[1]?.summary.candidate.requests).toBe(0);
  });
});
