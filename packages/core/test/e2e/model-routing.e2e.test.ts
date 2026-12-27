import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FakeChannel } from "@agentherd/channel-fake";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { Herd } from "../../src/herd.ts";
import type { RouteModel, RoutingPolicy } from "../../src/model-routing.ts";
import { Store } from "../../src/store.ts";

const agent = fileURLToPath(new URL("../../../mock-agent/bin/mock-agent.ts", import.meta.url));
const base: RoutingPolicy = { enabled: true, goal: "balanced", models: [] };

async function fixture(broken = false) {
  const dir = mkdtempSync(join(tmpdir(), "task routing "));
  const script = join(dir, "route.mjs");
  writeFileSync(
    join(dir, "success.yaml"),
    'turns:\n  - - message: "done"\n  - - message: "continued"\n',
  );
  writeFileSync(join(dir, "failure.yaml"), "turns:\n  - - crash: 1\n");
  writeFileSync(
    script,
    `process.argv.push("--script",process.env.MOCK_ROUTE === "svc/fast" && ${broken} ? ${JSON.stringify(join(dir, "failure.yaml"))} : ${JSON.stringify(join(dir, "success.yaml"))});await import(${JSON.stringify(pathToFileURL(agent).href)});`,
  );
  const catalog: RouteModel[] = (["strong", "fast", "balanced"] as const).map((tier) => ({
    tier,
    ref: `svc/${tier}`,
    agents: ["mock"],
    vision: false,
    rate: { input: 1, output: 2 },
  }));
  const store = Store.open(":memory:");
  const check = vi.fn(async () => ({ ok: true as const }));
  const next = vi.fn(async () => undefined);
  const channel = new FakeChannel("owner");
  const herd = new Herd({
    store,
    home: dir,
    userHome: dir,
    mode: "observe",
    channel,
    binding: { channelId: "fake", ownerId: "owner", data: {} },
    locale: "en",
    profiles: ["mock", "qwen"].map((id) => ({
      id,
      name: id,
      command: [process.execPath, script],
      env: {},
      exporter: null,
      ownModels: id === "qwen",
    })),
    agentModels: {
      catalog: () => catalog,
      list: () => catalog,
      check,
      next,
      launchFor: (_, ref) => ({ env: { MOCK_ROUTE: ref } }),
    },
  });
  onTestFinished(async () => {
    await herd.stop();
    store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 6 });
  });
  await herd.start();
  return { herd, store, next, check };
}

describe("E2E-MODEL-ROUTING", () => {
  it("uses the owner's existing order by default and routes only managed unpinned work", async () => {
    const { herd } = await fixture();
    const initial = await herd.startTask("mock", undefined, "hello");
    await initial.turn;
    expect(herd.store.task(initial.taskId)?.task.model).toBe("svc/strong");
    herd.routing.configure(base);
    const simple = await herd.startTask("mock", undefined, "hello");
    await simple.turn;
    expect(herd.store.task(simple.taskId)?.task.model).toBe("svc/fast");
    const chosen = await herd.startTask("mock", undefined, "hello", "hello", "svc/strong");
    await chosen.turn;
    await herd.promptTask(simple.taskId, "follow up");
    const native = await herd.startTask("qwen", undefined, "hello");
    await native.turn;
    expect(herd.store.task(native.taskId)?.task.model).toBeUndefined();
    const view = herd.routing.view();
    expect(view.recent.map((r) => [r.ref, r.via])).toEqual([
      ["svc/fast", "continuation"],
      ["svc/strong", "assigned"],
      ["svc/fast", "automatic"],
    ]);
    expect(view.models.find((m) => m.ref === "svc/fast")).toMatchObject({
      samples: 2,
      successRate: 1,
    });
  }, 25000);
  it("charges only one simultaneous DAG request when the budget fits just one", async () => {
    const { herd } = await fixture();
    herd.routing.configure({ ...base, dailyTokens: 920 });
    const result = herd.workflows.start({
      goal: "test",
      concurrency: 2,
      nodes: ["first", "second"].map((id) => ({
        id,
        profileId: "mock",
        prompt: "Say hi",
        title: id,
        needs: [],
        approval: false,
        retries: 0,
      })),
    });
    await expect
      .poll(() => herd.workflows.get(result.id)?.status, { timeout: 12000 })
      .toBe("failed");
    expect(
      herd.workflows
        .get(result.id)
        ?.nodes.map((n) => n.status)
        .sort(),
    ).toEqual(["failed", "succeeded"]);
    const view = herd.routing.view();
    expect(view.recent).toHaveLength(1);
    expect(view.tokens).toBeLessThanOrEqual(920);
  }, 20000);
  it("fails over only for an automatic model before it acts and charges both attempts", async () => {
    const { herd, next } = await fixture(true);
    herd.routing.configure(base);
    const task = await herd.startTask("mock", undefined, "Hello");
    await task.turn;
    const view = herd.routing.view();
    expect(view.recent.map((r) => r.via)).toEqual(["fallback", "automatic"]);
    expect(view.models.find((m) => m.ref === "svc/fast")?.retryAt).toBeDefined();
    expect(next).not.toHaveBeenCalled();
    expect(herd.store.task(task.taskId)?.task.model).toBe("svc/balanced");
  }, 20000);
  it("never switches a pinned service on failure or bills a health check as a task", async () => {
    const { herd, next, check } = await fixture(true);
    herd.routing.configure(base);
    const task = await herd.startTask("mock", undefined, "hello", "hello", "svc/fast");
    await expect(task.turn).rejects.toThrow();
    expect(herd.routing.view().recent).toHaveLength(1);
    expect(next).not.toHaveBeenCalled();
    herd.routing.configure({ ...base, dailyTokens: 1 });
    await expect(herd.startTask("mock", undefined, "hello")).rejects.toThrow(/budget/);
    expect(check).toHaveBeenCalledTimes(1);
  }, 15000);
});
