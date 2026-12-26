import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  lexicalTerms,
  MEMORY_EMBED_TIMEOUT_MS,
  sameMemoryScope,
  validMemoryVector,
} from "../src/memory-retrieval.ts";
import {
  cosine,
  type Embedder,
  MEMORY_TABLES_SQL,
  type MemoryOp,
  MemoryStore,
} from "../src/memory-store.ts";

const vector = (...values: number[]) => Float32Array.from(values);
const encoder = (v = vector(1, 0)): Embedder => ({
  model: "unit",
  async embed(texts) {
    return texts.map(() => v);
  },
});
function setup() {
  const db = new DatabaseSync(":memory:");
  db.exec(MEMORY_TABLES_SQL);
  onTestFinished(() => db.close());
  let now = new Date("2026-02-01T00:00:00Z");
  const store = new MemoryStore(db, { MODEL_API_KEY: "synthetic-private-value" }, () => now);
  const write = (...ops: MemoryOp[]) => store.write(ops, { actor: "task", source: "task" }).ids;
  const add = (
    abstract: string,
    opts: Partial<Omit<Extract<MemoryOp, { op: "add" }>, "op" | "abstract">> = {},
  ) => {
    const [id] = write({ op: "add", kind: "experience", abstract, ...opts });
    if (!id) throw new Error("Missing entry");
    return id;
  };
  return {
    store,
    db,
    add,
    write,
    advance: (days: number) => {
      now = new Date(+now + days * 86400000);
    },
  };
}

describe("scoped memory retrieval", () => {
  it("checks project and kind before both candidate limits", async () => {
    const { add, store } = setup();
    for (let i = 0; i < 48; i++) {
      const id = add(`worker drain ${i}`, { scope: "project:/repo/unrelated" });
      store.setVector(id, "unit", vector(1, 0));
    }
    const here = add("drain in this service", { scope: "project:/repo/a" });
    const other = add("drain in another service", { scope: "project:/repo/A" });
    const shared = add("finish outstanding jobs");
    const note = add("drain", { kind: "note" });
    for (const id of [shared, note, other]) store.setVector(id, "unit", vector(1, 0));
    const hits = await store.searchHybrid("drain", encoder(), {
      project: "/repo/a/",
      kinds: ["experience"],
      limit: 2,
    });
    expect(hits.map((h) => h.id).sort()).toEqual([here, shared].sort());
    expect(store.search("drain", { project: null, kinds: ["experience"] })).toEqual([]);
    expect(
      (await store.searchHybrid("drain", encoder(), { project: null, kinds: ["experience"] })).map(
        (h) => h.id,
      ),
    ).toEqual([shared]);
    expect(
      store.search("drain", { project: "/repo/a", kinds: ["experience"], limit: 1 })[0]?.id,
    ).toBe(here);
    expect(await store.searchHybrid("drain", encoder(), { limit: 0 })).toEqual([]);
    expect(await store.searchHybrid("drain", encoder(), { kinds: [] })).toEqual([]);
  });
  it("matches equivalent drive and UNC paths without prefix or POSIX case folding", () => {
    expect(sameMemoryScope("project:c:\\Work\\App\\", "project:C:/work/app")).toBe(true);
    expect(sameMemoryScope("project:\\\\Build\\Win\\Demo", "project://build/win/DEMO/")).toBe(true);
    expect(sameMemoryScope("project:/repo/A", "project:/repo/a")).toBe(false);
    expect(sameMemoryScope("project:/repo/app", "project:/repo/app2")).toBe(false);
    expect(sameMemoryScope("global", "project:global")).toBe(false);
  });
  it("rewrites identifiers locally and bounds long mixed-language queries", async () => {
    const { add, store } = setup();
    const id = add("工作区恢复后，retry budget 需要重新计算");
    expect(lexicalTerms("如何设置retryBudget？")).toEqual(
      expect.arrayContaining(["retry", "budget"]),
    );
    expect((await store.searchHybrid("retryBudget", undefined))[0]?.id).toBe(id);
    expect(store.search("签名问题解决".repeat(2000))).toEqual([]);
    expect(
      store.search(
        Array.from({ length: 1800 }, (_, i) => String.fromCodePoint(0x4e01 + i)).join(""),
      ),
    ).toBeInstanceOf(Array);
  });
  it("lets repeated example requests contribute one semantic rank, never a keyword-only automatic hit", async () => {
    const { add, store } = setup();
    const byWord = add("certificate release");
    const byExample = add("signing key renewal", { examples: ["rotate key", "change key"] });
    const both = add("certificate signing");
    store.setExampleVectors(byExample, "unit", [vector(1, 0), vector(1, 0)]);
    store.setVector(both, "unit", vector(0.9, 0.1));
    const hits = await store.searchHybrid("certificate", encoder(), { strategy: "rrf" });
    expect(hits[0]?.id).toBe(both);
    expect(hits.filter((h) => h.id === byExample)).toHaveLength(1);
    expect(hits.map((h) => h.id)).toContain(byWord);
    expect(
      (await store.searchByExamples("certificate", encoder(), { minSimilarity: 0.65 })).map(
        (h) => h.id,
      ),
    ).toEqual([byExample, both]);
    expect(await store.searchByExamples("certificate", undefined, { minSimilarity: 0.65 })).toEqual(
      [],
    );
  });
  it("uses freshness to distinguish otherwise similar facts without deleting the older record", async () => {
    const { store, add, advance } = setup();
    const old = add("support contact one");
    for (let i = 0; i < 20; i++) store.touch([old]);
    advance(360);
    const newer = add("support contact two");
    for (const id of [old, newer]) store.setVector(id, "unit", vector(1, 0));
    const hits = await store.searchHybrid("support contact", encoder());
    expect(hits.map((h) => h.id)).toEqual([newer, old]);
    expect(store.get(old)).toMatchObject({ status: "active", accessCount: 20 });
  });
  it("flags conflicting values outside top K, suppresses ambiguous automatic recall and preserves scope and revisions", async () => {
    const { add, store } = setup();
    const good = add("Runtime: Node 22", { kind: "project", scope: "project:/repo/a" });
    const duplicate = add("Runtime:   Node 22", { kind: "project", scope: "project:/repo/a" });
    const other = add("Runtime: Node 24", { kind: "project", scope: "project:/repo/b" });
    for (const id of [good, duplicate, other]) store.setVector(id, "unit", vector(1, 0));
    const automatic = () =>
      store.searchByExamples("runtime", encoder(), { minSimilarity: 0.65, project: "/repo/a" });
    expect(await automatic()).toHaveLength(1);
    const conflict = add("runtime：Node 20", { kind: "project", scope: "project:/repo/a" });
    const hits = await store.searchHybrid("Node 22", encoder(), { project: "/repo/a", limit: 1 });
    expect(hits[0]?.conflict).toBe(true);
    expect(await automatic()).toEqual([]);
    expect(store.currentHits(hits)).toEqual([]);
    expect(store.list()).toHaveLength(4);
    const batch = store.setStatus(conflict, "deleted");
    expect(await automatic()).toHaveLength(1);
    store.undo(batch);
    expect(await automatic()).toEqual([]);
  });
});

describe("retrieval boundaries", () => {
  it("does not resurrect rows changed during embedding, including the fallback path", async () => {
    const { store, add, write, advance } = setup();
    const expired = add("release alpha", { until: "2026-02-01" });
    const deleted = add("release beta");
    const replaced = add("release gamma");
    const moved = add("release delta");
    const changing: Embedder = {
      model: "unit",
      async embed() {
        store.setStatus(deleted, "deleted");
        write({ op: "replace", id: replaced, abstract: "obsolete" });
        store.setScope(moved, "project:/repo/b");
        advance(1);
        return undefined;
      },
    };
    expect(await store.searchHybrid("release", changing, { project: "/repo/a" })).toEqual([]);
    expect(store.get(expired)?.status).toBe("expired");
  });
  it("coalesces identical concurrent queries only while pending, after redaction", async () => {
    const { store, add } = setup();
    const id = add("name");
    store.setVector(id, "unit", vector(1, 0));
    const embed = vi.fn(async (_texts: readonly string[]) => [vector(1, 0)]);
    const service = { model: "unit", embed };
    await Promise.all([
      store.searchHybrid("synthetic-private-value", service),
      store.searchByExamples("synthetic-private-value", service, { minSimilarity: 0.65 }),
    ]);
    expect(embed).toHaveBeenCalledTimes(1);
    expect(embed).toHaveBeenCalledWith(["«redacted»"]);
    await store.searchHybrid("synthetic-private-value", service);
    expect(embed).toHaveBeenCalledTimes(2);
  });
  it("expires a stalled encoder for both paths and can use a healthy retry", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { store, add } = setup();
    const id = add("certificate");
    store.setVector(id, "unit", vector(1, 0));
    const service: Embedder = { model: "unit", embed: () => new Promise(() => {}) };
    const hybrid = store.searchHybrid("certificate", service);
    const automatic = store.searchByExamples("certificate", service, { minSimilarity: 0.65 });
    await vi.advanceTimersByTimeAsync(MEMORY_EMBED_TIMEOUT_MS + 10);
    expect((await hybrid)[0]?.id).toBe(id);
    expect(await automatic).toEqual([]);
    service.embed = encoder().embed;
    expect(
      await store.searchByExamples("certificate", service, { minSimilarity: 0.65 }),
    ).toHaveLength(1);
  });
  it("ignores invalid, mismatched and stale model vectors while keeping lexical search", async () => {
    const { store, add, db } = setup();
    const id = add("known name");
    const bad = add("bad binary");
    store.setVector(bad, "unit", vector(1, 0));
    db.prepare("UPDATE memory_vectors SET vec=? WHERE memory_id=?").run(new Uint8Array(3), bad);
    for (const v of [vector(0, 0), vector(1), vector(NaN, 2), vector(Infinity, 0)]) {
      expect(validMemoryVector(v, 2)).toBe(false);
      store.setVector(id, "unit", v);
      expect(await store.searchByExamples("known", encoder(), { minSimilarity: 0.65 })).toEqual([]);
      expect((await store.searchHybrid("known", encoder()))[0]?.id).toBe(id);
      expect(cosine(vector(1, 0), v)).toBe(0);
    }
    store.setVector(id, "other", vector(1, 0));
    expect(await store.searchHybrid("known", encoder(), { strategy: "vector" })).toEqual([]);
  });
});
