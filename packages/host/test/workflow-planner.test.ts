import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Completer, WorkflowDraft } from "@agentherd/core";
import { redact } from "@agentherd/rules";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { proposeWorkflow, WORKFLOW_PLAN_TIMEOUT_MS } from "../src/workflow-planner.ts";

const draft: WorkflowDraft = {
  goal: "Review a synthetic change",
  profiles: ["codex", "pi"],
  concurrency: 2,
  project: join(tmpdir(), "private-project"),
};
const node = {
  id: "inspect",
  title: "Inspect",
  profileId: "pi",
  needs: [],
  approval: true,
  prompt: 'Review the "before:after" sample.',
};
const valid = JSON.stringify({ nodes: [node] });
const clean = (text: string) => redact(text, { SERVICE_TOKEN: "private-marker-1" });

describe("LLM workflow proposals", () => {
  it("keeps the local scope and sends only goal, eligible IDs and project presence", async () => {
    const complete = vi.fn<Completer>().mockResolvedValue(valid);
    const result = await proposeWorkflow(draft, complete, clean);
    expect(result).toEqual({
      goal: draft.goal,
      concurrency: 2,
      project: draft.project,
      nodes: [{ ...node, retries: 0 }],
    });
    const call = complete.mock.calls[0];
    if (!call) throw new Error("No planner request");
    expect(JSON.parse(call[1])).toEqual({
      goal: draft.goal,
      profiles: draft.profiles,
      projectSelected: true,
    });
    expect(JSON.stringify(call)).not.toContain("private-project");
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed, ambiguous, sensitive or overprivileged model output", async () => {
    for (const response of [
      "invalid private response",
      `${valid} commentary`,
      "[]",
      "null",
      '{"nodes":[]}',
      valid.replace('"approval":true', '"approval":true,"approval":false'),
      valid.replace('"id":', '"\\u0069d":"override","id":'),
      JSON.stringify({ nodes: [node], project: "/tmp" }),
      JSON.stringify({ nodes: [node], concurrency: 1 }),
      JSON.stringify({ nodes: [node, node] }),
      ...[
        { profileId: "qwen" },
        { profileId: "unselected" },
        { model: "another-account" },
        { retries: 0 },
        { approval: 1 },
        { needs: ["inspect"] },
        { needs: ["unknown"] },
        { prompt: "private-marker-1" },
        { command: "example" },
        { allowed: ["push"] },
        { approval: undefined },
      ].map((extra) => JSON.stringify({ nodes: [{ ...node, ...extra }] })),
    ]) {
      await expect(proposeWorkflow(draft, async () => response, clean)).rejects.toThrow(
        /^Invalid workflow proposal$/,
      );
    }
  });

  it("does not send private or direct-owner account requests to the model", async () => {
    const complete = vi.fn<Completer>();
    for (const d of [
      { ...draft, goal: "private-marker-1" },
      { ...draft, profiles: ["qwen"] },
    ]) {
      await expect(proposeWorkflow(d, complete, clean)).rejects.toThrow();
    }
    expect(complete).not.toHaveBeenCalled();
  });

  it("cancels an unresponsive provider and rejects late answers without quoting diagnostics", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const complete = vi.fn<Completer>(() => new Promise(() => {}));
    const result = expect(proposeWorkflow(draft, complete, clean)).rejects.toThrow(
      "Workflow planning timed out",
    );
    await vi.advanceTimersByTimeAsync(WORKFLOW_PLAN_TIMEOUT_MS);
    await result;
    expect(complete.mock.calls[0]?.[2].aborted).toBe(true);
    const abort = new AbortController();
    const cancelled = proposeWorkflow(draft, complete, clean, abort.signal);
    abort.abort();
    await expect(cancelled).rejects.toThrow(/^Workflow planning failed$/);
    await expect(
      proposeWorkflow(
        draft,
        async () => {
          throw new Error("private provider diagnostic");
        },
        clean,
      ),
    ).rejects.toThrow(/^Workflow planning failed$/);
    expect(vi.getTimerCount()).toBe(0);
  });
});
