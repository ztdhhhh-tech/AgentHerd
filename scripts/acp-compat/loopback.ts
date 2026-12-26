// A disposable OpenAI-compatible endpoint for the local Qwen Code and Codex probes.
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

const CHAT_MODEL = "acp-compat";
const RESPONSES_MODEL = "gpt-compat";
// The bridge can emit a separate diagnostic before the first model token.
export const metadataWarning = `Warning: Model metadata for \`${RESPONSES_MODEL}\` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.\n\n`;
const TEXT = "ACP_COMPAT_OK";
const MAX_BYTES = 1024 * 1024;
const WAIT_MS = 10_000;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Read only the last user message. Earlier turns may contain a cancelled probe.
function containsMarker(content: unknown, responses: boolean, marker: string): boolean {
  if (typeof content === "string") return content.includes(marker);
  return (
    Array.isArray(content) &&
    content.some(
      (part: unknown) =>
        record(part) &&
        part.type === (responses ? "input_text" : "text") &&
        typeof part.text === "string" &&
        part.text.includes(marker),
    )
  );
}

// Discard the body before scheduling a delayed response. Keep no conversation history.
async function parse(req: IncomingMessage, responses: boolean, marker?: string) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BYTES) return 413;
    chunks.push(chunk);
  }
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!record(body) || (body.stream !== undefined && typeof body.stream !== "boolean")) {
    return 400;
  }
  const items = responses ? body.input : body.messages;
  let content: unknown;
  if (responses && typeof items === "string" && items.length) {
    content = items;
  } else {
    if (!Array.isArray(items) || !items.length || !items.every(record)) return 400;
    if (
      !items.every((m) => typeof m.role === "string" || (responses && typeof m.type === "string"))
    )
      return 400;
    content = items.findLast((m) => m.role === "user")?.content;
  }
  return {
    stream: body.stream === true,
    wait: containsMarker(content, responses, "ACP_COMPAT_WAIT"),
    matched: marker !== undefined && containsMarker(content, responses, marker),
  };
}

function chatCompletion(res: ServerResponse, stream: boolean): void {
  const base = { id: "chatcmpl-compat", model: CHAT_MODEL, created: Math.floor(Date.now() / 1000) };
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
  const message = { role: "assistant", content: TEXT };
  if (!stream) {
    const choices = [{ index: 0, message, finish_reason: "stop" }];
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...base, object: "chat.completion", choices, usage }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (delta: Record<string, string>, done = false) => {
    const choices = [{ index: 0, delta, finish_reason: done ? "stop" : null }];
    const event = { ...base, object: "chat.completion.chunk", choices, usage: done ? usage : null };
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };
  chunk({ role: message.role });
  chunk({ content: message.content });
  chunk({}, true);
  res.end("data: [DONE]\n\n");
}

function response(res: ServerResponse, stream: boolean): void {
  const base = {
    id: "resp_compat",
    object: "response",
    model: RESPONSES_MODEL,
    created_at: Math.floor(Date.now() / 1000),
    status: "in_progress",
    output: [],
  };
  const item = {
    id: "msg_compat",
    type: "message",
    role: "assistant",
    status: "in_progress",
    content: [],
  };
  const part = { type: "output_text", text: TEXT, annotations: [], logprobs: [] };
  const finalItem = { ...item, status: "completed", content: [part] };
  const usage = {
    input_tokens: 1,
    output_tokens: 1,
    total_tokens: 2,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 },
  };
  const completed = { ...base, status: "completed", output: [finalItem], usage };
  if (!stream) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(completed));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  let sequence = 0;
  const emit = (type: string, fields: Record<string, unknown>) => {
    const data = { type, sequence_number: sequence++, ...fields };
    res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const index = { item_id: item.id, output_index: 0, content_index: 0 };
  emit("response.created", { response: base });
  emit("response.output_item.added", { output_index: 0, item });
  emit("response.content_part.added", { ...index, part: { ...part, text: "" } });
  emit("response.output_text.delta", { ...index, delta: TEXT, logprobs: [] });
  emit("response.output_text.done", { ...index, text: TEXT, logprobs: [] });
  emit("response.content_part.done", { ...index, part });
  emit("response.output_item.done", { output_index: 0, item: finalItem });
  emit("response.completed", { response: completed });
  res.end();
}

export async function openLoopback(api: "chat" | "responses" = "chat"): Promise<{
  env: Record<string, string>;
  expectTurn: (marker: string) => () => boolean;
  requests: () => number;
  waiting: () => number;
  expired: () => number;
  close: () => Promise<void>;
}> {
  const key = randomBytes(32).toString("hex");
  const responses = api === "responses";
  const path = responses ? "/v1/responses" : "/v1/chat/completions";
  const reply = responses ? response : chatCompletion;
  const pending = new Set<NodeJS.Timeout>();
  let expected: { marker: string; seen: boolean } | undefined;
  let requests = 0;
  let expired = 0;
  const server = createServer(
    { requestTimeout: 10_000, headersTimeout: 5000 },
    async (req, res) => {
      res.setHeader("connection", "close");
      if (req.method !== "POST" || req.url !== path) return res.writeHead(404).end();
      if (req.headers.authorization !== `Bearer ${key}`) return res.writeHead(401).end();
      // A request that straddles two turns cannot count toward either one.
      const turn = expected;
      const input = await parse(req, responses, turn?.marker).catch(() => 400);
      if (res.destroyed) return;
      if (typeof input === "number") return res.writeHead(input).end();
      requests++;
      if (turn && turn === expected && input.matched) turn.seen = true;
      if (!input.wait) return reply(res, input.stream);
      const timer = setTimeout(() => {
        pending.delete(timer);
        expired++;
        reply(res, input.stream);
      }, WAIT_MS);
      pending.add(timer);
      res.once("close", () => {
        clearTimeout(timer);
        pending.delete(timer);
      });
    },
  );
  server.maxConnections = 8;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Could not start the local model stub");
  }
  let closing: Promise<void> | undefined;
  return {
    env: {
      OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
      OPENAI_API_KEY: key,
      OPENAI_MODEL: responses ? RESPONSES_MODEL : CHAT_MODEL,
      ...(responses ? {} : { QWEN_AUTH_TYPE: "openai" }),
    },
    expectTurn(marker) {
      if (!marker.trim()) throw new Error("Expected a nonempty turn marker");
      const turn = { marker, seen: false };
      expected = turn;
      return () => turn.seen;
    },
    requests: () => requests,
    waiting: () => pending.size,
    expired: () => expired,
    close() {
      closing ??= new Promise<void>((resolve, reject) => {
        for (const timer of pending) clearTimeout(timer);
        pending.clear();
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
