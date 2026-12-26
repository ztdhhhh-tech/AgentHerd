// All strategies read one disposable database. Relevance labels enter only after ranking.

import {
  inProject,
  type MemoryStrategy,
  validMemoryVector,
} from "../../packages/core/src/memory-retrieval.ts";
import {
  cosine,
  type Embedder,
  type MemoryHit,
  type MemoryStore,
  VECTOR_ONLY_MIN,
  VECTOR_WEIGHT,
} from "../../packages/core/src/memory-store.ts";
import { fingerprint } from "../agent-evals/inputs.ts";
import { embedTexts, type RetrievalDataset, type RetrievalQuery, seed } from "./dataset.ts";

export type Method = "previous" | "scoped" | MemoryStrategy;
const methods: Method[] = ["previous", "scoped", "bm25", "vector", "rrf", "reranked"];
const lexical: Method[] = ["previous", "scoped", "bm25", "reranked"];

/** The 70/30 entry-only algorithm from b45b8bb. "scoped" adds only the project filter. */
function previous(
  memory: MemoryStore,
  q: RetrievalQuery,
  k: number,
  model: string,
  vector: Float32Array | undefined,
  scoped: boolean,
) {
  const filter = {
    ...(q.kinds ? { kinds: q.kinds } : {}),
    ...(scoped && q.project ? { project: q.project } : {}),
  };
  const words = memory.search(q.text, { ...filter, limit: k * 3 });
  if (!vector) return words.slice(0, k);
  const top = Math.max(0, ...words.map((h) => h.score));
  const scores = new Map(words.map((h) => [h.id, (1 - VECTOR_WEIGHT) * (top ? h.score / top : 0)]));
  for (const { id, vec } of memory.vectors(model, filter.kinds, filter.project)) {
    const sim = cosine(vector, vec);
    if (!scores.has(id) && sim < VECTOR_ONLY_MIN) continue;
    scores.set(id, (scores.get(id) ?? 0) + VECTOR_WEIGHT * sim);
  }
  const found = new Map(words.map((h) => [h.id, h]));
  const result: MemoryHit[] = [];
  for (const [id, score] of [...scores].sort((a, b) => b[1] - a[1])) {
    const row = found.get(id) ?? memory.get(id);
    if (row?.status === "active") result.push({ ...row, score });
    if (result.length === k) break;
  }
  return result;
}

export function quality(found: string[], relevant: string[], k: number) {
  if (!relevant.length || !Number.isSafeInteger(k) || k < 1)
    throw new Error("Invalid metric inputs.");
  const target = new Set(relevant);
  const top = found.slice(0, k);
  const rank = top.findIndex((id) => target.has(id));
  const hits = new Set(top.filter((id) => target.has(id))).size;
  return { precision: hits / k, recall: hits / target.size, mrr: rank < 0 ? 0 : 1 / (rank + 1) };
}

interface Evidence extends ReturnType<typeof quality> {
  id: string;
  category: string;
  found: string[];
  relevant: string[];
  outside: number;
}

function average(values: number[]) {
  return values.reduce((n, x) => n + x, 0) / values.length;
}
function aggregate(values: Evidence[]) {
  return {
    queries: values.length,
    precision: average(values.map((r) => r.precision)),
    recall: average(values.map((r) => r.recall)),
    mrr: average(values.map((r) => r.mrr)),
    outside: values.reduce((n, r) => n + r.outside, 0),
  };
}
function latency(measurements: number[]) {
  const ms = measurements.slice().sort((a, b) => a - b);
  const percentile = (p: number) => ms[Math.ceil(ms.length * p) - 1] ?? 0;
  return {
    samples: ms.length,
    meanMs: average(ms),
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
  };
}

async function encode(data: RetrievalDataset, encoder?: Embedder) {
  const vectors = new Map<string, Float32Array>();
  if (!encoder) return { vectors, embedding: null };
  const queries = new Set(data.queries.map((q) => q.text));
  const docs = embedTexts(data).filter((text) => !queries.has(text));
  let dimensions = encoder.dimensions;
  async function batch(texts: string[]) {
    const results = await encoder?.embed(texts);
    if (!results || results.length !== texts.length) throw new Error("Missing vectors.");
    for (const [index, text] of texts.entries()) {
      const vec = results[index];
      if (!validMemoryVector(vec, dimensions)) throw new Error("Invalid vector.");
      dimensions = vec.length;
      vectors.set(text, vec);
    }
  }
  const started = performance.now();
  for (let i = 0; i < docs.length; i += 16) await batch(docs.slice(i, i + 16));
  const preparationMs = performance.now() - started;
  const durations: number[] = [];
  for (const text of queries) {
    const start = performance.now();
    await batch([text]);
    durations.push(performance.now() - start);
  }
  return {
    vectors,
    embedding: { model: encoder.model, dimensions, preparationMs, query: latency(durations) },
  };
}

export async function benchmark(
  data: RetrievalDataset,
  k: number,
  rounds: number,
  encoder?: Embedder,
  split = "custom",
) {
  if (
    !Number.isInteger(k) ||
    k < 1 ||
    k > 20 ||
    !Number.isInteger(rounds) ||
    rounds < 1 ||
    rounds > 30
  )
    throw new Error("Invalid benchmark limits.");
  const { vectors, embedding } = await encode(data, encoder);
  const model = encoder?.model ?? "none";
  const embedder: Embedder | undefined = encoder
    ? {
        model,
        async embed(texts) {
          return texts.map((text) => {
            const vector = vectors.get(text);
            if (!vector) throw new Error("Unexpected embedding input.");
            return vector;
          });
        },
      }
    : undefined;
  const { memory, byId, close } = seed(data, vectors, model);
  const modes = encoder ? methods : lexical;
  const runs = modes.map((method) => ({ method, rows: [] as Evidence[], elapsed: [] as number[] }));
  try {
    // One warmup pass, then rotate order on each query and round to reduce warm-cache bias.
    for (let round = 0; round <= rounds; round++) {
      for (const [i, q] of data.queries.entries()) {
        for (let offset = 0; offset < runs.length; offset++) {
          const run = runs[(round + i + offset) % runs.length];
          if (!run) throw new Error("Missing run.");
          const { method } = run;
          const started = performance.now();
          const hits =
            method === "previous" || method === "scoped"
              ? previous(memory, q, k, model, vectors.get(q.text), method === "scoped")
              : await memory.searchHybrid(q.text, embedder, {
                  strategy: method,
                  limit: k,
                  ...(q.project ? { project: q.project } : {}),
                  ...(q.kinds ? { kinds: q.kinds } : {}),
                });
          const elapsed = performance.now() - started;
          const found = hits.map((hit) => {
            const id = byId.get(hit.id);
            if (!id) throw new Error("Unknown result.");
            return id;
          });
          if (round === 0) {
            run.rows.push({
              id: q.id,
              category: q.category,
              found,
              relevant: q.relevant,
              outside: hits.filter((hit) => !inProject(hit.scope, q.project)).length,
              ...quality(found, q.relevant, k),
            });
          } else {
            if (found.join(",") !== run.rows[i]?.found.join(","))
              throw new Error("Ranking changed between rounds.");
            run.elapsed.push(elapsed);
          }
        }
      }
    }
    const results = runs.map(({ method, rows, elapsed }) => ({
      method,
      ...aggregate(rows),
      ...latency(elapsed),
      categories: [...new Set(rows.map((r) => r.category))].map((category) => ({
        category,
        ...aggregate(rows.filter((r) => r.category === category)),
      })),
      rows,
    }));
    return {
      schemaVersion: 1,
      split,
      createdAt: new Date().toISOString(),
      platform: process.platform,
      node: process.version,
      datasetHash: fingerprint(data),
      documents: data.documents.length,
      queries: data.queries.length,
      k,
      rounds,
      embedding,
      ok: results.every((r) => r.method === "previous" || r.outside === 0),
      results,
    };
  } finally {
    close();
  }
}

export type RetrievalReport = Awaited<ReturnType<typeof benchmark>>;
