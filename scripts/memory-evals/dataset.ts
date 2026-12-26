import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  ABSTRACT_MAX_CHARS,
  BODY_MAX_CHARS,
  EXAMPLE_MAX_CHARS,
  EXAMPLES_MAX,
  MEMORY_KINDS,
  MEMORY_TABLES_SQL,
  type MemoryKind,
  type MemorySource,
  MemoryStore,
  RESIDENT_CAPS,
  RESIDENT_KINDS,
} from "../../packages/core/src/memory-store.ts";
import { redact } from "../../packages/rules/src/redact.ts";
import { readJSON } from "../agent-evals/inputs.ts";

const fileName = fileURLToPath(new URL("../../evals/memory.json", import.meta.url));
const sources = ["said", "noticed", "task", "review", "owner_edit"] as const;
const categories = ["lexical", "semantic", "mixed", "scope", "freshness"] as const;
type Kind = Exclude<MemoryKind, "profile">;

export interface RetrievalDocument {
  id: string;
  kind: Kind;
  abstract: string;
  body?: string;
  examples?: string[];
  scope?: string;
  ageDays?: number;
  uses?: number;
  source?: MemorySource;
}

export interface RetrievalQuery {
  id: string;
  text: string;
  relevant: string[];
  category: (typeof categories)[number];
  project?: string;
  kinds?: Kind[];
}

export interface RetrievalDataset {
  version: 1;
  documents: RetrievalDocument[];
  queries: RetrievalQuery[];
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid memory evaluation dataset.");
}

function object(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  check(value !== null && typeof value === "object" && !Array.isArray(value));
  check(Object.keys(value).every((k) => keys.includes(k)));
}

function text(value: unknown, max: number): string {
  check(typeof value === "string" && value.length <= max && value.trim() && !value.includes("\0"));
  check(redact(value, process.env as Record<string, string>) === value);
  return value.trim();
}

function id(value: unknown): string {
  const name = text(value, 48);
  check(name === value && /^[a-z][a-z0-9-]*$/.test(name));
  return name;
}

function oneOf<T extends string>(v: unknown, choices: readonly T[]): T {
  const result = choices.find((option) => option === v);
  check(result);
  return result;
}

function kind(value: unknown): Kind {
  const name = oneOf(value, MEMORY_KINDS);
  check(name !== "profile");
  return name;
}

function unique<T>(items: T[]): T[] {
  check(items.length === new Set(items).size);
  return items;
}

function count(value: unknown, max: number): number {
  check(typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max);
  return value;
}

// These are opaque fixture names. They never resolve to directories on this device.
function project(value: unknown): string {
  const name = text(value, 54);
  check(value === name && /^\/repo\/[a-z][a-z0-9-]*$/.test(name));
  return name;
}

function documentRow(raw: unknown): RetrievalDocument {
  object(raw, ["id", "kind", "abstract", "body", "examples", "scope", "ageDays", "uses", "source"]);
  const entry: RetrievalDocument = {
    id: id(raw.id),
    kind: kind(raw.kind),
    abstract: text(raw.abstract, ABSTRACT_MAX_CHARS),
  };
  if (raw.body !== undefined) entry.body = text(raw.body, BODY_MAX_CHARS);
  if (raw.examples !== undefined) {
    check(Array.isArray(raw.examples) && raw.examples.length <= EXAMPLES_MAX);
    entry.examples = unique(
      raw.examples.map((e) => text(e, EXAMPLE_MAX_CHARS).replace(/\s+/g, " ")),
    );
  }
  if (raw.scope !== undefined) {
    check(
      typeof raw.scope === "string" && (raw.scope === "global" || raw.scope.startsWith("project:")),
    );
    entry.scope = raw.scope === "global" ? raw.scope : `project:${project(raw.scope.slice(8))}`;
  }
  if (raw.ageDays !== undefined) entry.ageDays = count(raw.ageDays, 36_500);
  if (raw.uses !== undefined) entry.uses = count(raw.uses, 100);
  if (raw.source !== undefined) entry.source = oneOf(raw.source, sources);
  return entry;
}

function queryRow(raw: unknown, docs: Map<string, RetrievalDocument>): RetrievalQuery {
  object(raw, ["id", "text", "relevant", "category", "project", "kinds"]);
  check(Array.isArray(raw.relevant) && raw.relevant.length > 0 && raw.relevant.length <= docs.size);
  const query: RetrievalQuery = {
    id: id(raw.id),
    text: text(raw.text, 1000),
    category: oneOf(raw.category, categories),
    relevant: unique(raw.relevant.map(id)),
  };
  if (raw.project !== undefined) query.project = project(raw.project);
  if (raw.kinds !== undefined) {
    check(
      Array.isArray(raw.kinds) && raw.kinds.length > 0 && raw.kinds.length < MEMORY_KINDS.length,
    );
    query.kinds = unique(raw.kinds.map(kind));
  }
  for (const ref of query.relevant) {
    const row = docs.get(ref);
    check(row && (!query.kinds || query.kinds.includes(row.kind)));
    if (query.project && row.scope && row.scope !== "global")
      check(row.scope === `project:${query.project}`);
  }
  return query;
}

export function readDataset(file = fileName, holdout = false): RetrievalDataset {
  const data = readJSON(file);
  object(data, ["version", "documents", "queries"]);
  check(data.version === 1);
  check(
    Array.isArray(data.documents) && data.documents.length > 0 && data.documents.length <= 1000,
  );
  check(Array.isArray(data.queries) && data.queries.length > 0 && data.queries.length <= 500);
  const documents = data.documents.map(documentRow);
  const docs = new Map(documents.map((d) => [d.id, d]));
  check(docs.size === documents.length);
  for (const resident of RESIDENT_KINDS) {
    const used = documents.reduce((n, d) => n + (d.kind === resident ? d.abstract.length : 0), 0);
    check(used <= RESIDENT_CAPS[resident]);
  }
  let queries = data.queries.map((q) => queryRow(q, docs));
  unique(queries.map((q) => q.id));
  if (holdout) {
    const extra = readJSON(
      fileURLToPath(new URL("../../evals/memory-holdout.json", import.meta.url)),
    );
    object(extra, ["version", "queries"]);
    check(
      extra.version === 1 &&
        Array.isArray(extra.queries) &&
        extra.queries.length > 0 &&
        extra.queries.length <= 500,
    );
    const other = extra.queries.map((q) => queryRow(q, docs));
    unique([...queries, ...other].map((q) => q.id));
    check(other.every((q) => !queries.some((seen) => seen.text === q.text)));
    queries = other;
  }
  return { version: 1, documents, queries };
}

// Keep this text identical to the memory worker's entry embedding input.
function documentText(row: RetrievalDocument): string {
  return `${row.abstract}\n${(row.body ?? "").slice(0, 500)}`;
}

export function embedTexts(data: RetrievalDataset): string[] {
  const values = new Set(data.documents.map(documentText));
  for (const row of data.documents) for (const example of row.examples ?? []) values.add(example);
  for (const query of data.queries) values.add(query.text.trim());
  return [...values];
}

export function seed(data: RetrievalDataset, vectors: Map<string, Float32Array>, model: string) {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(MEMORY_TABLES_SQL);
    const reference = Date.parse("2026-01-01T00:00:00Z");
    let instant = reference;
    const memory = new MemoryStore(db, undefined, () => new Date(instant));
    const byId = new Map<string, string>();
    for (const row of data.documents) {
      const { id, ageDays, uses, source, ...fields } = row;
      instant = reference - (ageDays ?? 0) * 86_400_000;
      const { ids } = memory.write([{ op: "add", ...fields }], {
        actor: "owner",
        source: source ?? "noticed",
      });
      const internal = ids[0];
      check(internal);
      byId.set(internal, id);
      if (uses) memory.touch(Array.from({ length: uses }, () => internal));
      const entry = vectors.get(documentText(row));
      if (entry) memory.setVector(internal, model, entry);
      const examples = (row.examples ?? []).map((example) => vectors.get(example));
      if (examples.length && examples.every((v) => v !== undefined))
        memory.setExampleVectors(internal, model, examples);
    }
    instant = reference;
    return { memory, byId, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
