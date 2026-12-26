// Each recording runs as one real ACP conversation with an in-memory task store.
import { fork } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Store } from "../../packages/core/src/store.ts";
import { redact } from "../../packages/rules/src/redact.ts";
import { workerEnv } from "../acp-compat/worker.ts";
import { isEntry } from "../entry.ts";
import { EvaluationError, type Observation, type ToolCall } from "./types.ts";

type Job = { recording: Observation[]; prompts: string[] };
type Reply = { observations: Observation[] } | { code: "replay-failed" | "replay-mismatch" };

function check(ok: unknown): asserts ok {
  if (!ok) throw new EvaluationError("replay-mismatch");
}

// The transcript keeps the title and status. Store the synthetic arguments positionally
// so no executable command, raw input or credential-like field name is needed.
function title(call: ToolCall): string {
  return JSON.stringify(
    call.name === "lookup" ? ["lookup", call.args.key] : ["add", call.args.a, call.args.b],
  );
}

function tool(text: string): ToolCall {
  const parts: unknown = JSON.parse(text);
  check(Array.isArray(parts));
  const [name, a, b] = parts;
  if (name === "lookup") {
    check(parts.length === 2 && typeof a === "string");
    return { name, args: { key: a } };
  }
  check(name === "add" && parts.length === 3 && Number.isSafeInteger(a) && Number.isSafeInteger(b));
  return { name, args: { a, b } };
}

function observe(store: Store, id: string, job: Job): Observation[] {
  const spans = store.traces.list(id);
  const turns = spans.filter((s) => s.kind === "turn" && !s.parentId);
  check(!store.traces.truncated(id) && turns.length === job.prompts.length);
  const startup = spans.find((s) => s.kind === "startup" && !s.parentId);
  check(startup && spans.every((s) => s.status === "ok"));
  for (const phase of ["initialize", "newSession"]) {
    check(spans.some((s) => s.parentId === startup.id && s.kind === phase));
  }
  const entries = store.transcript(id);
  let index = 0;
  const observed = turns.map((turn, i) => {
    const next = entries[index++];
    const expected = job.recording[i];
    check(next?.role === "prompt" && next.text === job.prompts[i] && expected);
    const prompt = spans.find((s) => s.parentId === turn.id && s.kind === "prompt");
    check(prompt && spans.some((s) => s.kind === "firstOutput" && s.parentId === prompt.id));
    const calls = spans.filter((s) => s.parentId === prompt.id && s.kind === "tool");
    check(calls.length === expected.tools.length);
    const tools = calls.map((span, j) => {
      const entry = entries[index++];
      const recorded = expected.tools[j];
      check(entry?.role === "tool" && entry.status === "completed" && recorded);
      check(
        entry.text === title(recorded) &&
          span.tool === (recorded.name === "lookup" ? "read" : "other"),
      );
      return tool(entry.text);
    });
    const answer = entries[index++];
    check(answer?.role === "agent" && answer.text === expected.text.trim());
    return { text: answer.text, tools };
  });
  check(index === entries.length);
  return observed;
}

async function run(job: Job): Promise<Observation[]> {
  const { Herd } = await import("../../packages/core/src/herd.ts");
  const { Store } = await import("../../packages/core/src/store.ts");
  const { FakeChannel } = await import("../../packages/channel-fake/src/index.ts");
  const home = process.cwd();
  const script = join(home, "replay.yaml");
  const bin = fileURLToPath(
    new URL("../../packages/mock-agent/bin/mock-agent.ts", import.meta.url),
  );
  const turns = job.recording.map(({ text, tools }, i) => [
    ...tools.map((call, j) => ({
      tool_call: {
        id: `t${i}-${j}`,
        kind: call.name === "lookup" ? "read" : "other",
        title: title(call),
        status: "completed",
      },
    })),
    { message: text },
  ]);
  writeFileSync(script, JSON.stringify({ turns }), { flag: "wx", mode: 0o600 });
  const store = Store.open(":memory:");
  const herd = new Herd({
    home,
    userHome: home,
    store,
    taskCopies: false,
    closeStaleTasks: false,
    channel: new FakeChannel("owner"),
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "observe",
    locale: "en",
    // A summary would consume a recorded follow-up as an extra prompt.
    reportMaxWords: 2000,
    profiles: [
      {
        id: "mock",
        name: "Replay",
        command: [process.execPath, bin, "--script", script],
        env: {},
        exporter: null,
      },
    ],
  });
  try {
    await herd.start();
    const [first, ...rest] = job.prompts;
    check(first);
    const { taskId, turn } = await herd.startTask("mock", home, first);
    check((await turn).stopReason === "end_turn");
    for (const prompt of rest)
      check((await herd.promptTask(taskId, prompt)).stopReason === "end_turn");
    return observe(store, taskId, job);
  } finally {
    try {
      await herd.stop();
    } finally {
      store.close();
    }
  }
}

if (isEntry(process.argv[1], import.meta.url) && process.send) {
  process.on("disconnect", () => process.exit(1));
  process.once("message", async (job: Job) => {
    let reply: Reply;
    try {
      reply = { observations: await run(job) };
    } catch (error) {
      reply = { code: error instanceof EvaluationError ? "replay-mismatch" : "replay-failed" };
    }
    process.send?.(reply, (error) => process.exit(error ? 1 : 0));
  });
}

// The ACP supervisor inherits its parent's environment. Fork before opening the Herd
// so secrets from live evaluation cannot reach the agent or its supervisor.
function execute(home: string, job: Job, signal: AbortSignal): Promise<Observation[]> {
  return new Promise((resolve, reject) => {
    const child = fork(fileURLToPath(import.meta.url), [], {
      cwd: home,
      env: workerEnv(home),
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    let reply: Reply | undefined;
    // Closing the worker's IPC also ends the ACP supervisor's owned process tree.
    const stop = () => {
      child.kill("SIGKILL");
    };
    signal.addEventListener("abort", stop, { once: true });
    child.once("message", (message: Reply) => {
      reply = message;
    });
    child.once("error", stop);
    child.once("close", (code) => {
      signal.removeEventListener("abort", stop);
      if (signal.aborted) return reject(new EvaluationError("timeout"));
      if (code !== 0 || !reply) return reject(new EvaluationError("replay-failed"));
      if ("code" in reply) return reject(new EvaluationError(reply.code));
      resolve(reply.observations);
    });
    child.send(job, (error) => {
      if (error) stop();
    });
  });
}

export async function replay(
  recording: Observation[],
  prompts: string[],
  signal: AbortSignal,
): Promise<Observation[]> {
  if (signal.aborted) throw new EvaluationError("timeout");
  check(recording.length > 0 && recording.length <= 8 && recording.length === prompts.length);
  const secrets = Object.fromEntries(
    Object.entries(process.env).filter(
      (e): e is [string, string] =>
        typeof e[1] === "string" && /key|token|secret|password/i.test(e[0]),
    ),
  );
  const ensureSafe = (value: string, max: number) => {
    check(value.trim().length && value.length <= max && !value.includes("\0"));
    if (redact(value, secrets) !== value) throw new EvaluationError("sensitive-data");
  };
  for (const prompt of prompts) ensureSafe(prompt, 2000);
  for (const { text, tools } of recording) {
    ensureSafe(text, 2000);
    check(tools.length <= 8);
    for (const call of tools) {
      if (call.name === "lookup") ensureSafe(call.args.key, 80);
      else
        check(
          call.name === "add" &&
            Number.isSafeInteger(call.args.a) &&
            Number.isSafeInteger(call.args.b) &&
            Number.isSafeInteger(call.args.a + call.args.b),
        );
    }
  }
  try {
    const home = mkdtempSync(join(tmpdir(), "agentherd-eval-"));
    try {
      return await execute(home, { recording, prompts }, signal);
    } finally {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  } catch (error) {
    if (error instanceof EvaluationError) throw error;
    throw new EvaluationError("replay-failed");
  }
}
