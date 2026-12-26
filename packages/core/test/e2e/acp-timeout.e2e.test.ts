// Real ACP child processes make startup, recovery and shutdown race the same calls as the host.
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeChannel } from "@agentherd/channel-fake";
import type { AgentProfile } from "@agentherd/protocol";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Herd, type HerdOptions } from "../../src/herd.ts";
import { Store } from "../../src/store.ts";

const MOCK = new URL("../../../mock-agent/src/index.ts", import.meta.url);
const SDK = new URL(
  "../../../mock-agent/node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js",
  import.meta.url,
);
const MODEL = "svc/fast";
const RUN = "turns:\n  - - message: Done\n";
const CRASH = "turns:\n  - - crash: 42\n";

function expectTimeout(herd: Herd, stage: string, timeoutMs: number) {
  const task = herd.tasks().at(-1);
  expect(task?.stage).toBe("failed");
  // This audit entry should never contain prompts, paths, account data or diagnostics.
  expect(herd.store.auditRows("task.acp-timeout").map((row) => row.data)).toStrictEqual([
    { taskId: task?.id, stage, timeoutMs },
  ]);
}

async function setup(acpTimeouts: NonNullable<HerdOptions["acpTimeouts"]>) {
  const home = mkdtempSync(join(tmpdir(), "agentherd-acp-timeout-"));
  const log = (id: string) => join(home, `${id}.log`);
  const calls = (id: string) =>
    existsSync(log(id)) ? readFileSync(log(id), "utf8").trim().split("\n") : [];

  // The mock logs "new" when new_mode is present. A replacement can reuse the same
  // session id, so check the calls rather than inferring them from the id.
  function profile(id: string, script = RUN): AgentProfile {
    const source = `
      import { appendFileSync } from "node:fs";
      import { Readable, Writable } from "node:stream";
      import { ndJsonStream } from ${JSON.stringify(SDK.href)};
      import { createMockAgent, parseScript } from ${JSON.stringify(MOCK.href)};
      // Avoid leaving a deliberately silent child behind if the test runner itself exits.
      setTimeout(() => process.exit(2), 20_000).unref();
      const script = parseScript(${JSON.stringify(`new_mode: default\nload_session: true\n${script}`)});
      const log = line => appendFileSync(${JSON.stringify(log(id))}, line + "\\n");
      const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
      await createMockAgent(script, { log }).connect(stream).closed;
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
  const next = vi.fn(async () => ({ profileId: "pi", model: MODEL }));
  const herd = new Herd({
    home,
    userHome: home,
    store,
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    mode: "assist",
    locale: "en",
    profiles: [],
    agentModels: {
      list: () => [{ ref: MODEL, agents: ["mock", "pi"] }],
      launchFor: () => ({ env: {} }),
      next,
    },
    acpTimeouts,
  });
  let stopped: Promise<void> | undefined;
  const stop = () => (stopped ??= herd.stop());
  onTestFinished(async () => {
    await stop();
    store.close();
    await rm(home, { force: true, recursive: true, maxRetries: 5 });
  });
  await herd.start();
  return { home, herd, channel, store, calls, profile, next, stop };
}

describe("E2E-ACP-STARTUP-TIMEOUT", () => {
  it.each([
    { method: "initialize", key: "initialize", ms: 1200 },
    { method: "session/new", key: "newSession", ms: 250 },
    { method: "session/set_config_option", key: "setModel", ms: 250 },
  ])("reports a stalled $method without dispatch or fallback", async ({ method, key, ms }) => {
    const { home, herd, channel, store, calls, profile, next } = await setup({ [key]: ms });
    const agent = profile("mock", `hang_on: ${method}\n${RUN}`);
    if (key === "setModel") agent.ownModels = true;
    herd.setProfiles([agent, profile("pi")]);
    const reason = `ACP ${method} timed out after ${ms} ms`;
    await expect(herd.startTask("mock", home, "Check build", undefined, MODEL)).rejects.toThrow(
      reason,
    );
    if (key !== "initialize") expect(calls("mock")).toContain(`hang ${method}`);
    expect(calls("mock").some((line) => line.startsWith("prompt "))).toBe(false);
    expect(next).not.toHaveBeenCalled();
    expect(calls("pi")).toEqual([]);
    expect(store.auditRows("session.started")).toEqual([]);
    expect(herd.openTasks()).toEqual([]);
    expectTimeout(herd, method, ms);
    expect(channel.ofKind("report").map((m) => m.view)).toMatchObject([
      { result: "failed", body: expect.stringContaining(reason) },
    ]);
  });

  it("does not replay or switch after a stalled load and lets the owner retry", async () => {
    const { home, herd, channel, store, calls, profile } = await setup({ loadSession: 250 });
    // Both profiles can run this task. A normal load refusal could create a replacement.
    const pi = profile("pi");
    herd.setProfiles([profile("mock", `hang_on: session/load\n${RUN}`), pi]);
    const { taskId, turn } = await herd.startTask("mock", home, "Original work");
    await turn;
    // The earlier owner stop must not turn a failed attempt to resume into a "stopped" report.
    await herd.stopTask(taskId);
    const id = store.task(taskId)?.agentSessionId;
    expect(id).toBeDefined();
    const reason = "ACP session/load timed out after 250 ms";
    await expect(herd.promptTask(taskId, "Continue")).rejects.toThrow(reason);
    expect(calls("mock")).toEqual([`new ${id}`, `prompt ${id}`, "hang session/load"]);
    expect(calls("pi")).toEqual([]);
    expect(herd.openTasks()).toEqual([]);
    expect(store.auditRows("task.reopened")).toEqual([]);
    expect(store.auditRows("task.reopen-failed")).toHaveLength(1);
    expectTimeout(herd, "session/load", 250);
    expect(channel.ofKind("report").at(-1)?.view).toMatchObject({
      taskId,
      result: "failed",
      body: expect.stringContaining(reason),
    });

    herd.setProfiles([profile("mock"), pi]);
    await herd.promptTask(taskId, "Try again");
    expect(calls("mock").slice(3)).toEqual([`load ${id}`, `prompt ${id}`]);
    expect(store.auditRows("task.reopened").at(-1)?.data).toMatchObject({ taskId, loaded: true });
  });

  it("lets the owner stop just the pending reopen, without waiting for its deadline", async () => {
    const { home, herd, store, calls, profile } = await setup({ loadSession: 3000 });
    herd.setProfiles([profile("mock", `hang_on: session/load\n${RUN}`)]);
    const { taskId, turn } = await herd.startTask("mock", home, "Check the build");
    await turn;
    await herd.stopTask(taskId);
    const pending = expect(herd.promptTask(taskId, "Continue")).rejects.toThrow(/owner/);
    await expect.poll(() => calls("mock"), { timeout: 2000 }).toContain("hang session/load");
    await herd.stopTask(taskId);
    await pending;
    expect(store.auditRows("task.reopened")).toEqual([]);
    expect(store.auditRows("task.acp-timeout")).toEqual([]);
    expect(calls("mock").filter((line) => line.startsWith("prompt "))).toHaveLength(1);
  });

  it.each(["launch", "first turn"])(
    "reports the fallback agent's timeout after a failed %s",
    async (trigger) => {
      const { home, herd, channel, store, calls, profile, next } = await setup({ newSession: 250 });
      herd.setProfiles([
        trigger === "launch"
          ? { ...profile("mock"), command: [join(home, "missing-agent")] }
          : profile("mock", CRASH),
        profile("pi", `hang_on: session/new\n${RUN}`),
      ]);
      const reason = "ACP session/new timed out after 250 ms";
      await expect(
        herd.startTask("mock", home, "Check build").then(({ turn }) => turn),
      ).rejects.toThrow(reason);
      expect(next).toHaveBeenCalledOnce();
      expect(calls("pi")).toEqual(["hang session/new"]);
      expect(store.auditRows("task.model-switch-failed")).toHaveLength(1);
      expectTimeout(herd, "session/new", 250);
      expect(channel.ofKind("report").at(-1)?.view).toMatchObject({
        body: expect.stringContaining(reason),
      });
      expect(herd.openTasks()).toEqual([]);
    },
  );

  it("stopping during session creation cancels the wait instead of reporting a timeout", async () => {
    const { home, herd, calls, channel, profile, stop, next } = await setup({ newSession: 30_000 });
    herd.setProfiles([profile("mock", `hang_on: session/new\n${RUN}`), profile("pi")]);
    const pending = expect(herd.startTask("mock", home, "Check build")).rejects.toThrow(/stopping/);
    await expect.poll(() => calls("mock"), { timeout: 3000 }).toContain("hang session/new");
    await stop();
    await pending;
    expect(next).not.toHaveBeenCalled();
    expect(herd.store.auditRows("task.acp-timeout")).toEqual([]);
    expect(channel.ofKind("report")).toEqual([]);
    expect(herd.openTasks()).toEqual([]);
  });

  it("stops a fallback handshake before there is a connection to close", async () => {
    const { home, herd, store, calls, profile, stop } = await setup({ initialize: 30_000 });
    herd.setProfiles([profile("mock", CRASH), profile("pi", `hang_on: initialize\n${RUN}`)]);
    const { turn } = await herd.startTask("mock", home, "Check build");
    const failed = expect(turn).rejects.toThrow();
    await expect.poll(() => calls("pi"), { timeout: 3000 }).toContain("hang initialize");
    await stop();
    await failed;
    expect(calls("pi")).toEqual(["hang initialize"]);
    expect(store.auditRows("task.acp-timeout")).toEqual([]);
    expect(store.auditRows("task.model-switch-failed")).toEqual([]);
    expect(herd.openTasks()).toEqual([]);
  });
});
