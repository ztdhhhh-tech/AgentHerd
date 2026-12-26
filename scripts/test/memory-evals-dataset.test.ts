import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { embedTexts, readDataset, seed } from "../memory-evals/dataset.ts";

const entry = {
  id: "retry",
  kind: "experience",
  scope: "project:/repo/alpha",
  abstract: "Resume a job",
  body: "x".repeat(501),
  examples: ["Pending work", "Where   did we stop?"],
  ageDays: 2,
  source: "task",
  uses: 3,
};
const globalEntry = { id: "guide", kind: "note", abstract: "Review the change" };
const query = {
  id: "pending",
  text: "  Pending work  ",
  category: "scope",
  project: "/repo/alpha",
  relevant: ["retry", "guide"],
};
const input = { version: 1, documents: [entry, globalEntry], queries: [query] };

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "memory-evals-"));
  const file = join(dir, "tasks.json");
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return (data: unknown) => {
    writeFileSync(file, JSON.stringify(data));
    return readDataset(file);
  };
}

describe("memory retrieval dataset", () => {
  it("loads the frozen labels, including cross-language and scoped queries", () => {
    const data = readDataset();
    expect(data.documents).toHaveLength(62);
    expect(data.queries).toHaveLength(40);
    expect(data.queries.flatMap((q) => q.relevant)).toHaveLength(48);
    expect(data.queries.filter((q) => q.relevant.length > 1)).toHaveLength(8);
    for (const name of ["lexical", "semantic", "mixed", "scope", "freshness"])
      expect(data.queries.filter((q) => q.category === name)).toHaveLength(8);
    expect(embedTexts(data)).toHaveLength(166);
  });

  it("builds input in worker format without label leakage or repeated queries", () => {
    const read = fixture();
    const data = read({ ...input, queries: [query, { ...query, id: "other", text: " 新请求 " }] });
    expect(embedTexts(data)).toEqual([
      `Resume a job\n${"x".repeat(500)}`,
      "Review the change\n",
      "Pending work",
      "Where did we stop?",
      "新请求",
    ]);
    const relabelled = read({
      ...input,
      queries: [{ ...query, relevant: ["guide"], category: "mixed" }],
    });
    expect(embedTexts(relabelled)).toEqual(embedTexts(read(input)));
  });

  it("seeds fresh in-memory stores with ages, access counts and vectors for one model", () => {
    const data = fixture()(input);
    const vectors = new Map(embedTexts(data).map((s, i) => [s, Float32Array.of(i + 1, 1)]));
    const first = seed(data, vectors, "local");
    const second = seed(data, new Map(), "local");
    onTestFinished(() => {
      first.close();
      second.close();
    });
    const [row] = first.memory.list({ kinds: ["experience"] });
    expect(row).toMatchObject({
      source: "task",
      createdAt: "2025-12-30T00:00:00.000Z",
      accessCount: 3,
      scope: entry.scope,
      abstract: entry.abstract,
      body: entry.body,
      examples: ["Pending work", "Where did we stop?"],
    });
    if (!row) throw new Error("Seeded entry missing.");
    expect(first.byId.get(row.id)).toBe(entry.id);
    expect(second.byId.has(row.id)).toBe(false);
    expect(first.memory.vectors("local", ["experience"])).toEqual([
      { id: row.id, vec: Float32Array.of(1, 1) },
    ]);
    expect(
      first.memory
        .exampleVectors("local")
        .map((v) => v.vec[0])
        .sort(),
    ).toEqual([3, 4]);
    expect(first.memory.vectors("different")).toHaveLength(0);
    expect(second.memory.vectors("local")).toHaveLength(0);
    first.memory.touch([row.id]);
    expect(first.memory.get(row.id)?.lastAccessAt).toBe("2026-01-01T00:00:00.000Z");
    expect(second.memory.list({ kinds: ["experience"] })[0]?.accessCount).toBe(3);
  });

  it("rejects unusable relevance labels, malformed inputs and unsafe project paths", () => {
    const read = fixture();
    const invalid = [
      { ...input, version: 2 },
      { ...input, documents: [] },
      { ...input, queries: [] },
      { ...input, documents: [entry, entry] },
      { ...input, queries: [query, query] },
      { ...input, unknown: true },
      ...[
        { id: "bad id" },
        { kind: "profile" },
        { source: "unknown" },
        { scope: "project:/repo/../alpha" },
        { ageDays: -1 },
        { uses: 0.5 },
        { abstract: " " },
        { abstract: "a".repeat(201) },
        { examples: ["one", "two", "three", "four"] },
        { examples: ["one", "one "] },
        { label: query.id },
      ].map((edit) => ({ ...input, documents: [{ ...entry, ...edit }, globalEntry] })),
      ...[
        { text: " " },
        { relevant: [] },
        { relevant: ["unknown"] },
        { relevant: ["retry", "retry"] },
        { project: "/repo/beta" },
        { project: "/repo/alpha/folder" },
        { project: "dir" },
        { category: "invalid" },
        { kinds: ["note"] },
        { kinds: ["experience", "profile"] },
        { source: "task" },
      ].map((edit) => ({ ...input, queries: [{ ...query, ...edit }] })),
    ];
    for (const invalidRow of invalid)
      expect(() => read(invalidRow)).toThrow("Invalid memory evaluation dataset.");
  });

  it("does not echo rejected data when a secret occurs in a query, body or example", () => {
    const read = fixture();
    const marker = "synthetic-marker-88";
    vi.stubEnv("MEMORY_TEST_KEY", marker);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    for (const data of [
      { ...input, queries: [{ ...query, text: marker }] },
      { ...input, documents: [{ ...entry, body: marker }, globalEntry] },
      { ...input, documents: [{ ...entry, examples: [marker] }, globalEntry] },
    ])
      expect(() => read(data)).toThrow(/^Invalid memory evaluation dataset\.$/);
  });
});
