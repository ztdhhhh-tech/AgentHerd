import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it, onTestFinished } from "vitest";
import type { Embedder } from "../../packages/core/src/memory-store.ts";
import { benchmark, quality } from "../memory-evals/benchmark.ts";
import { type RetrievalDataset, readDataset } from "../memory-evals/dataset.ts";

const data: RetrievalDataset = {
  version: 1,
  documents: [
    { id: "other", kind: "experience", abstract: "Retry receipt", scope: "project:/repo/beta" },
    { id: "here", kind: "experience", abstract: "Retry receipt", scope: "project:/repo/alpha" },
    { id: "global", kind: "experience", abstract: "Unknown delivery", examples: ["where is it"] },
  ],
  queries: [
    { id: "retry", text: "receipt", category: "scope", project: "/repo/alpha", relevant: ["here"] },
    { id: "unknown", text: "where is it", category: "semantic", relevant: ["global"] },
  ],
};
const local: Embedder = {
  model: "test-only",
  async embed(texts) {
    return texts.map((text) => Float32Array.from(text === "where is it" ? [0, 1] : [1, 0]));
  },
};

describe("retrieval benchmark", () => {
  it("measures macro relevance at K without giving credit twice or for missing slots", () => {
    expect(quality(["other", "b", "b", "a"], ["a", "b"], 3)).toEqual({
      precision: 1 / 3,
      recall: 0.5,
      mrr: 0.5,
    });
    expect(quality([], ["a"], 3)).toEqual({ precision: 0, recall: 0, mrr: 0 });
    expect(quality(["a"], ["a"], 3)).toEqual({ precision: 1 / 3, recall: 1, mrr: 1 });
    expect(() => quality(["a"], [], 1)).toThrow();
    expect(() => quality(["a"], ["a"], 0)).toThrow();
  });
  it("reads disjoint splits over one corpus", () => {
    const dev = readDataset();
    const test = readDataset(undefined, true);
    expect(test.documents).toEqual(dev.documents);
    expect(test.documents).toHaveLength(62);
    expect(dev.queries).toHaveLength(40);
    expect(test.queries).toHaveLength(20);
    expect(
      test.queries.some((t) => dev.queries.some((q) => q.id === t.id || q.text === t.text)),
    ).toBe(false);
  });
  it("reuses embeddings across ablations, separates timing and reports leaks in the original path", async () => {
    const seen: string[] = [];
    const result = await benchmark(data, 1, 2, {
      model: local.model,
      async embed(texts) {
        seen.push(...texts);
        return local.embed(texts);
      },
    });
    expect(result.embedding?.dimensions).toBe(2);
    expect(new Set(seen).size).toBe(seen.length);
    expect(result.results.map((r) => r.method)).toEqual([
      "previous",
      "scoped",
      "bm25",
      "vector",
      "rrf",
      "reranked",
    ]);
    expect(result.results[0]?.outside).toBe(1);
    expect(result.results.slice(1).every((r) => r.outside === 0)).toBe(true);
    expect(result.results.every((r) => r.samples === 4)).toBe(true);
    expect(result.results.at(-1)).toMatchObject({ precision: 1, recall: 1, mrr: 1, outside: 0 });
    expect(JSON.stringify(result)).not.toContain("where is it");
    expect(JSON.stringify(result)).not.toContain("/repo/alpha");
  });
  it("keeps the lexical fallback distinct and refuses an incomplete encoder", async () => {
    const result = await benchmark(data, 2, 1);
    expect(result.embedding).toBeNull();
    expect(result.results.map((r) => r.method)).toEqual(["previous", "scoped", "bm25", "reranked"]);
    await expect(
      benchmark(data, 2, 1, {
        model: "broken",
        async embed() {
          return [];
        },
      }),
    ).rejects.toThrow();
    await expect(
      benchmark(data, 2, 1, {
        model: "broken",
        async embed(texts) {
          return texts.map(() => Float32Array.of(NaN));
        },
      }),
    ).rejects.toThrow();
    await expect(benchmark(data, 0, 1)).rejects.toThrow();
  });
  it("runs without personal data and refuses a missing model instead of relabelling lexical scores", async () => {
    const folder = mkdtempSync(join(tmpdir(), "retrieval test "));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true, maxRetries: 4 }));
    const home = join(folder, "unused");
    const out = join(folder, "reports");
    const cli = fileURLToPath(new URL("../memory-evals/cli.ts", import.meta.url));
    const run = (...args: string[]) =>
      promisify(execFile)(
        process.execPath,
        [cli, "--home", home, "--out", out, "--rounds", "1", "--json", ...args],
        { windowsHide: true, timeout: 20000 },
      );
    await expect(run()).rejects.toMatchObject({ code: 2 });
    expect(existsSync(home)).toBe(false);
    const { stdout } = await run("--lexical-only", "--holdout");
    const report = JSON.parse(stdout);
    expect(report).toMatchObject({ ok: true, split: "holdout", embedding: null, queries: 20 });
    expect(JSON.parse(readFileSync(join(out, "report.json"), "utf8"))).toEqual(report);
    for (const file of ["report.md", "report.html"]) {
      const text = readFileSync(join(out, file), "utf8");
      expect(text).toContain("MRR@3");
      expect(text).not.toContain(folder);
    }
  }, 40000);
});
