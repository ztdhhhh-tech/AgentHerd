import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import type { Completer, WorkflowDraft, WorkflowPlan } from "@agentherd/core";
import * as models from "@agentherd/herder";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Host } from "../src/host.ts";
import { connectHost, serveApi, socketPath } from "../src/server.ts";

const draft: WorkflowDraft = {
  goal: "Review a temporary sample",
  concurrency: 1,
  profiles: ["worker"],
};
const node = {
  id: "inspect",
  title: "Inspect",
  profileId: "worker",
  prompt: "Inspect a synthetic sample.",
  needs: [],
  approval: true,
};
const plan: WorkflowPlan = { goal: draft.goal, concurrency: 1, nodes: [{ ...node, retries: 0 }] };

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "wf-"));
  const home = join(root, "home");
  const file = join(root, "script.yaml");
  const bin = fileURLToPath(new URL("../../mock-agent/bin/mock-agent.ts", import.meta.url));
  writeFileSync(file, "turns:\n  - - message: complete\n    - end_turn: end_turn\n");
  const host = new Host({
    home,
    userHome: home,
    secrets: { get: () => undefined, set() {}, delete() {} },
    env: { SAMPLE_KEY: "private-credential-5" },
    profiles: () =>
      ["worker", "qwen", "other"].map((id) => ({
        id,
        name: id,
        command: [process.execPath, bin, "--script", file],
        env: { SAMPLE_TOKEN: "test-profile-value" },
        ownModels: id !== "other",
        exporter: null,
      })),
    createChannel: () => new FakeChannel(),
  });
  onTestFinished(async () => {
    vi.restoreAllMocks();
    await host.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await host.start();
  return { host, home, root };
}

describe("workflow management", () => {
  it("keeps a proposal separate from approval and execution on the owner API", async () => {
    const { host, home } = await setup();
    const complete = vi.fn<Completer>().mockResolvedValue(JSON.stringify({ nodes: [node] }));
    const configured = vi
      .spyOn(models, "memoryModels")
      .mockReturnValue([{ ref: "test/herder", complete }]);
    const path = socketPath(home);
    const server = await serveApi(host, path);
    try {
      const client = await connectHost(path);
      try {
        const api = client.host;
        const proposed = await api.planWorkflow(draft);
        expect(proposed).toEqual(plan);
        expect(complete).toHaveBeenCalledTimes(1);
        expect(configured.mock.calls[0]?.[2]).toBeUndefined();
        expect(await api.workflows()).toEqual([]);
        expect((await api.tasks()).tasks).toEqual([]);
        const created = await api.startWorkflow(proposed);
        await expect.poll(async () => (await api.workflows())[0]?.status).toBe("waiting");
        const waiting = (await api.workflows())[0];
        if (!waiting) throw new Error("Missing run");
        expect(waiting.id).toBe(created.id);
        expect((await api.tasks()).tasks).toHaveLength(0);
        await expect(
          api.workflowAction(created.id, waiting.revision + 100, {
            type: "approve",
            nodeId: node.id,
          }),
        ).rejects.toThrow();
        expect((await api.tasks()).tasks).toHaveLength(0);
        await api.workflowAction(created.id, waiting.revision, {
          type: "approve",
          nodeId: node.id,
        });
        await expect
          .poll(async () => (await api.workflows())[0]?.status, { timeout: 15000 })
          .toBe("succeeded");
        const done = (await api.workflows())[0];
        expect(done?.nodes[0]?.taskId).toBe((await api.tasks()).tasks[0]?.id);
        expect(done?.nodes[0]?.output).toContain("complete");
        expect(complete).toHaveBeenCalledTimes(1);
      } finally {
        client.close();
      }
    } finally {
      await server.close();
    }
  }, 30000);

  it("rejects private data, direct-owner accounts in drafts, and unauthorized models", async () => {
    const { host, home } = await setup();
    await expect(host.planWorkflow(draft)).rejects.toThrow("Workflow planner is unavailable");
    const complete = vi.fn<Completer>();
    vi.spyOn(models, "memoryModels").mockReturnValue([{ ref: "test/herder", complete }]);
    for (const bad of [
      { ...draft, goal: "private-credential-5" },
      { ...draft, goal: "test-profile-value" },
      { ...draft, profiles: ["absent"] },
      { ...draft, profiles: ["qwen"] },
      { ...draft, project: home },
    ]) {
      await expect(host.planWorkflow(bad)).rejects.toThrow();
    }
    expect(complete).not.toHaveBeenCalled();
    expect(() => host.startWorkflow({ ...plan, goal: "private-credential-5" })).toThrow(
      "Workflow contains sensitive data",
    );
    expect(() =>
      host.startWorkflow({
        ...plan,
        nodes: [{ ...node, retries: 0, profileId: "other", model: "not-configured" }],
      }),
    ).toThrow("Workflow model is unavailable");
    expect(host.workflows()).toEqual([]);
  });

  it("never forwards a failed proposal to another provider or exposes provider text", async () => {
    const { host } = await setup();
    const fallback = vi.fn<Completer>().mockResolvedValue(JSON.stringify({ nodes: [node] }));
    const complete = vi
      .fn<Completer>()
      .mockRejectedValueOnce(new Error("private provider response"))
      .mockResolvedValueOnce(
        JSON.stringify({ nodes: [{ ...node, prompt: "test-profile-value" }] }),
      );
    vi.spyOn(models, "memoryModels").mockReturnValue([
      { ref: "test/herder", complete },
      { ref: "other/provider", complete: fallback },
    ]);
    await expect(host.planWorkflow(draft)).rejects.toThrow(/^Workflow planning failed$/);
    await expect(host.planWorkflow(draft)).rejects.toThrow(/^Invalid workflow proposal$/);
    expect(fallback).not.toHaveBeenCalled();
    expect(host.workflows()).toEqual([]);
  });

  it("keeps a missing project paused while allowing cancellation", async () => {
    const { host, root } = await setup();
    const project = join(root, "chosen");
    mkdirSync(project);
    host.startWorkflow({ ...plan, project });
    await expect.poll(() => host.workflows()[0]?.status).toBe("waiting");
    const run = host.workflows()[0];
    if (!run) throw new Error("Missing run");
    rmSync(project, { recursive: true });
    expect(() =>
      host.workflowAction(run.id, run.revision, { type: "approve", nodeId: node.id }),
    ).toThrow("Invalid workflow project");
    expect(host.workflowAction(run.id, run.revision, { type: "cancel" }).status).toBe("cancelled");
    expect(host.tasks().tasks).toHaveLength(0);
  });

  it("bounds concurrent plans and stops waiting when the host closes", async () => {
    const { host } = await setup();
    const complete = vi.fn<Completer>(() => new Promise(() => {}));
    vi.spyOn(models, "memoryModels").mockReturnValue([{ ref: "test/herder", complete }]);
    const planning = expect(host.planWorkflow(draft)).rejects.toThrow("Workflow planning failed");
    await expect(host.planWorkflow(draft)).rejects.toThrow("Workflow planner is busy");
    await host.reconnect();
    await planning;
    expect(complete.mock.calls[0]?.[2].aborted).toBe(true);
  });
});
