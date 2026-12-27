// A local, disposable capability index. Descriptions are data from the server, never prompts.
// A slow or missing local model leaves a complete lexical search on the same snapshot.
import { createHash } from "node:crypto";
import { queryVector, validMemoryVector } from "./memory-retrieval.ts";
import { cosine, type Embedder } from "./memory-store.ts";

const INDEX_MAX = 2048;
const BATCH = 24;
const SEMANTIC_MAX = 8;
const MIN_SIMILARITY = 0.5;

export function deadline<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

const normalize = (s: string) => s.normalize("NFKC").toLowerCase().trim();

function terms(query: string): string[] {
  const out = new Set<string>();
  for (const word of normalize(query).match(/\p{Script=Han}+|[a-z\d]+|\p{L}+/gu) ?? []) {
    out.add(/^[a-z]{4,}s$/.test(word) && !word.endsWith("ss") ? word.slice(0, -1) : word);
    if (/^\p{Script=Han}{4,}$/u.test(word)) {
      for (let i = 0; i < word.length - 1 && out.size < 48; i++) out.add(word.slice(i, i + 2));
    }
    if (out.size >= 48) break;
  }
  return [...out];
}

export interface Capability {
  name: string;
  description: string;
}

export interface Retrieval {
  names: string[];
  strategy: "exact" | "lexical" | "hybrid";
  indexed: number;
}

export class ToolRetrieval {
  private readonly vectors = new Map<string, Float32Array>();
  private indexing: Promise<void> | undefined;
  private generation = 0;

  private readonly embedder: Embedder | undefined;
  private readonly waitMs: number;
  constructor(embedder?: Embedder, waitMs = 1500) {
    this.embedder = embedder;
    this.waitMs = waitMs;
  }

  clear(): void {
    this.generation++;
    this.vectors.clear();
  }

  private populate(items: Map<string, string>, embedder: Embedder): Promise<void> {
    if (this.indexing) return this.indexing;
    const generation = this.generation;
    const missing = [...items].filter(([key]) => !this.vectors.has(key));
    if (missing.length === 0) return Promise.resolve();
    this.indexing = (async () => {
      for (let i = 0; i < missing.length; i += BATCH) {
        const batch = missing.slice(i, i + BATCH);
        const rows = await deadline(embedder.embed(batch.map(([, text]) => text)), 5000);
        if (this.generation !== generation || rows?.length !== batch.length) return;
        for (const [index, [key]] of batch.entries()) {
          const vector = rows[index];
          if (!validMemoryVector(vector, embedder.dimensions)) continue;
          if (this.vectors.size >= INDEX_MAX)
            this.vectors.delete(this.vectors.keys().next().value ?? "");
          this.vectors.set(key, vector);
        }
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        this.indexing = undefined;
      });
    return this.indexing;
  }

  async rank(
    query: string,
    tools: readonly Capability[],
    allowSemantic = true,
  ): Promise<Retrieval> {
    const q = normalize(query).slice(0, 512);
    const words = terms(q);
    const exact = tools.find((t) => normalize(t.name) === q);
    if (exact) return { names: [exact.name], strategy: "exact", indexed: 0 };
    if (!q) return { names: tools.map((t) => t.name), strategy: "lexical", indexed: 0 };
    if (!words.length) return { names: [], strategy: "lexical", indexed: 0 };
    const docs = tools.map(({ name, description }) => {
      const id = normalize(name);
      const content = normalize(description.slice(0, 640));
      const text = `${id.replace(/[_-]+/g, " ")} ${content}`;
      const key = createHash("sha256").update(text).digest("hex");
      return { name, id, text, key };
    });
    const counts = words.map((w) => docs.reduce((n, t) => n + Number(t.text.includes(w)), 0));
    // Words absent from every description are not evidence against the remaining terms.
    // A rare two-character Han phrase can identify a service inside a longer sentence.
    const weights = counts.map((count) =>
      count === 0 ? 0 : 1 + Math.log((1 + docs.length) / (1 + count)),
    );
    const weight = weights.reduce((sum, n) => sum + n, 0);
    let vector: Float32Array | undefined;
    if (allowSemantic && this.embedder && docs.length) {
      const items = new Map(docs.slice(0, INDEX_MAX).map((d) => [d.key, d.text]));
      const ready = await deadline(
        Promise.all([this.populate(items, this.embedder), queryVector(q, this.embedder)]),
        this.waitMs,
      );
      vector = ready?.[1];
    }
    const sorted: { name: string; score: number; lexical: boolean }[] = [];
    let indexed = 0;
    for (const doc of docs) {
      const embedding = this.vectors.get(doc.key);
      const hasVector =
        vector !== undefined && embedding !== undefined && embedding.length === vector.length;
      const similarity = hasVector && vector ? cosine(vector, embedding) : 0;
      if (hasVector) indexed++;
      let matched = 0;
      let inName = 0;
      for (const [i, w] of words.entries()) {
        if (doc.text.includes(w)) matched += weights[i] ?? 0;
        if (doc.id.includes(w)) inName += weights[i] ?? 0;
      }
      const coverage = weight > 0 ? matched / weight : 0;
      const lexical = coverage === 1 || (words.length >= 3 && coverage >= 0.5);
      if (!lexical && similarity < MIN_SIMILARITY) continue;
      sorted.push({
        name: doc.name,
        lexical,
        score:
          (coverage === 1 ? 1 : 0) +
          0.55 * coverage +
          (weight > 0 ? (0.15 * inName) / weight : 0) +
          0.65 * similarity,
      });
    }
    sorted.sort((a, b) => b.score - a.score);
    let extra = 0;
    const names = sorted.filter((d) => d.lexical || ++extra <= SEMANTIC_MAX).map((d) => d.name);
    return { names, strategy: indexed > 0 ? "hybrid" : "lexical", indexed };
  }
}
