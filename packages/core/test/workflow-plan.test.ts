import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redact } from "@agentherd/rules";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  validateWorkflowDraft,
  validateWorkflowPlan,
  validateWorkflowProject,
} from "../src/workflow-plan.ts";
import type { WorkflowNode, WorkflowPlan } from "../src/workflow-types.ts";

const profiles = ["pi", "codex", "qwen", "zcode", "omp"];
const sanitize = (s: string) => redact(s, { TEST_API_KEY: "private-marker-7" });
const check = (value: unknown) => validateWorkflowPlan(value, profiles, sanitize);

function task(id: string, needs: string[] = []): WorkflowNode {
  return {
    id,
    needs,
    profileId: "pi",
    title: "Inspect",
    prompt: "Read the project",
    retries: 0,
    approval: false,
  };
}
function plan(...nodes: WorkflowNode[]): WorkflowPlan {
  return { goal: "Compare approaches", concurrency: 2, nodes };
}

describe("workflow plan validation", () => {
  it("accepts out-of-order diamonds, preserves the text and copies every array", () => {
    const input = plan(
      task("check", ["a", "b"]),
      task("a", ["base"]),
      task("b", ["base"]),
      task("base"),
    );
    const checked = check(input);
    expect(checked).toEqual(input);
    input.nodes[0]?.needs.push("later");
    input.nodes.push(task("new"));
    expect(checked.nodes[0]?.needs).toEqual(["a", "b"]);
    expect(checked.nodes).toHaveLength(4);
  });

  it("rejects cycles in disconnected components and missing, self or repeated dependencies", () => {
    for (const nodes of [
      [task("a"), task("b", ["c"]), task("c", ["d"]), task("d", ["b"])],
      [task("a", ["b"])],
      [task("a", ["a"])],
      [task("a"), task("b", ["a", "a"])],
      [task("a"), task("a")],
    ])
      expect(() => check(plan(...nodes))).toThrow();
  });

  it("bounds plan fields and rejects unrecognized capabilities before dispatch", () => {
    const node = task("work");
    const one = plan(node);
    const max = Array.from({ length: 16 }, (_, i) => task(`step-${i}`));
    expect(check(plan(...max)).nodes).toHaveLength(16);
    for (const value of [
      null,
      {},
      plan(),
      plan(...max, task("overflow")),
      { ...one, project: "../outside" },
      { ...one, model: "hidden" },
      { ...one, allowed: ["push"] },
      { ...one, goal: " " },
      { ...one, goal: "x".repeat(2001) },
      ...[0, 1.5, 5, NaN, "2"].map((concurrency) => ({ ...one, concurrency })),
      ...[
        { title: "x".repeat(101) },
        { id: "-bad" },
        { id: "Bad ID" },
        { id: "a".repeat(41) },
        { title: "two\nlines" },
        { prompt: "q".repeat(4001) },
        { needs: null },
        { needs: [7] },
        { approval: "yes" },
        { retries: -1 },
        { retries: 3 },
        { retries: 1.5 },
        { agent: "external" },
        { profileId: "offline" },
        { model: "" },
        { approval: undefined },
        { cwd: tmpdir() },
        { env: {} },
        { status: "succeeded" },
        { allowed: ["push"] },
        { command: ["echo"] },
      ].map((changes) => ({ ...one, nodes: [{ ...node, ...changes }] })),
    ])
      expect(() => check(value)).toThrow();
  });

  it("permits exact one-use owner prompts only for profiles that require a direct request", () => {
    for (const profileId of ["qwen", "zcode", "omp"]) {
      const owner = { ...task("owner"), profileId, prompt: "  Fix this\n\n先保留草稿。  " };
      expect(check(plan(owner)).nodes[0]?.prompt).toBe(owner.prompt);
      expect(() => check(plan({ ...owner, retries: 1 }))).toThrow("direct owner request");
      expect(() => check(plan(task("before"), { ...owner, needs: ["before"] }))).toThrow(
        "direct owner request",
      );
      expect(() =>
        validateWorkflowDraft(
          { goal: "draft", profiles: ["pi", profileId], concurrency: 1 },
          profiles,
          sanitize,
        ),
      ).toThrow("direct owner request");
    }
  });

  it("will not silently change an owner request or expose sensitive fields", () => {
    const node = task("work");
    for (const field of ["title", "prompt", "model", "profileId", "id"]) {
      expect(() => check(plan({ ...node, [field]: "private-marker-7" }))).toThrow(
        "Workflow contains sensitive data",
      );
    }
    const draft = { goal: "draft", concurrency: 1, profiles: ["pi"] };
    expect(validateWorkflowDraft(draft, profiles, sanitize)).toEqual(draft);
    for (const change of [
      { goal: "private-marker-7" },
      { profiles: [] },
      { profiles: ["pi", "pi"] },
      { profiles: ["unknown"] },
      { models: [] },
    ]) {
      expect(() => validateWorkflowDraft({ ...draft, ...change }, profiles, sanitize)).toThrow();
    }
  });

  it("pins physical directories and rejects data folders, aliases and ancestors", () => {
    const root = mkdtempSync(join(tmpdir(), "ah-wf-plan-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const home = join(root, "state");
    const child = join(home, "private");
    const backup = join(root, "state.old-test");
    const folder = join(root, "project");
    for (const f of [child, backup, folder]) mkdirSync(f, { recursive: true });
    const alias = join(root, "link");
    symlinkSync(child, alias, process.platform === "win32" ? "junction" : "dir");
    const file = join(root, "file");
    writeFileSync(file, "");
    expect(validateWorkflowProject(folder, home)).toBe(realpathSync.native(folder));
    for (const invalid of [
      home,
      root,
      child,
      alias,
      backup,
      file,
      "relative",
      join(root, "missing"),
    ]) {
      expect(() => validateWorkflowProject(invalid, home)).toThrow("Invalid workflow project");
    }
  });
});
