// Stop the ACP process at a known lifecycle boundary, without racing a fixed delay.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeChannel } from "@agentherd/channel-fake";
import type { AgentProfile } from "@agentherd/protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Herd } from "../../src/herd.ts";
import { Store } from "../../src/store.ts";

const MOCK = new URL("../../../mock-agent/src/index.ts", import.meta.url);
const SDK = new URL(
  "../../../mock-agent/node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js",
  import.meta.url,
);
const DONE = "turns:\n  - - message: Done\n";
const APPROVAL = `
turns:
  - - request_permission:
        toolCall: { id: one, kind: execute, title: Run tests, command: pnpm test }
`;

async function setup(scenario: "approval" | "report" | "background" | "load") {
  const home = mkdtempSync(join(tmpdir(), "agentherd-exit-"));
  const log = join(home, "calls");
  const crash = join(home, "crash");
  const finish = join(home, "finish");
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  function profile(id: string, script: string, controlled = false): AgentProfile {
    const source = `
      import { appendFileSync, existsSync } from "node:fs";
      import { Readable, Writable } from "node:stream";
      import { ndJsonStream } from ${JSON.stringify(SDK.href)};
      import { createMockAgent, parseScript } from ${JSON.stringify(MOCK.href)};
      const script = parseScript(${JSON.stringify(`load_session: true\n${script}`)});
      const log = line => appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(id)} + " " + line + "\\n");
      setTimeout(() => process.exit(97), 20000).unref();
      if (${controlled}) {
        setInterval(() => {
          if (existsSync(${JSON.stringify(crash)})) process.exit(7);
        }, 10).unref();
      }
      const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
      const readable = stream.readable.pipeThrough(new TransformStream({
        async transform(frame, out) {
          if (frame.method === "session/load" && ${controlled && scenario === "load"}) {
            log("lost load");
            process.exit(7);
          }
          if (frame.method === "session/prompt" && ${controlled && scenario === "background"}) {
            log("waiting");
            while (!existsSync(${JSON.stringify(finish)})) await new Promise(r => setTimeout(r, 10));
          }
          out.enqueue(frame);
        }
      }));
      await createMockAgent(script, { log }).connect({ readable, writable: stream.writable }).closed;
    `;
    return {
      id,
      name: id,
      command: [process.execPath, "--input-type=module", "-e", source],
      env: {},
      exporter: null,
    };
  }
  const channel = new FakeChannel("owner");
  const store = Store.open(":memory:");
  const model = "svc/model";
  const next = vi.fn(async () => ({ profileId: "pi", model }));
  const pi = profile("pi", DONE);
  let token = "";
  const herd = new Herd({
    home,
    userHome: home,
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "observe",
    locale: "en",
    profiles: [profile("mock", scenario === "approval" ? APPROVAL : DONE, true), pi],
    agentModels: {
      list: () => [{ ref: model, agents: ["mock", "pi"] }],
      launchFor: () => ({ env: {} }),
      next,
    },
    mcpServer: (value) => {
      token = value;
      return { name: "agentherd", command: "relay", args: [], env: [] };
    },
    store,
  });
  onTestFinished(async () => {
    writeFileSync(finish, "");
    await herd.stop();
    store.close();
    await rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  await herd.start();
  return {
    herd,
    channel,
    store,
    next,
    calls,
    crash: () => writeFileSync(crash, ""),
    resume: () => herd.setProfiles([profile("mock", DONE), pi]),
    progress: async () => {
      await expect.poll(calls).toContain("mock waiting");
      const reply = await herd.mcp(token, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "herd_report", arguments: { state: "progress", summary: "Running tests" } },
      });
      expect(reply?.result).toMatchObject({ content: [{ text: "reported" }] });
      writeFileSync(finish, "");
    },
    home,
  };
}

describe("E2E-AGENT-LIFECYCLE", () => {
  it("does not replace a session or transfer its history if the agent exits during load", async () => {
    const { herd, home, store, calls, resume } = await setup("load");
    const { taskId, turn } = await herd.startTask("mock", home, "Check the build");
    await turn;
    await herd.endTask(taskId, "done");
    await expect(herd.promptTask(taskId, "Continue")).rejects.toThrow(/connection closed/i);
    expect(calls()).toContain("mock lost load");
    expect(calls().some((line) => line.startsWith("pi "))).toBe(false);
    expect(store.auditRows("task.reopened")).toHaveLength(0);
    expect(herd.openTasks()).toHaveLength(0);
    resume();
    await herd.promptTask(taskId, "Try again");
    expect(store.auditRows("task.reopened").at(-1)?.data).toMatchObject({ taskId, loaded: true });
  });

  it("expires a pending permission without replaying work when no tool_call preceded it", async () => {
    const { herd, home, channel, store, crash, calls, next } = await setup("approval");
    const { taskId, turn } = await herd.startTask("mock", home, "Run tests");
    const outcome = turn.catch((error: unknown) => error);
    const card = await channel.waitFor((m) => m.view.kind === "item");
    if (card.view.kind !== "item") throw new Error("expected an approval");
    const { itemId } = card.view;
    crash();
    expect.soft(await outcome).toBeInstanceOf(Error);
    expect.soft(next).not.toHaveBeenCalled();
    expect
      .soft(calls().filter((s) => s.includes(" prompt ")))
      .toEqual([expect.stringMatching(/^mock prompt /)]);
    expect.soft(store.auditRows("task.model-switched")).toEqual([]);
    expect(herd.openTasks()).toEqual([]);
    expect(store.getItem(itemId)?.state).toBe("expired");
    expect(card.view.final).toBeDefined();
    await channel.tap(itemId, "allow");
    expect(store.decisionsFor(itemId)).toEqual([]);
    expect(store.auditRows("report.sent")).toHaveLength(1);
    expect(channel.ofKind("report").map((m) => m.view)).toMatchObject([
      { taskId, result: "failed" },
    ]);
  });

  it("keeps one completed report when the agent exits during delivery and can reopen later", async () => {
    const { herd, home, channel, store, crash, resume } = await setup("report");
    const send = channel.send.bind(channel);
    let sending = false;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    channel.send = async (view, opts) => {
      if (view.kind === "report") {
        sending = true;
        await waiting;
      }
      return send(view, opts);
    };
    const { taskId, turn } = await herd.startTask("mock", home, "Run tests");
    try {
      await expect.poll(() => sending).toBe(true);
      crash();
      await expect.poll(() => store.auditRows("session.exited")).toHaveLength(1);
    } finally {
      release();
    }
    await turn;
    await expect.poll(() => herd.openTasks()).toEqual([]);
    expect(herd.tasks()[0]?.stage).toBe("done");
    expect(store.auditRows("watchdog.alarm")).toEqual([]);
    expect(store.auditRows("report.sent")).toHaveLength(1);
    expect(channel.ofKind("report").map((m) => m.view)).toMatchObject([
      { taskId, result: "done", body: "Done" },
    ]);
    resume();
    await herd.promptTask(taskId, "Continue");
    expect(store.auditRows("task.reopened").at(-1)?.data).toMatchObject({ taskId, loaded: true });
  });

  it("reports a crash after a progress report even when no turn is running", async () => {
    const { herd, home, channel, store, progress, crash } = await setup("background");
    const { taskId, turn } = await herd.startTask("mock", home, "Run tests");
    await progress();
    await turn;
    expect(store.auditRows("task.background")).toHaveLength(1);
    expect(channel.ofKind("report")).toEqual([]);
    crash();
    await expect.poll(() => herd.openTasks()).toEqual([]);
    await expect
      .poll(() => channel.ofKind("report").map((m) => m.view))
      .toMatchObject([{ taskId, result: "failed" }]);
    expect(herd.tasks()[0]?.stage).toBe("failed");
  });
});
