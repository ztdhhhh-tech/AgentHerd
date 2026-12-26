// Real ACP agents and a file-backed store. Sessions never touch an owner's working tree.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import { describe, expect, it, onTestFinished } from "vitest";
import { Herd } from "../../src/herd.ts";
import { Store } from "../../src/store.ts";
import type { WorkflowNode, WorkflowRun } from "../../src/workflow-types.ts";

const bin = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
const held = `turns:
  - - request_permission:
        toolCall: {id: probe, kind: execute, title: "Run tests", command: "pnpm test"}
        expect: allow
    - message: "checks completed"
`;
const echo = "turns:\n  - - echo_prompt: {}\n";
function reply(text: string) {
  return JSON.stringify({ turns: [[{ message: text }]] });
}
function step(id: string, needs: string[] = [], approval = false): WorkflowNode {
  return {
    id,
    needs,
    approval,
    title: id,
    profileId: id,
    retries: 0,
    prompt: `Please handle ${id}.`,
  };
}

async function launched(scripts: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "agentherd-dag-"));
  const home = join(dir, "home");
  mkdirSync(home);
  function script(id: string, body: string) {
    writeFileSync(join(dir, `${id}.yaml`), body);
  }
  for (const [id, text] of Object.entries(scripts)) script(id, text);
  let close = async () => {};
  onTestFinished(async () => {
    await close();
    await rm(dir, { recursive: true, force: true, maxRetries: 6 });
  });
  async function open() {
    await close();
    const channel = new FakeChannel("owner");
    const secrets = { MODEL_KEY: "private-canary-test" };
    const store = Store.open(join(home, "herd.db"), { secrets });
    const herd = new Herd({
      home,
      userHome: dir,
      mode: "observe",
      locale: "en",
      store,
      secrets,
      channel,
      binding: { channelId: "fake", ownerId: "owner", data: {} },
      profiles: Object.keys(scripts).map((id) => ({
        id,
        name: id,
        command: [process.execPath, bin, "--script", join(dir, `${id}.yaml`)],
        env: {},
        exporter: null,
      })),
    });
    close = async () => {
      await herd.stop();
      store.close();
    };
    await herd.start();
    const engine = herd.workflows;
    const read = () => {
      const latest = engine.list()[0];
      if (!latest) throw new Error("No workflow");
      return latest;
    };
    const until = async (ready: (r: WorkflowRun) => boolean) => {
      const deadline = Date.now() + 18000;
      while (Date.now() < deadline) {
        const r = read();
        if (ready(r)) return r;
        await delay(15);
      }
      throw new Error(
        `Expected workflow transition, got ${read()
          .nodes.map((n) => n.status)
          .join(", ")}`,
      );
    };
    return { engine, store, until, read, restart: open, script, channel };
  }
  return open();
}

describe("E2E-WORKFLOW", () => {
  it("holds a fan-in until owner confirmation and passes only direct, redacted results", async () => {
    const { engine, store, until, restart } = await launched({
      plan: reply("scope-only"),
      client: reply("form private-canary-test"),
      api: reply("API schema"),
      review: echo,
    });
    engine.start({
      goal: "Review a change",
      concurrency: 2,
      nodes: [
        step("plan"),
        step("api", ["plan"]),
        step("client", ["plan"]),
        step("review", ["client", "api"], true),
      ],
    });
    const gate = await until((r) => r.status === "waiting");
    expect(gate.nodes.map((n) => n.status)).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
      "waiting",
    ]);
    expect(store.tasks()).toHaveLength(3);
    expect(JSON.stringify(gate)).not.toContain("private-canary-test");
    const next = await restart();
    const restored = next.read();
    expect(restored).toEqual(gate);
    next.engine.act(restored.id, restored.revision, { type: "approve", nodeId: "review" });
    const done = await next.until((r) => r.status === "succeeded");
    expect(done.nodes.map((n) => n.attempts)).toEqual([1, 1, 1, 1]);
    expect(new Set(done.nodes.map((n) => n.taskId)).size).toBe(4);
    const final = done.nodes.at(-1)?.taskId;
    if (!final) throw new Error("Missing review task");
    const prompt = next.store.prompts(final)[0]?.text ?? "";
    expect(prompt).not.toContain("scope-only");
    expect(prompt).not.toContain("private-canary-test");
    expect(prompt).toContain("form «redacted»");
    expect(prompt).toContain("API schema");
    expect(done.summary).toContain("4/4");
    expect(next.store.tasks()).toHaveLength(4);
    expect(next.store.traces.list(final).some((s) => s.kind === "turn" && s.status === "ok")).toBe(
      true,
    );
  }, 40000);
  it("never repeats a turn interrupted during permission review, even after resuming", async () => {
    const first = await launched({ plan: reply("A"), test: held, report: reply("B") });
    first.engine.start({
      goal: "Test changes",
      concurrency: 1,
      nodes: [step("plan"), step("test", ["plan"]), step("report", ["test"])],
    });
    const active = await first.until(
      (r) => r.nodes[1]?.status === "running" && first.store.openItems().length === 1,
    );
    const restarted = await first.restart();
    const paused = restarted.read();
    expect(paused.status).toBe("paused");
    expect(paused.nodes.map((n) => n.status)).toEqual(["succeeded", "interrupted", "blocked"]);
    expect(restarted.store.openItems()).toHaveLength(0);
    const stopped = restarted.engine.act(paused.id, paused.revision, { type: "resume" });
    expect(stopped.status).toBe("failed");
    expect(restarted.store.tasks()).toHaveLength(2);
    restarted.script("test", reply("repaired"));
    restarted.engine.act(stopped.id, stopped.revision, {
      type: "retry",
      nodeId: "test",
      prompt: "Check the previous work before proceeding.",
    });
    const done = await restarted.until((r) => r.status === "succeeded");
    expect(done.nodes.map((n) => n.attempts)).toEqual([1, 2, 1]);
    expect(done.nodes[0]?.taskId).toBe(active.nodes[0]?.taskId);
    expect(done.nodes[1]?.taskId).not.toBe(active.nodes[1]?.taskId);
    expect(done.summary).toContain("report · B");
    expect(restarted.store.tasks()).toHaveLength(4);
  }, 40000);
  it("keeps unrelated work after an agent crash and requires a separate decision to repair", async () => {
    const { engine, until, store, script } = await launched({
      build: "turns:\n  - - crash: 42\n",
      docs: reply("guide"),
      review: reply("verified"),
    });
    engine.start({
      goal: "Independent checks",
      concurrency: 2,
      nodes: [{ ...step("build"), retries: 2 }, step("docs"), step("review", ["build", "docs"])],
    });
    const failed = await until((r) => r.status === "failed");
    expect(failed.nodes.map((n) => n.status)).toEqual(["failed", "succeeded", "blocked"]);
    expect(failed.nodes[0]?.attempts).toBe(1);
    script("build", reply("built"));
    engine.act(failed.id, failed.revision, { type: "retry", nodeId: "build" });
    const done = await until((r) => r.status === "succeeded");
    expect(done.nodes[1]?.taskId).toBe(failed.nodes[1]?.taskId);
    expect(done.nodes[0]?.attempts).toBe(2);
    expect(store.tasks()).toHaveLength(4);
  }, 40000);
});
