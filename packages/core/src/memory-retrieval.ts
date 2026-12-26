// Ranking for deliberate memory lookups. Automatic recall has its own semantic gate.
import { win32 } from "node:path";
import type { Embedder, MemoryHit, MemoryKind, MemoryRow } from "./memory-store.ts";

export interface MemoryFilter {
  kinds?: readonly MemoryKind[];
  limit?: number;
  /** Omitted for an owner-wide search, null for global entries only. */
  project?: string | null;
}

export type MemoryStrategy = "bm25" | "vector" | "rrf" | "reranked";
export interface HybridOptions extends MemoryFilter {
  strategy?: MemoryStrategy;
  minScore?: number;
}

function scopeIdentity(scope: string) {
  if (!scope.startsWith("project:")) return scope;
  const path = scope.slice(8);
  if (/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(path)) {
    const normalized = win32.normalize(path).toLowerCase();
    return `project:${normalized.length > 3 ? normalized.replace(/\\$/, "") : normalized}`;
  }
  return `project:${path.length > 1 ? path.replace(/\/+$/, "") : path}`;
}
export function sameMemoryScope(a: string, b: string) {
  return scopeIdentity(a) === scopeIdentity(b);
}
export function inProject(scope: string, project: string | null | undefined) {
  return (
    project === undefined ||
    scope === "global" ||
    (!!project && sameMemoryScope(scope, `project:${project}`))
  );
}

export function validMemoryVector(v: unknown, dimensions?: number): v is Float32Array {
  if (
    !(v instanceof Float32Array) ||
    !v.length ||
    (dimensions !== undefined && v.length !== dimensions)
  )
    return false;
  let nonzero = false;
  for (const n of v) {
    if (!Number.isFinite(n)) return false;
    if (n !== 0) nonzero = true;
  }
  return nonzero;
}

// Coalesce only in-flight work for the exact same embedder and redacted text.
// No memory or query is retained after a response or deadline.
export const MEMORY_EMBED_TIMEOUT_MS = 2500;
const pending = new WeakMap<Embedder, Map<string, Promise<Float32Array | undefined>>>();
export function queryVector(query: string, embedder?: Embedder): Promise<Float32Array | undefined> {
  if (!embedder || !query) return Promise.resolve(undefined);
  const requests = pending.get(embedder) ?? new Map<string, Promise<Float32Array | undefined>>();
  const key = JSON.stringify([embedder.model, query]);
  const existing = requests.get(key);
  if (existing) return existing;
  pending.set(embedder, requests);
  let timer: ReturnType<typeof setTimeout>;
  const work = Promise.resolve()
    .then(() => embedder.embed([query]))
    .then((rows) =>
      rows?.length === 1 && validMemoryVector(rows[0], embedder.dimensions) ? rows[0] : undefined,
    )
    .catch(() => undefined);
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), MEMORY_EMBED_TIMEOUT_MS);
  });
  const result = Promise.race([work, timeout]).finally(() => {
    clearTimeout(timer);
    requests.delete(key);
  });
  requests.set(key, result);
  return result;
}

const noise = new Set([
  "the",
  "and",
  "for",
  "from",
  "this",
  "that",
  "with",
  "what",
  "when",
  "where",
  "which",
  "how",
  "can",
  "you",
  "was",
  "are",
  "our",
  "did",
  "should",
  "have",
  "has",
  "does",
  "us",
  "up",
  "if",
  "me",
  "is",
  "to",
  "my",
  "of",
  "at",
  "on",
  "in",
  "or",
  "an",
  "do",
  "we",
  "it",
  "as",
  "be",
  "by",
  "关于",
  "之前",
  "如何",
  "什么",
  "我们",
  "哪个",
  "请问",
  "怎么",
  "一下",
  "这个",
  "那个",
]);

/** Expand mixed-language and code identifiers locally. Never ask a model to invent synonyms. */
export function lexicalTerms(text: string): string[] {
  const normalized = text.normalize("NFKC");
  const parts = normalized
    .replace(/(\p{Ll}|\d)(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/(\p{Script=Han})([a-zA-Z0-9])|([a-zA-Z0-9])(\p{Script=Han})/gu, "$1$3 $2$4");
  const words = new Set<string>();
  for (const source of [normalized, parts]) {
    for (const word of source.toLowerCase().split(/[\s\p{P}\p{S}]+/u)) {
      if ([...word].length < 2 || noise.has(word)) continue;
      words.add(word);
      if (words.size >= 64) break;
    }
  }
  return [...words];
}

function squeeze(s: string) {
  return s.replace(/\s+/gu, " ").trim();
}

/** Preserve facts with different evidence, expiry or scope. Never delete or rewrite a row. */
export function uniqueMemories<T extends MemoryRow>(rows: readonly T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const key = JSON.stringify([
      r.kind,
      scopeIdentity(r.scope),
      squeeze(r.abstract),
      squeeze(r.body),
      r.evidence,
      r.until,
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

type Fact = Pick<MemoryRow, "kind" | "scope" | "abstract">;
/** Look for explicit assignments only. Prose, preferences and authorization are never inferred. */
export function assignment(row: Fact) {
  if (row.kind !== "note" && row.kind !== "person" && row.kind !== "project") return;
  const parts = /^([^=:：\n]{2,64})\s*(?:[:：]|=)\s*(?![=/])(.+)$/u.exec(row.abstract.trim());
  if (!parts?.[1] || !parts[2]) return;
  const name = squeeze(parts[1].normalize("NFKC")).toLowerCase();
  if (!name || /^(?:https?|file)$/i.test(name)) return;
  return {
    key: JSON.stringify([row.kind, scopeIdentity(row.scope), name]),
    value: squeeze(parts[2]),
  };
}

export interface Candidate {
  row: MemoryRow;
  wordRank?: number;
  vectorRank?: number;
  similarity?: number;
}

// Reciprocal rank fusion gives each list equal weight regardless of its raw score scale.
const RRF_K = 20;
const reciprocal = (rank?: number) => (rank === undefined ? 0 : (RRF_K + 1) / (RRF_K + rank));

function tokens(terms: string[]) {
  const units = new Set<string>();
  for (const word of terms) {
    if (/\p{Script=Han}/u.test(word) && word.length > 2) {
      const chars = [...word];
      for (let i = 0; i < chars.length - 1; i++) {
        const pair = chars.slice(i, i + 2).join("");
        if (!noise.has(pair)) units.add(pair);
      }
    } else units.add(word);
    if (units.size >= 96) break;
  }
  return [...units].slice(0, 96);
}

function coverage(words: string[], identifiers: string[], row: MemoryRow) {
  const title = row.abstract.normalize("NFKC").toLowerCase();
  const rest = [row.body, ...(row.examples ?? [])].join(" ").normalize("NFKC").toLowerCase();
  if (identifiers.some((name) => title.includes(name) || rest.includes(name))) return 1;
  let score = 0;
  for (const term of words) {
    if (title.includes(term)) score++;
    else if (rest.includes(term)) score += 0.7;
  }
  return score / Math.max(1, words.length);
}

/** Bounded priors can resolve close matches but cannot introduce a new candidate. */
function prior(row: MemoryRow, now: number, project: string | null | undefined) {
  const days = Math.max(0, now - Date.parse(row.updatedAt)) / 86_400_000;
  const importance =
    row.source === "said" || row.source === "owner_edit"
      ? 1
      : Math.min(1, Math.log2(1 + row.accessCount) / 5);
  const freshness = Number.isFinite(days) ? 2 ** (-days / (60 + 60 * importance)) : 0;
  return 0.09 * freshness + 0.01 * importance + (project && row.scope !== "global" ? 0.05 : 0);
}

export function rankMemories(
  candidates: Candidate[],
  query: string,
  terms: string[],
  now: number,
  options: HybridOptions,
  withVectors: boolean,
): MemoryHit[] {
  const units = tokens(terms);
  // Preserve exact diagnostic codes and qualified names after the keyword tokenizer
  // splits them. A strong identifier can outweigh unrelated high-cosine examples.
  const identifiers =
    query
      .normalize("NFKC")
      .toLowerCase()
      .match(/[a-z\d]+(?:[._-][a-z\d]+)+/g)
      ?.slice(0, 16) ?? [];
  const sorted = candidates
    .map((c) => {
      const fused = (reciprocal(c.wordRank) + reciprocal(c.vectorRank)) / (withVectors ? 2 : 1);
      const score =
        options.strategy === "rrf"
          ? fused
          : 0.4 * fused +
            0.2 * Math.max(0, 2 * (c.similarity ?? 0) - 1) +
            0.25 * coverage(units, identifiers, c.row) +
            prior(c.row, now, options.project);
      return { ...c.row, score };
    })
    .filter((h) => !withVectors || options.minScore === undefined || h.score >= options.minScore);
  sorted.sort(
    (a, b) =>
      b.score - a.score ||
      b.updatedAt.localeCompare(a.updatedAt) ||
      a.abstract.localeCompare(b.abstract),
  );
  return uniqueMemories(sorted);
}
