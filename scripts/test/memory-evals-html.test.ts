import { describe, expect, it } from "vitest";
import type { Method, RetrievalReport } from "../memory-evals/benchmark.ts";
import { html } from "../memory-evals/html.ts";

function run(method: Method): RetrievalReport["results"][number] {
  const old = method === "previous";
  const entry = (id: string, rank: number, outside = 0) => ({
    id,
    category: "mixed",
    precision: rank ? 1 / 3 : 0,
    recall: rank ? 1 : 0,
    mrr: rank ? 1 / rank : 0,
    outside,
    relevant: ["private-label"],
    found: ["private-result"],
  });
  const rows = old
    ? [entry("gain", 0, 1), entry("loss", 1), entry("rank", 2)]
    : [entry("loss", 0), entry("rank", 1), entry("gain", 1)];
  return {
    method,
    queries: 3,
    rows,
    categories: [],
    precision: 2 / 9,
    recall: 2 / 3,
    mrr: old ? 0.5 : 2 / 3,
    outside: old ? 1 : 0,
    meanMs: 0.325,
    p50Ms: 0.3,
    p95Ms: 0.541,
    samples: 6,
  };
}

function sample(): RetrievalReport {
  return {
    schemaVersion: 1,
    platform: process.platform,
    node: process.version,
    createdAt: "2026-01-01T00:00:00Z",
    datasetHash: "abc",
    split: "custom",
    documents: 5,
    queries: 3,
    k: 3,
    rounds: 2,
    embedding: {
      model: "Local/example",
      dimensions: 8,
      preparationMs: 20,
      query: { meanMs: 4, p50Ms: 4, p95Ms: 7.25, samples: 2 },
    },
    ok: true,
    results: [
      run("previous"),
      run("scoped"),
      run("bm25"),
      run("vector"),
      run("rrf"),
      run("reranked"),
    ],
  };
}

describe("memory evaluation HTML", () => {
  it("distinguishes scope checks, retrieval measurements and query encoding time", () => {
    const output = html(sample());
    for (const text of [
      "Scope checks passed",
      "5 documents",
      "3 queries",
      "Local/example",
      "P@3",
      "R@3",
      "MRR@3",
      "66.67%",
      "0.325 ms",
      "0.541 ms",
      "7.25 ms",
      "Outside scope",
      "Reciprocal rank fusion",
      "Original + project filter",
    ])
      expect(output).toContain(text);
    expect(output.match(/<details>/g)).toHaveLength(5);
    expect(output).toContain("Recall gains · 1");
    expect(output).toContain("Recall losses · 1");
    expect(output).toContain("Paired queries · 3 &nbsp; Changes · 3");
    for (const id of ["rank", "gain", "loss"]) expect(output).toContain(`<code>${id}</code>`);
    expect(output).toContain("0.5 → 1");
    expect(output).not.toContain("private-");
  });

  it("labels lexical fallback and hides methods and timings that were never measured", () => {
    const report = sample();
    report.embedding = null;
    report.results = [run("previous"), run("reranked")];
    report.ok = false;
    const output = html(report);
    expect(output).toContain("Scope checks failed");
    expect(output).toContain("Lexical fallback");
    expect(output).toContain("Encoder P95 per query</small><b>—</b>");
    expect(output).not.toContain("Reciprocal rank fusion");
    expect(output).not.toContain("7.25 ms");
  });

  it("escapes supplied labels and omits model paths and script resources", () => {
    const report = sample();
    report.datasetHash = '&<script>"bad"</script>';
    if (report.embedding) report.embedding.model = "/private/model/path";
    for (const variant of report.results) {
      for (const row of variant.rows) row.id = `<img onerror="bad">${row.id}`;
    }
    const output = html(report);
    expect(output).toContain("&amp;&lt;script&gt;&quot;bad&quot;");
    expect(output).toContain("&lt;img onerror=&quot;bad&quot;&gt;");
    expect(output).not.toMatch(/<script|<img|<link|https?:|private\/model/i);
  });
});
