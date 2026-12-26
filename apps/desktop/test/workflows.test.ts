import type { WorkflowNode, WorkflowPlan } from "@agentherd/host/api";
import { describe, expect, it } from "vitest";
import { devWorkflows } from "../src/renderer/src/dev-workflows.ts";
import {
  changeAgent,
  freshNode,
  graphLayout,
  highlightedStep,
  levels,
  manualOnly,
  planError,
  removeNode,
  reworkSteps,
  setupError,
  unavailableInputs,
  workflowError,
} from "../src/renderer/src/workflows.ts";

function node(id: string, ...needs: string[]): WorkflowNode {
  return {
    id,
    profileId: "codex",
    title: id,
    prompt: "Run tests",
    approval: false,
    retries: 1,
    needs,
  };
}
const nodes = [
  node("review", "backend", "ui"),
  node("backend", "scope"),
  node("scope"),
  node("ui", "scope"),
];
const plan: WorkflowPlan = { goal: "Ship a refund form", concurrency: 2, nodes };
const preview = (empty = false) => devWorkflows(empty, async (value) => structuredClone(value));

describe("workflow editor", () => {
  it("assigns columns by dependencies even in reversed plan order", () => {
    expect(levels(nodes)?.map((layer) => layer.map((n) => n.id))).toEqual([
      ["scope"],
      ["backend", "ui"],
      ["review"],
    ]);
    const layout = graphLayout(nodes);
    expect(layout.edges).toHaveLength(4);
    expect(
      layout.positions.every(
        (p) =>
          p.x >= 0 &&
          p.y >= 0 &&
          p.x + layout.width <= layout.canvasWidth &&
          p.y + layout.height <= layout.canvasHeight,
      ),
    ).toBe(true);
    for (const edge of layout.edges) {
      const from = layout.positions.find((p) => p.id === edge.src);
      const to = layout.positions.find((p) => p.id === edge.dst);
      expect(from && to && from.x < to.x).toBe(true);
    }
  });
  it("routes skip edges away from intermediate cards and handles an isolated node", () => {
    const layout = graphLayout([node("a"), node("b", "a"), node("c", "a", "b")]);
    expect(layout.edges.find((e) => e.src === "a" && e.dst === "c")?.d).toContain("V20");
    const single = graphLayout([node("one")]);
    expect(single.positions).toHaveLength(1);
    expect(single.canvasWidth).toBeGreaterThan(single.width);
  });
  it("excludes the selected node and descendants and cleans references after removal", () => {
    expect([...unavailableInputs(nodes, "scope")].sort()).toEqual([
      "backend",
      "review",
      "scope",
      "ui",
    ]);
    expect(unavailableInputs(nodes, "backend").has("ui")).toBe(false);
    expect(removeNode(nodes, "ui").find((n) => n.id === "review")?.needs).toEqual(["backend"]);
    expect(freshNode([node("step-2")], "pi").id).toBe("step-3");
    expect(levels([node("a", "b"), node("b", "a")])).toBeUndefined();
    expect(levels([node("a", "unknown")])).toBeUndefined();
  });
  it("discards model generated prompts, model names, upstream data and retries on explicit accounts", () => {
    for (const profile of ["qwen", "omp", "zcode"]) {
      const previous = { ...node("b", "a"), model: "old" };
      const next = changeAgent(previous, profile);
      expect(manualOnly(profile)).toBe(true);
      expect(next).toMatchObject({ profileId: profile, prompt: "", retries: 0, needs: [] });
      expect(next).not.toHaveProperty("model");
      expect(previous.prompt).toBe("Run tests");
      expect(planError({ ...plan, nodes: [next] }, [profile])).toBeDefined();
      expect(
        planError({ ...plan, nodes: [{ ...next, prompt: "Use my own text" }] }, [profile]),
      ).toBeUndefined();
    }
  });
  it("prevents review with a missing agent or invalid workspace and keeps diagnostics private", () => {
    expect(setupError(plan.goal, undefined)).toBeUndefined();
    expect(setupError(plan.goal, "C:/repo")).toBeUndefined();
    expect(setupError(plan.goal, "relative")).toBeDefined();
    expect(setupError("  ", undefined)).toBeDefined();
    expect(planError(plan, ["codex"])).toBeUndefined();
    expect(planError(plan, ["pi"])).toBeDefined();
    expect(workflowError(new Error("private-user-text"))).not.toContain("private-user-text");
    expect(workflowError(new Error("Workflow planning timed out"))).toContain("超时");
  });
});

describe("workflow browser preview", () => {
  it("lists the affected branch and its joins and prevents rework on unsettled workflows", async () => {
    const host = preview();
    const [run, conflict] = await host.workflows();
    if (!run || !conflict) throw new Error("Expected preview workflows");
    expect(reworkSteps(run, "implementation").map((n) => n.id)).toEqual([
      "implementation",
      "verify",
      "review",
    ]);
    expect(reworkSteps(run, "review")).toEqual([]);
    expect(reworkSteps(conflict, "scope")).toEqual([]);
    for (const status of ["running", "cancelled"] as const)
      expect(reworkSteps({ ...run, status }, "scope")).toEqual([]);
    for (const status of ["running", "interrupted", "conflict"] as const) {
      const changed = structuredClone(run);
      const other = changed.nodes[2];
      if (!other) throw new Error("Missing sibling");
      other.status = status;
      expect(reworkSteps(changed, "implementation")).toEqual([]);
    }
    const repaired = await host.workflowAction(run.id, run.revision, {
      type: "rework",
      nodeId: "implementation",
      prompt: "Fix the regression",
    });
    expect(repaired.nodes[1]).toMatchObject({
      status: "running",
      prompt: "Fix the regression",
      attempts: 2,
    });
    expect(repaired.nodes[2]).toEqual(run.nodes[2]);
    expect(repaired.nodes[3]).toMatchObject({ status: "pending" });
    expect(repaired.nodes[3]).not.toHaveProperty("approved");
  });
  it("keeps rework queued while paused and rejects an empty instruction", async () => {
    const host = preview();
    const [run] = await host.workflows();
    if (!run) throw new Error("Missing workflow");
    const paused = await host.workflowAction(run.id, run.revision, { type: "pause" });
    await expect(
      host.workflowAction(run.id, paused.revision, {
        type: "rework",
        nodeId: "scope",
        prompt: "  ",
      }),
    ).rejects.toThrow();
    const reset = await host.workflowAction(run.id, paused.revision, {
      type: "rework",
      nodeId: "scope",
      prompt: "Redo",
    });
    expect(reset.status).toBe("paused");
    expect(reset.nodes.every((n) => n.status === "pending" && !n.output && !n.taskId)).toBe(true);
  });
  it("keeps an editable draft separate until an owner starts the run", async () => {
    const host = preview(true);
    const proposal = await host.planWorkflow({
      goal: plan.goal,
      profiles: ["pi", "codex"],
      concurrency: 2,
    });
    expect(proposal.nodes.map((n) => n.profileId)).toContain("codex");
    expect(await host.workflows()).toEqual([]);
    const run = await host.startWorkflow(proposal);
    expect(highlightedStep(run)?.status).toBe("running");
    const paused = await host.workflowAction(run.id, run.revision, { type: "pause" });
    expect(paused.status).toBe("paused");
    await expect(host.workflowAction(run.id, run.revision, { type: "cancel" })).rejects.toThrow();
    const cancelled = await host.workflowAction(run.id, paused.revision, { type: "cancel" });
    expect(cancelled.status).toBe("cancelled");
  });
  it("highlights conflicts, supports an explicit retry with a revised prompt and keeps approvals separate", async () => {
    const host = preview();
    const [gate, conflict] = await host.workflows();
    if (!gate || !conflict) throw new Error("Expected preview workflows");
    expect(highlightedStep(gate)?.status).toBe("waiting");
    expect(highlightedStep(conflict)?.status).toBe("conflict");
    const rejected = await host.workflowAction(gate.id, gate.revision, {
      type: "reject",
      nodeId: "verify",
    });
    expect(highlightedStep(rejected)?.status).toBe("failed");
    const result = await host.workflowAction(gate.id, rejected.revision, {
      type: "retry",
      nodeId: "verify",
      prompt: "New instruction",
    });
    expect(highlightedStep(result)).toMatchObject({ status: "waiting", prompt: "New instruction" });
    const accepted = await host.workflowAction(result.id, result.revision, {
      type: "approve",
      nodeId: "verify",
    });
    expect(highlightedStep(accepted)?.status).toBe("running");
  });
});
