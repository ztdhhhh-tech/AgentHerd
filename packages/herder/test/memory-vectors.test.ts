import { type Embedder, Store } from "@agentherd/core";
import { describe, expect, it, vi } from "vitest";
import { lessonsText, ownerPrefsText, pastLessons, RERANK_TIMEOUT_MS } from "../src/memory.ts";
import { MemoryWorker } from "../src/memory-jobs.ts";

const task = { actor: "task", source: "task" } as const;

/** Vectors from a fixed list of topics: texts mentioning the same topic word point the same way. */
const TOPICS = ["签名", "issue", "测试"];
function fakeEmbedder(ready = true): Embedder & { calls: number } {
  const e = {
    model: "fake",
    calls: 0,
    async embed(texts: readonly string[]) {
      e.calls++;
      if (!ready) return undefined;
      return texts.map((t) => {
        const v = Float32Array.from(TOPICS.map((w) => (t.includes(w) ? 1 : 0)));
        if (v.every((x) => x === 0)) v[0] = 0.01;
        return v;
      });
    },
  };
  return e;
}

function seeded() {
  const store = Store.open(":memory:");
  store.memory.write(
    [
      {
        op: "add",
        kind: "experience",
        abstract: "pi-desktop：打包签名失败，换证书后修好",
        scope: "global",
      },
      { op: "add", kind: "experience", abstract: "梳理 issue 时先按标签筛", scope: "global" },
      { op: "add", kind: "experience", abstract: "AgentHerd：补测试", scope: "global" },
    ],
    task,
  );
  return store;
}

describe("memory vectors", () => {
  it("the worker fills vectors for entries that have none", async () => {
    const store = seeded();
    const embedder = fakeEmbedder();
    const worker = new MemoryWorker({
      memory: store.memory,
      transcript: () => [],
      herderTurnsAfter: () => [],
      embedder,
    });
    await worker.drain();
    expect(store.memory.missingVectors("fake")).toEqual([]);
    expect(store.memory.vectors("fake")).toHaveLength(3);
  });

  it("hybrid search finds entries by meaning when no keyword matches", async () => {
    const store = seeded();
    const embedder = fakeEmbedder();
    await new MemoryWorker({
      memory: store.memory,
      transcript: () => [],
      herderTurnsAfter: () => [],
      embedder,
    }).fillVectors();
    // "签名" is a 2-character word; the vector still points at the signing case.
    const hits = await store.memory.searchHybrid("应用签名", embedder, { limit: 1 });
    expect(hits[0]?.abstract).toContain("打包签名");
  });

  it("drops hits below a score floor, so a turn brings only what fits (ADR 0101)", async () => {
    const store = seeded();
    const embedder = fakeEmbedder();
    await new MemoryWorker({
      memory: store.memory,
      transcript: () => [],
      herderTurnsAfter: () => [],
      embedder,
    }).fillVectors();
    const all = await store.memory.searchHybrid("应用签名", embedder, { limit: 3 });
    const fitting = await store.memory.searchHybrid("应用签名", embedder, {
      limit: 3,
      minScore: 0.45,
    });
    expect(fitting.map((h) => h.abstract)).toEqual(["pi-desktop：打包签名失败，换证书后修好"]);
    expect(fitting.length).toBeLessThanOrEqual(all.length);
  });

  it("falls back to keywords while the vector model is not ready", async () => {
    const store = seeded();
    const hits = await store.memory.searchHybrid("补测试", fakeEmbedder(false));
    expect(hits.map((h) => h.abstract)).toEqual(["AgentHerd：补测试"]);
  });
});

describe("pastLessons", () => {
  it("filters the project before ranking, redacts the request and checks again after ranking", async () => {
    const canary = "private-value-for-redaction";
    const store = Store.open(":memory:", { secrets: { MEMORY_API_KEY: canary } });
    const { memory } = store;
    const [here, elsewhere, common] = memory.write(
      [
        { op: "add", kind: "experience", abstract: "build here", scope: "project:/repo/one" },
        { op: "add", kind: "experience", abstract: "build elsewhere", scope: "project:/repo/two" },
        { op: "add", kind: "experience", abstract: "build everywhere" },
      ],
      task,
    ).ids;
    if (!here || !elsewhere || !common) throw new Error("Missing seeded lesson");
    let offered = "";
    const picked = await pastLessons(
      memory,
      `build ${canary}`,
      undefined,
      async (_system, user) => {
        offered = user;
        memory.setScope(here, "project:/repo/two");
        return JSON.stringify({ ids: [here, common] });
      },
      "/repo/one",
    );
    expect(offered).toContain("build here");
    expect(offered).toContain("build everywhere");
    expect(offered).not.toContain("build elsewhere");
    expect(offered).not.toContain(canary);
    expect(picked.map((row) => row.id)).toEqual([common]);
    expect(memory.get(here)?.accessCount).toBe(0);
    expect(memory.get(elsewhere)?.accessCount).toBe(0);
    expect(memory.get(common)?.accessCount).toBe(1);
    expect((await pastLessons(memory, "build")).map((row) => row.id)).toEqual([common]);
    store.close();
  });

  it("does not inject a lesson superseded while the ranker is deciding", async () => {
    const store = seeded();
    const { memory } = store;
    const [row] = memory.search("签名");
    if (!row) throw new Error("Missing seeded lesson");
    const picked = await pastLessons(memory, "签名", undefined, async () => {
      memory.write([{ op: "replace", id: row.id, abstract: "新的签名方法" }], task);
      return JSON.stringify({ ids: [row.id] });
    });
    expect(picked).toEqual([]);
    expect(memory.get(row.id)?.status).toBe("superseded");
    expect(memory.get(row.id)?.accessCount).toBe(0);
    store.close();
  });

  it("rejects malformed selections and duplicate, unknown or abbreviated ids", async () => {
    const store = Store.open(":memory:");
    const { memory } = store;
    const [one, two] = memory.write(
      [
        { op: "add", kind: "experience", abstract: "build interface" },
        { op: "add", kind: "experience", abstract: "build toolchain" },
      ],
      task,
    ).ids;
    if (!one || !two) throw new Error("Missing seeded lesson");
    for (const reply of [
      JSON.stringify({ ids: [one.slice(0, 3)] }),
      JSON.stringify({ ids: [two, two.slice(0, 8)] }),
      JSON.stringify({ ids: [two, "unknown"] }),
      JSON.stringify({ ids: [one, 42] }),
      JSON.stringify({ ids: [], extra: "not expected" }),
      'noise {"ids":[]}',
    ]) {
      const result = await pastLessons(memory, "build", undefined, async () => reply);
      expect(result.map((r) => r.id).sort()).toEqual([one, two].sort());
    }
    store.close();
  });

  it("bounds the wait even when the ranker ignores its abort signal", async () => {
    const store = seeded();
    vi.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const result = pastLessons(
        store.memory,
        "补测试",
        undefined,
        async (_system, _user, abort) => {
          signal = abort;
          return new Promise<string>(() => {});
        },
      );
      await vi.advanceTimersByTimeAsync(RERANK_TIMEOUT_MS - 1);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      expect((await result).map((r) => r.abstract)).toEqual(["AgentHerd：补测试"]);
    } finally {
      vi.useRealTimers();
      store.close();
    }
  });

  it("keeps what the ranking model picks", async () => {
    const store = seeded();
    const embedder = fakeEmbedder();
    const all = store.memory.list({ kinds: ["case", "experience"] });
    const signing = all.find((r) => r.abstract.includes("签名"));
    const picked = await pastLessons(store.memory, "帮我修打包签名", embedder, async () =>
      JSON.stringify({ ids: [signing?.id.slice(0, 8)] }),
    );
    expect(picked.map((r) => r.abstract)).toEqual(["pi-desktop：打包签名失败，换证书后修好"]);
    expect(lessonsText(picked)).toContain("过去类似任务的记录");
  });

  it("keeps the search order when the ranking model fails", async () => {
    const store = seeded();
    const picked = await pastLessons(store.memory, "补测试", undefined, async () => {
      throw new Error("timeout");
    });
    expect(picked.map((r) => r.abstract)).toEqual(["AgentHerd：补测试"]);
  });

  it("gives nothing when the model says none apply", async () => {
    const store = seeded();
    const picked = await pastLessons(store.memory, "补测试", undefined, async () => '{"ids": []}');
    expect(picked).toEqual([]);
    expect(lessonsText(picked)).toBe("");
  });
});

describe("ownerPrefsText", () => {
  it("gives a new task what the owner asked for in lasting words", () => {
    const store = Store.open(":memory:");
    expect(ownerPrefsText(store.memory)).toBe("");
    store.memory.write(
      [{ op: "add", kind: "owner", abstract: "汇报用中文，最多三句话", scope: "global" }],
      { actor: "herder", source: "said" },
    );
    store.memory.write([{ op: "add", kind: "note", abstract: "DSH 只在本机有", scope: "global" }], {
      actor: "herder",
      source: "said",
    });
    const text = ownerPrefsText(store.memory);
    expect(text).toContain("- 汇报用中文，最多三句话");
    expect(text).not.toContain("DSH");
    expect(ownerPrefsText(undefined)).toBe("");
  });
});
