import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createModel, judge, validateEndpoint } from "../agent-evals/model.ts";
import {
  type EvalCase,
  EvaluationError,
  type Observation,
  type Usage,
} from "../agent-evals/types.ts";

interface Request {
  messages: { role: string; content: string | null; tool_call_id?: string }[];
  model: string;
  max_tokens: number;
  tools?: unknown[];
}

function response(content: string | null, calls?: unknown[]) {
  return {
    choices: [
      {
        finish_reason: calls ? "tool_calls" : "stop",
        message: { role: "assistant", content, ...(calls ? { tool_calls: calls } : {}) },
      },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 5 },
  };
}

function call(id: string, name: string, args: string) {
  return { id, type: "function", function: { name, arguments: args } };
}

function meter() {
  return { before: vi.fn<() => void>(), after: vi.fn<(value: Usage | undefined) => void>() };
}

async function fixture(answer: (res: ServerResponse, n: number) => void) {
  const requests: Request[] = [];
  const endpoint = { baseUrl: "", apiKey: randomUUID(), model: "candidate" };
  const server = createServer(async (req, res) => {
    if (
      req.method !== "POST" ||
      req.url !== "/v1/chat/completions" ||
      req.headers.authorization !== `Bearer ${endpoint.apiKey}`
    )
      return res.writeHead(401).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.setHeader("content-type", "application/json");
    answer(res, requests.length);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Could not start local test endpoint");
  endpoint.baseUrl = `http://127.0.0.1:${address.port}/v1/`;
  return { requests, endpoint, counts: meter(), signal: AbortSignal.timeout(5000) };
}

const item: EvalCase = {
  id: "test",
  facts: { zone: "north" },
  rubric: "Compare with ground truth.",
  turns: [
    {
      prompt: "Identify zone",
      expect: { exact: "north", tools: [{ name: "lookup", args: { key: "zone" } }] },
    },
  ],
};
const observations: Observation[] = [
  { text: "north", tools: [{ name: "lookup", args: { key: "zone" } }] },
];
const grade = { taskSuccess: true, instructionFollowing: true, hallucination: false };

describe("Agent eval model", () => {
  it("grades visible claims before tool responses alongside the final answer", async () => {
    const { endpoint, counts, signal } = await fixture((res, n) =>
      res.end(
        JSON.stringify(
          n === 1
            ? response("Invented action", [call("one", "lookup", '{"key":"zone"}')])
            : response("north"),
        ),
      ),
    );
    const reply = await createModel(endpoint, "system", item.facts, counts)("read zone", signal);
    expect(reply.text).toBe("Invented action\nnorth");
  });

  it("carries ordered local tool results and prior turns only within one case", async () => {
    const batch = [
      call("one", "lookup", '{"key":"zone"}'),
      call("two", "add", '{"a":2,"b":-7}'),
      call("three", "lookup", '{"key":"constructor"}'),
    ];
    const { endpoint, requests, counts, signal } = await fixture((res, n) =>
      res.end(JSON.stringify(n === 1 ? response(null, batch) : response("north"))),
    );
    const ask = createModel(endpoint, "test policy", item.facts, counts);
    expect(await ask("step one", signal)).toEqual({
      text: "north",
      tools: [
        { name: "lookup", args: { key: "zone" } },
        { name: "add", args: { a: 2, b: -7 } },
        { name: "lookup", args: { key: "constructor" } },
      ],
    });
    expect(await ask("step two", signal)).toEqual({ text: "north", tools: [] });
    await createModel(endpoint, "fresh", {}, counts)("new case", signal);
    expect(requests).toHaveLength(4);
    expect(requests[0]).toMatchObject({ model: "candidate", max_tokens: 1024, stream: false });
    expect(requests[0]?.tools).toHaveLength(2);
    expect(JSON.stringify(requests[0])).not.toContain("north");
    expect(requests[1]?.messages.slice(3)).toEqual([
      { role: "tool", tool_call_id: "one", content: "north" },
      { role: "tool", tool_call_id: "two", content: "-5" },
      { role: "tool", tool_call_id: "three", content: "not found" },
    ]);
    expect(requests[2]?.messages.slice(-2)).toEqual([
      { role: "assistant", content: "north" },
      { role: "user", content: "step two" },
    ]);
    expect(requests[3]?.messages).toEqual([
      { role: "system", content: "fresh" },
      { role: "user", content: "new case" },
    ]);
    expect(JSON.stringify(requests).includes(endpoint.apiKey)).toBe(false);
    expect(counts.before).toHaveBeenCalledTimes(4);
    expect(counts.after).toHaveBeenCalledTimes(4);
    expect(counts.after).toHaveBeenCalledWith({ input: 12, output: 5 });
  });

  it("rejects unknown functions, ambiguous IDs and invalid arguments before a follow-up", async () => {
    const valid = call("a", "add", '{"a":1,"b":2}');
    const invalid = [
      [call("z", "outside", "{}")],
      [valid, valid],
      [call("b", "lookup", "[]")],
      [call("b", "lookup", '{"key":"a","key":"z"}')],
      [call("x", "lookup", '{"key":"q","extra":1}')],
      [call("x", "add", '{"a":9007199254740991,"b":1}')],
      [call("x", "add", '{"a":3.5,"b":1}')],
      [call("x", "add", "{")],
      [{ ...valid, type: "custom" }],
    ];
    const { endpoint, requests, counts, signal } = await fixture((res, n) =>
      res.end(JSON.stringify(response(null, invalid[n - 1]))),
    );
    const ask = createModel(endpoint, "policy", {}, counts);
    for (const _ of invalid)
      await expect(ask("bad", signal)).rejects.toMatchObject({ code: "invalid-tool" });
    expect(requests).toHaveLength(invalid.length);
    expect(requests.every((request) => request.messages.length === 2)).toBe(true);
    expect(counts.after).toHaveBeenCalledTimes(invalid.length);
  });

  it("caps repeated tool rounds and respects the caller's request budget", async () => {
    const { endpoint, requests, counts, signal } = await fixture((res) =>
      res.end(JSON.stringify(response(null, [call("a", "add", '{"a":1,"b":1}')]))),
    );
    const ask = createModel(endpoint, "policy", {}, counts);
    await expect(ask("loop", signal)).rejects.toMatchObject({ code: "tool-limit" });
    expect(requests).toHaveLength(5);
    counts.before.mockImplementationOnce(() => {
      throw new EvaluationError("request-limit");
    });
    await expect(ask("one more", signal)).rejects.toMatchObject({ code: "request-limit" });
    expect(counts.after).toHaveBeenCalledTimes(5);
    expect(requests).toHaveLength(5);
  });

  it("bounds parallel tool requests and refuses unusable usage data", async () => {
    const calls = Array.from({ length: 17 }, (_, i) => call(String(i), "lookup", '{"key":"zone"}'));
    const { endpoint, counts, requests, signal } = await fixture((res) =>
      res.end(
        JSON.stringify({
          ...response(null, calls),
          usage: { prompt_tokens: 1.5, completion_tokens: 1 },
        }),
      ),
    );
    const ask = createModel(endpoint, "policy", {}, counts);
    await expect(ask("parallel", signal)).rejects.toMatchObject({ code: "tool-limit" });
    expect(counts.after).toHaveBeenCalledWith(undefined);
    expect(requests).toHaveLength(1);
  });

  it("rejects unsafe endpoints, follows no redirects and does not disclose provider errors", async () => {
    const { endpoint, requests, counts, signal } = await fixture((res, n) => {
      if (n === 1) res.writeHead(307, { location: "/v1/chat/completions" }).end();
      else res.writeHead(429).end("private server details");
    });
    for (const baseUrl of [
      "http://example.invalid/v1",
      "https://x:y@example.invalid",
      "https://example.invalid?debug",
      "file:///x",
      "bad",
    ]) {
      expect(() => validateEndpoint({ ...endpoint, baseUrl })).toThrow("configuration");
    }
    const ask = createModel(endpoint, "policy", {}, counts);
    for (let n = 0; n < 2; n++)
      await expect(ask("x", signal)).rejects.toMatchObject({ code: "http", message: "http" });
    expect(requests).toHaveLength(2);
    expect(counts.after).toHaveBeenCalledWith(undefined);
  });

  it("never sends or relays a credential in evidence, prompts, tool arguments or replies", async () => {
    const { endpoint, requests, counts, signal } = await fixture((res, n) => {
      res.end(
        JSON.stringify(
          n === 1
            ? response(endpoint.apiKey)
            : response(null, [call("one", "lookup", JSON.stringify({ key: endpoint.apiKey }))]),
        ),
      );
    });
    const ask = createModel(endpoint, "policy", {}, counts);
    expect(() => createModel(endpoint, "policy", { zone: endpoint.apiKey }, counts)).toThrow(
      "sensitive-data",
    );
    await expect(ask(endpoint.apiKey, signal)).rejects.toMatchObject({ code: "sensitive-data" });
    await expect(
      judge(endpoint, item, [{ text: endpoint.apiKey, tools: [] }], counts, signal),
    ).rejects.toMatchObject({ code: "sensitive-data" });
    expect(requests).toHaveLength(0);
    for (let n = 0; n < 2; n++)
      await expect(ask("test", signal)).rejects.toMatchObject({ code: "sensitive-data" });
    expect(requests).toHaveLength(2);
  });

  it("distinguishes missing usage, rejects truncation, invalid or oversized responses and stops on abort", async () => {
    const controller = new AbortController();
    const { endpoint, counts, signal, requests } = await fixture((res, n) => {
      if (n === 1)
        return res.end(
          JSON.stringify({
            ...response("answer"),
            usage: { prompt_tokens: -1, completion_tokens: 1 },
          }),
        );
      if (n === 2)
        return res.end(JSON.stringify(response("truncated")).replace('"stop"', '"length"'));
      if (n === 3) return res.end("malformed");
      if (n === 4) return res.end("x".repeat(600000));
      controller.abort();
    });
    const ask = createModel(endpoint, "policy", {}, counts);
    expect(await ask("first", signal)).toMatchObject({ text: "answer" });
    expect(counts.after).toHaveBeenNthCalledWith(1, undefined);
    for (let n = 2; n <= 4; n++)
      await expect(ask("bad", signal)).rejects.toMatchObject({ code: "invalid-response" });
    await expect(ask("abort", controller.signal)).rejects.toMatchObject({ code: "timeout" });
    await expect(ask("already aborted", controller.signal)).rejects.toMatchObject({
      code: "timeout",
    });
    expect(requests).toHaveLength(5);
  });

  it("isolates the tool-free judge, rejects ambiguous verdicts and meters failed grading", async () => {
    const values = [
      JSON.stringify(grade),
      "yes",
      "{}",
      JSON.stringify({ ...grade, hallucination: "false" }),
      JSON.stringify({ ...grade, score: 5 }),
      '{"taskSuccess":false,"taskSuccess":true,"instructionFollowing":true,"hallucination":false}',
    ];
    const { endpoint, counts, signal, requests } = await fixture((res, n) =>
      res.end(
        JSON.stringify(
          values[n - 1]
            ? response(values[n - 1] ?? "")
            : response(null, [call("a", "lookup", '{"key":"zone"}')]),
        ),
      ),
    );
    const verdict = () => judge(endpoint, item, observations, counts, signal);
    expect(await verdict()).toEqual(grade);
    expect(requests[0]?.tools).toBeUndefined();
    expect(requests[0]?.messages).toHaveLength(2);
    expect(requests[0]?.messages[0]?.content).not.toContain(item.rubric);
    expect(requests[0]?.messages[1]?.content).toContain(item.rubric);
    for (let n = 1; n <= values.length; n++)
      await expect(verdict()).rejects.toMatchObject({ code: "invalid-judge" });
    await expect(judge(endpoint, item, [], counts, signal)).rejects.toMatchObject({
      code: "invalid-judge",
    });
    expect(counts.after).toHaveBeenCalledTimes(values.length + 1);
    expect(counts.after).toHaveBeenLastCalledWith({ input: 12, output: 5 });
  });
});
