import { expect, it, onTestFinished } from "vitest";
import { openLoopback } from "../acp-compat/loopback.ts";

async function fixture(api?: "responses") {
  const server = await openLoopback(api);
  onTestFinished(server.close);
  const url = `${server.env.OPENAI_BASE_URL}/${api ?? "chat/completions"}`;
  function post(body: unknown, signal?: AbortSignal) {
    return fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${server.env.OPENAI_API_KEY}`,
        "content-type": "application/json",
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
      signal: signal ?? null,
    });
  }
  return { ...server, url, post };
}

const message = (content: string) => ({ role: "user", content });

it("counts only the current user marker as evidence of a chat turn", async () => {
  const stub = await fixture();
  const seen = stub.expectTurn("turn-one");
  await stub.post({ messages: [{ role: "system", content: "turn-one" }] });
  await stub.post({ messages: [message("turn-one"), message("other input")] });
  expect(stub.requests()).toBe(2);
  expect(seen()).toBe(false);
  const content = [{ type: "text", text: "Please answer turn-one." }];
  await stub.post({ messages: [{ role: "user", content }] });
  expect(seen()).toBe(true);
});

it("keeps evidence separate across Responses turns, including late requests", async () => {
  const stub = await fixture("responses");
  await stub.post({ input: "before registration" });
  const previous = stub.expectTurn("before registration");
  expect(previous()).toBe(false);
  const current = stub.expectTurn("turn-two");
  await stub.post({ input: "before registration" });
  await stub.post({ input: [message("turn-two"), message("other input")] });
  expect(previous()).toBe(false);
  expect(current()).toBe(false);
  const content = [{ type: "input_text", text: "Please answer turn-two." }];
  await stub.post({ input: [{ role: "user", content }] });
  expect(current()).toBe(true);
  const next = stub.expectTurn("turn-three");
  expect(next()).toBe(false);
  await stub.post({ input: "turn-three" });
  expect(next()).toBe(true);
});

it("serves one fixed completion on loopback without echoing the prompt", async () => {
  const stub = await fixture();
  expect(stub.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/);
  expect(stub.env.QWEN_AUTH_TYPE).toBe("openai");
  const response = await stub.post({ messages: [message("input only")] });
  expect(response.status).toBe(200);
  const body = await response.text();
  expect(body).not.toContain("input only");
  expect(JSON.parse(body)).toMatchObject({
    object: "chat.completion",
    model: stub.env.OPENAI_MODEL,
    choices: [{ message: { role: "assistant", content: "ACP_COMPAT_OK" }, finish_reason: "stop" }],
  });
  expect(stub.requests()).toBe(1);
});

it("streams through [DONE] and ignores a wait marker in history or instructions", async () => {
  const stub = await fixture();
  const response = await stub.post({
    stream: true,
    messages: [
      { role: "system", content: "ACP_COMPAT_WAIT" },
      message("ACP_COMPAT_WAIT"),
      { role: "assistant", content: "previous answer" },
      message("new request"),
    ],
  });
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const events = (await response.text()).trim().split("\n\n");
  expect(events.pop()).toBe("data: [DONE]");
  const chunks = events.map((event) => JSON.parse(event.slice("data: ".length)));
  expect(chunks[0]).toMatchObject({ object: "chat.completion.chunk" });
  expect(chunks.map((chunk) => chunk.choices[0].delta.content).join("")).toBe("ACP_COMPAT_OK");
  expect(chunks.at(-1).choices[0].finish_reason).toBe("stop");
  expect(stub.waiting()).toBe(0);
});

it("rejects missing authorization and another run's placeholder", async () => {
  const stub = await fixture();
  const other = await fixture();
  const body = JSON.stringify({ messages: [message("hello")] });
  for (const authorization of ["", `Bearer ${other.env.OPENAI_API_KEY}`]) {
    const result = await fetch(stub.url, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body,
    });
    expect(result.status).toBe(401);
    expect(await result.text()).toBe("");
  }
  expect(stub.requests()).toBe(0);
});

it("only accepts POST requests to the chat completions path", async () => {
  const stub = await fixture();
  const headers = { authorization: `Bearer ${stub.env.OPENAI_API_KEY}` };
  expect((await fetch(stub.url, { headers })).status).toBe(404);
  expect((await fetch(`${stub.url}/other`, { method: "POST", headers })).status).toBe(404);
  expect(stub.requests()).toBe(0);
});

it("rejects malformed and oversized requests without returning their contents", async () => {
  const stub = await fixture();
  const malformed = await stub.post("unparseable body");
  expect(malformed.status).toBe(400);
  expect(await malformed.text()).toBe("");
  expect((await stub.post({ messages: [] })).status).toBe(400);
  expect((await stub.post({ messages: [null] })).status).toBe(400);
  expect((await stub.post({ stream: "true", messages: [message("hello")] })).status).toBe(400);
  expect((await stub.post({ messages: [message("x".repeat(1024 * 1024))] })).status).toBe(413);
  expect(stub.requests()).toBe(0);
});

it("counts a pending streamed request until the client cancels it", async () => {
  const stub = await fixture();
  const controller = new AbortController();
  const content = [{ type: "text", text: "Please ACP_COMPAT_WAIT here" }];
  const pending = stub.post(
    { stream: true, messages: [{ role: "user", content }] },
    controller.signal,
  );
  await expect.poll(stub.waiting).toBe(1);
  expect(stub.requests()).toBe(1);
  expect((await stub.post({ messages: [message("other request")] })).ok).toBe(true);
  const cancelled = expect(pending).rejects.toMatchObject({ name: "AbortError" });
  controller.abort();
  await cancelled;
  await expect.poll(stub.waiting).toBe(0);
  expect(stub.expired()).toBe(0);
  expect(stub.requests()).toBe(2);
});

it("closes a pending response promptly and accepts repeated close calls", async () => {
  const stub = await fixture();
  const pending = stub.post({ messages: [message("ACP_COMPAT_WAIT")] }).catch(() => "closed");
  await expect.poll(stub.waiting).toBe(1);
  await Promise.all([stub.close(), stub.close()]);
  expect(await pending).toBe("closed");
  expect(stub.waiting()).toBe(0);
  expect(stub.expired()).toBe(0);
});

it("streams a Responses message and only watches the latest user input", async () => {
  const stub = await fixture("responses");
  expect(stub.env.OPENAI_MODEL).toBe("gpt-compat");
  const response = await stub.post({
    stream: true,
    input: [
      message("ACP_COMPAT_WAIT"),
      { type: "function_call_output", call_id: "test", output: "ACP_COMPAT_WAIT" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "new request" }] },
    ],
  });
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const events = (await response.text())
    .trim()
    .split("\n\n")
    .map((frame, sequence) => {
      const [event, data] = frame.split("\n");
      const value = JSON.parse(data?.slice("data: ".length) ?? "");
      expect(event).toBe(`event: ${value.type}`);
      expect(value.sequence_number).toBe(sequence);
      return value;
    });
  expect(events.map((event) => event.type)).toEqual([
    "response.created",
    "response.output_item.added",
    "response.content_part.added",
    "response.output_text.delta",
    "response.output_text.done",
    "response.content_part.done",
    "response.output_item.done",
    "response.completed",
  ]);
  expect(events[3].delta).toBe("ACP_COMPAT_OK");
  const item = events[6].item;
  expect(item).toMatchObject({
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "ACP_COMPAT_OK" }],
  });
  expect(events[7].response).toMatchObject({
    model: "gpt-compat",
    status: "completed",
    output: [item],
  });
});

it("exposes only the selected API and authenticates Responses requests", async () => {
  const chat = await fixture();
  const responses = await fixture("responses");
  for (const [stub, wrongPath] of [
    [chat, "responses"],
    [responses, "chat/completions"],
  ] as const) {
    const url = `${stub.env.OPENAI_BASE_URL}/${wrongPath}`;
    const headers = { authorization: `Bearer ${stub.env.OPENAI_API_KEY}` };
    expect((await fetch(url, { method: "POST", headers })).status).toBe(404);
  }
  expect((await fetch(responses.url, { method: "POST" })).status).toBe(401);
  expect((await responses.post({ messages: [message("hello")] })).status).toBe(400);
  expect(responses.requests()).toBe(0);
});

it("releases an in-flight Responses request without counting it as expired", async () => {
  const stub = await fixture("responses");
  const controller = new AbortController();
  const input = [{ role: "user", content: [{ type: "input_text", text: "ACP_COMPAT_WAIT" }] }];
  const pending = stub.post({ stream: true, input }, controller.signal).catch(() => "cancelled");
  await expect.poll(stub.waiting).toBe(1);
  controller.abort();
  expect(await pending).toBe("cancelled");
  await expect.poll(stub.waiting).toBe(0);
  expect(stub.expired()).toBe(0);
});
