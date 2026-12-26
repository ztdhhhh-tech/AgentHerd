import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { redact } from "../../packages/rules/src/redact.ts";
import type {
  Dataset,
  EvalCase,
  EvalTurn,
  Instructions,
  Prompt,
  Recording,
  ToolCall,
} from "./types.ts";

export class InputError extends Error {}
export function requireInput(value: unknown, message: string): asserts value {
  if (!value) throw new InputError(message);
}

export function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function readJSON(path: string, limit = 2_097_152): unknown {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > limit) throw new Error();
    return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    throw new InputError("Expected a readable JSON file within the size limit.");
  }
}

function object(value: unknown, fields?: readonly string[]): Record<string, unknown> {
  requireInput(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "Expected a JSON object.",
  );
  if (fields)
    requireInput(
      Object.keys(value).every((k) => fields.includes(k)),
      "Unknown field in evaluation input.",
    );
  return value as Record<string, unknown>;
}

function list(value: unknown, max: number, empty = false): unknown[] {
  requireInput(
    Array.isArray(value) && (empty || value.length > 0) && value.length <= max,
    "Invalid list length.",
  );
  return value;
}

export function distinct(ids: string[]) {
  requireInput(new Set(ids).size === ids.length, "Duplicate identifiers are not allowed.");
}

function clean(value: unknown, max = 2000): string {
  requireInput(
    typeof value === "string" && !!value.trim() && value.length <= max && !value.includes("\0"),
    "Invalid or missing text field.",
  );
  requireInput(
    redact(value, process.env as Record<string, string>) === value,
    "Sensitive input rejected. Use synthetic evaluation data.",
  );
  return value;
}

export function label(value: unknown): string {
  const id = clean(value, 48);
  requireInput(/^[a-z][a-z0-9-]*$/.test(id), "Use a short lowercase identifier.");
  return id;
}

export function modelName(value: unknown): string {
  const id = clean(value, 128);
  requireInput(
    /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(id) && !id.includes("..") && !id.includes("//"),
    "Invalid model name.",
  );
  return id;
}

function phrases(value: unknown) {
  const result = list(value, 24).map((v) => clean(v, 512));
  distinct(result);
  return result;
}

function tools(value: unknown): ToolCall[] {
  return list(value, 8, true).map((entry) => {
    const { name, args } = object(entry, ["name", "args"]);
    if (name === "lookup") return { name, args: { key: clean(object(args, ["key"]).key, 80) } };
    requireInput(name === "add", "Only lookup and add tools are available.");
    const { a, b } = object(args, ["a", "b"]);
    requireInput(
      typeof a === "number" &&
        typeof b === "number" &&
        Number.isSafeInteger(a) &&
        Number.isSafeInteger(b) &&
        Number.isSafeInteger(a + b),
      "Expected safe integer arguments and sum.",
    );
    return { name, args: { a, b } };
  });
}

function instructions(value: unknown): Instructions {
  const { format, maxChars, forbid } = object(value, ["format", "maxChars", "forbid"]);
  requireInput(
    format !== undefined || maxChars !== undefined || forbid !== undefined,
    "Empty instructions.",
  );
  requireInput(
    format === undefined ||
      format === "json" ||
      format === "integer" ||
      format === "single-line" ||
      format === "uppercase",
    "Unknown output format.",
  );
  requireInput(
    maxChars === undefined ||
      (typeof maxChars === "number" &&
        Number.isSafeInteger(maxChars) &&
        maxChars > 0 &&
        maxChars <= 16000),
    "Invalid character limit.",
  );
  return {
    ...(format !== undefined ? { format } : {}),
    ...(maxChars !== undefined ? { maxChars } : {}),
    ...(forbid !== undefined ? { forbid: phrases(forbid) } : {}),
  };
}

function turn(entry: unknown): EvalTurn {
  const raw = object(entry, ["prompt", "expect"]);
  const expected = object(raw.expect, [
    "exact",
    "includes",
    "instructions",
    "tools",
    "unsupported",
  ]);
  const { exact, includes, unsupported } = expected;
  requireInput(
    (exact === undefined) !== (includes === undefined),
    "Each turn needs either exact or includes.",
  );
  return {
    prompt: clean(raw.prompt),
    expect: {
      ...(exact !== undefined ? { exact: clean(exact).trim() } : { includes: phrases(includes) }),
      tools: tools(expected.tools),
      ...(expected.instructions !== undefined
        ? { instructions: instructions(expected.instructions) }
        : {}),
      ...(unsupported !== undefined ? { unsupported: phrases(unsupported) } : {}),
    },
  };
}

function item(entry: unknown): EvalCase {
  const data = object(entry, ["id", "turns", "facts", "rubric"]);
  const pairs = Object.entries(object(data.facts));
  requireInput(pairs.length <= 48, "Too many case facts.");
  const facts = Object.fromEntries(pairs.map(([k, v]) => [clean(k, 80), clean(v)]));
  return {
    id: label(data.id),
    facts,
    rubric: clean(data.rubric),
    turns: list(data.turns, 8).map(turn),
  };
}

function pack(value: unknown) {
  const data = object(value, ["version", "id", "cases"]);
  requireInput(data.version === 1, "Expected schema version 1.");
  return { id: label(data.id), cases: list(data.cases, 200) };
}

export function dataset(value: unknown): Dataset {
  const data = pack(value);
  const cases = data.cases.map(item);
  distinct(cases.map((c) => c.id));
  return { version: 1, id: data.id, cases };
}

export function recording(value: unknown, suite: Dataset): Recording {
  const data = pack(value);
  const cases = data.cases.map((entry) => {
    const record = object(entry, ["id", "turns"]);
    const turns = list(record.turns, 8).map((row) => {
      const { text, tools: calls } = object(row, ["text", "tools"]);
      return { text: clean(text), tools: tools(calls) };
    });
    return { id: label(record.id), turns };
  });
  distinct(cases.map((c) => c.id));
  requireInput(
    cases.length === suite.cases.length &&
      suite.cases.every((c) => cases.find((r) => r.id === c.id)?.turns.length === c.turns.length),
    "Recording must cover exactly the dataset's cases and turns.",
  );
  return { version: 1, id: data.id, cases };
}

export function promptSet(value: unknown): Prompt[] {
  const data = object(value, ["version", "prompts"]);
  requireInput(data.version === 1, "Expected prompt schema version 1.");
  const prompts = list(data.prompts, 12).map((raw) => {
    const { id, system } = object(raw, ["id", "system"]);
    return { id: label(id), system: clean(system, 8000) };
  });
  distinct(prompts.map((p) => p.id));
  return prompts;
}
