import { describe, expect, it, onTestFinished, vi } from "vitest";
import { FakeClock } from "../src/clock.ts";
import {
  estimateRoute,
  ModelRouting,
  type RouteModel,
  type RoutingPolicy,
  rankRoutes,
} from "../src/model-routing.ts";
import { Store } from "../src/store.ts";

const models: RouteModel[] = [
  {
    ref: "local/fast",
    agents: ["pi"],
    vision: false,
    tier: "fast",
    rate: { input: 1, output: 2 },
    window: 8000,
  },
  {
    ref: "relay/strong",
    agents: ["pi", "codex"],
    vision: true,
    tier: "strong",
    rate: { input: 8, output: 16 },
    window: 16000,
  },
  { ref: "other/fast", agents: ["pi"], vision: false, tier: "fast", window: 8000 },
  {
    ref: "relay/balanced",
    agents: ["pi"],
    vision: true,
    tier: "balanced",
    rate: { input: 4, output: 6 },
    window: 16000,
  },
];
const policy: RoutingPolicy = { enabled: true, goal: "balanced", models: [] };
function fixture(check?: (ref: string) => Promise<{ ok: boolean }>) {
  const store = Store.open(":memory:");
  onTestFinished(() => store.close());
  const clock = new FakeClock();
  const source = { catalog: () => models, ...(check ? { check } : {}) };
  const routing = new ModelRouting(store, clock, source);
  return { routing, store, clock, source };
}

describe("automatic model routing", () => {
  it("respects task complexity, image and context capabilities, service pins and account limits", async () => {
    const { routing } = fixture();
    expect(routing.enabled()).toBe(false);
    routing.configure(policy);
    expect(await routing.choose({ text: "润色标题" })).toBe("local/fast");
    expect(await routing.choose({ text: "Fix the failing tests" })).toBe("relay/balanced");
    expect(await routing.choose({ text: "设计跨模块事务与并发回滚" })).toBe("relay/strong");
    expect(await routing.choose({ text: "caption", images: 1 })).toBe("relay/balanced");
    expect(await routing.choose({ text: "short", profileId: "codex" })).toBe("relay/strong");
    expect(await routing.choose({ text: "复杂架构", pinned: "other/fast" })).toBe("other/fast");
    await expect(routing.choose({ text: "word", profileId: "qwen" })).rejects.toThrow();
    await expect(
      routing.choose({ text: "x".repeat(32000), pinned: "local/fast" }),
    ).rejects.toThrow();
    await expect(routing.choose({ text: "describe", pinned: "fast", images: 1 })).rejects.toThrow();
    expect(routing.view().recent).toHaveLength(0);
  });
  it("counts planned tokens and costs atomically, across policy reloads, without retaining text", async () => {
    const { routing, clock, store, source } = fixture();
    const request = { text: "user-private-words" };
    const { input, output } = estimateRoute(request);
    routing.configure({ ...policy, dailyTokens: input + output, taskUsd: 0.0015 });
    routing.reserve("one", "local/fast", "pi", request, "automatic");
    const reopened = new ModelRouting(store, clock, source);
    expect(reopened.view().tokens).toBe(input + output);
    expect(JSON.stringify(reopened.view())).not.toContain(request.text);
    expect(() => reopened.reserve("two", "local/fast", "pi", request, "automatic")).toThrow(
      /daily/,
    );
    expect(reopened.view().tokens).toBe(input + output);
    await clock.advance(86400000);
    expect(reopened.view().tokens).toBe(0);
    expect(() => reopened.reserve("one", "local/fast", "pi", request, "continuation")).toThrow(
      /cost/,
    );
    expect(() => reopened.reserve("two", "other/fast", "pi", request, "automatic")).toThrow(/rate/);
    expect(reopened.view().tokens).toBe(0);
    reopened.configure({
      ...policy,
      taskUsd: 0,
      models: [{ ref: "other/fast", rate: { input: 0, output: 0 } }],
    });
    expect(await reopened.choose(request)).toBe("other/fast");
  });
  it("uses measured outcomes and imported evals as bounded priors", () => {
    const { routing } = fixture();
    const view = routing.configure({
      ...policy,
      models: [
        { ref: "other/fast", evaluation: { passed: 30, total: 30 } },
        { ref: "local/fast", evaluation: { passed: 1, total: 30 } },
      ],
    });
    expect(rankRoutes(view, { text: "Hello" }).ranked[0]?.ref).toBe("other/fast");
    const historical = routing.configure(policy);
    Object.assign(historical.models[0] ?? {}, { successRate: 0, p95Ms: 60000, samples: 25 });
    expect(rankRoutes(historical, { text: "Hi" }).ranked[0]?.ref).not.toBe("local/fast");
    expect(rankRoutes(historical, { text: "Hi", pinned: "local/fast" }).ranked[0]?.ref).toBe(
      "local/fast",
    );
  });
  it("coalesces concurrent probes, falls back within the eligible pool and reopens the circuit", async () => {
    const probe = vi.fn(async (ref: string) => ({ ok: ref !== "local/fast" }));
    const { routing, clock } = fixture(probe);
    routing.configure(policy);
    const request = { text: "hello", pinned: "fast" };
    expect(await Promise.all([routing.choose(request), routing.choose(request)])).toEqual([
      "other/fast",
      "other/fast",
    ]);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(routing.view().models[0]?.retryAt).toBeDefined();
    await expect(routing.choose({ text: "hello", pinned: "local/fast" })).rejects.toThrow();
    await clock.advance(120001);
    probe.mockResolvedValue({ ok: true });
    expect(await routing.choose(request)).toBe("local/fast");
  });
  it("rejects invalid policies, duplicate rows and unknown model ids", () => {
    const { routing } = fixture();
    for (const update of [
      { dailyTokens: -1 },
      { taskUsd: Number.NaN },
      { models: [{ ref: "other" }] },
      { models: [{ ref: "local/fast", window: 0 }] },
      { models: [{ ref: "local/fast", evaluation: { passed: 5, total: 3 } }] },
      { models: [{ ref: "local/fast" }, { ref: "local/fast" }] },
    ]) {
      expect(() => routing.configure({ ...policy, ...update })).toThrow();
    }
    expect(routing.enabled()).toBe(false);
  });
  it("bounds provider checks and aborts a waiting dispatch without granting a route", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { routing } = fixture(() => new Promise(() => {}));
    routing.configure(policy);
    const c = new AbortController();
    const input = { text: "hello", pinned: "local/fast" };
    const first = routing.choose(input, c.signal);
    c.abort();
    await expect(first).rejects.toThrow();
    const second = expect(routing.choose(input)).rejects.toThrow(/health/);
    await vi.advanceTimersByTimeAsync(16000);
    await second;
  });
});
