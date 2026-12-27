// Owner controls over catalog access. No mode grants permission to execute a tool.
import { createHash } from "node:crypto";
import { compile, type Validator } from "@earendil-works/pi-schema";
import type { Store } from "./store.ts";

export type ToolMode = "standard" | "off" | "cache";
export type ToolModes = ReadonlyMap<string, ToolMode>;
const STATE = "catalog.toolModes";
const toolId = (name: string) => name.trim().toLowerCase();
export const validToolName = (name: unknown): name is string =>
  typeof name === "string" && /^[^\s\p{Cc}]{1,256}$/u.test(name);

export function readToolModes(store: Pick<Store, "getState">): ToolModes {
  const rows = store.getState<unknown>(STATE);
  const modes = new Map<string, ToolMode>();
  if (rows === undefined) return modes;
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (
        !Array.isArray(row) ||
        row.length !== 2 ||
        !validToolName(row[0]) ||
        !["off", "cache"].includes(row[1]) ||
        modes.has(toolId(row[0]))
      )
        throw new Error("Unreadable tool preferences");
      modes.set(toolId(row[0]), row[1]);
    }
    return modes;
  }
  throw new Error("Unreadable tool preferences");
}

export function writeToolMode(
  store: Pick<Store, "getState" | "setState">,
  name: string,
  mode: ToolMode,
): void {
  if (!validToolName(name) || !["standard", "off", "cache"].includes(mode))
    throw new Error("Invalid tool preference");
  const modes = new Map(readToolModes(store));
  if (mode === "standard") modes.delete(toolId(name));
  else modes.set(toolId(name), mode);
  store.setState(STATE, [...modes]);
}

export function toolMode(modes: ToolModes, name: string): ToolMode {
  return modes.get(toolId(name)) ?? "standard";
}

export function checkArguments(schema: unknown, args: unknown): void {
  if (typeof args !== "object" || args === null || Array.isArray(args))
    throw new Error("Tool arguments must be an object. Check tool_show.");
  let validator: Validator;
  try {
    if (
      typeof schema !== "object" ||
      schema === null ||
      Array.isArray(schema) ||
      JSON.stringify(schema).length > 256_000
    )
      throw new Error();
    const draft = (schema as { $schema?: unknown }).$schema;
    validator = compile(schema, {
      draft: typeof draft === "string" && draft.includes("draft-07") ? "7" : "2020-12",
    });
    if (validator.check(args)) return;
  } catch {
    throw new Error("Cannot verify this tool's input schema. Refresh its connection.");
  }
  // The validator's verbose diagnostics can contain values or untrusted property names.
  throw new Error("Tool arguments do not match the input schema. Check tool_show.");
}

export interface ToolStats {
  calls: number;
  failures: number;
  hits: number;
  rejected: number;
}

export interface CatalogHealth {
  connection: string;
  state: "ready" | "off" | "timeout" | "failed" | "partial";
  count: number;
  elapsedMs: number;
}

export interface ManagedTool extends ToolStats {
  name: string;
  toolkit: string;
  title: string;
  description: string;
  readOnly: boolean;
  known: boolean;
  cacheable: boolean;
  mode: ToolMode;
}

export interface ToolDirectory {
  sources: CatalogHealth[];
  rows: ManagedTool[];
  total: number;
  strategy: "lexical" | "hybrid" | "exact";
  indexed: number;
}

const emptyStats = (): ToolStats => ({ calls: 0, failures: 0, hits: 0, rejected: 0 });
const TTL = 15_000;
const MAX_RESULTS = 64;
type Saved = { at: number; text: string };
type Cache = Map<string, Saved>;

/** Opaque prompt identity, one bounded memory-only cache, no raw keys or permission decisions. */
export class ToolActivity {
  private readonly counts = new Map<string, ToolStats>();
  private results = new WeakMap<object, Cache>();
  private readonly now: () => number;
  private readonly clean: (text: string) => string;
  constructor(now: () => number, clean: (text: string) => string) {
    this.now = now;
    this.clean = clean;
  }

  stats(name: string): ToolStats {
    return { ...(this.counts.get(name) ?? emptyStats()) };
  }

  private increment(name: string, field: keyof ToolStats): void {
    const stats = this.stats(name);
    stats[field]++;
    if (this.counts.size >= 4096 && !this.counts.has(name))
      this.counts.delete(this.counts.keys().next().value ?? "");
    this.counts.set(name, stats);
  }

  reject(name: string): void {
    this.increment(name, "rejected");
  }

  invalidate(): void {
    this.results = new WeakMap();
  }

  async record(
    names: readonly string[],
    run: () => Promise<unknown>,
    cache?: { scope: object; binding: string; args: unknown },
  ): Promise<unknown> {
    const name = names[0];
    let key: string | undefined;
    let saved: Cache | undefined;
    if (cache && name) {
      const raw = JSON.stringify([cache.binding, name, cache.args]);
      if (raw.length <= 16_384 && raw === this.clean(raw)) {
        key = createHash("sha256").update(raw).digest("hex");
        saved = this.results.get(cache.scope) ?? new Map<string, Saved>();
        this.results.set(cache.scope, saved);
        const hit = saved.get(key);
        const age = hit ? this.now() - hit.at : -1;
        if (hit && age >= 0 && age < TTL) {
          this.increment(name, "hits");
          return JSON.parse(hit.text) as unknown;
        }
        saved.delete(key);
      }
    }
    for (const slug of names) this.increment(slug, "calls");
    let result: unknown;
    try {
      result = await run();
    } catch (error) {
      for (const slug of names) this.increment(slug, "failures");
      throw error;
    }
    const response = result as { content?: unknown; isError?: unknown; error?: unknown } | null;
    if (!response || response.isError || response.error !== undefined) {
      for (const slug of names) this.increment(slug, "failures");
      return result;
    }
    // Only small, ordinary MCP text responses are reusable. Never retain files or rich media.
    if (
      key &&
      saved &&
      Array.isArray(response.content) &&
      response.content.length > 0 &&
      response.content.every((part) => part?.type === "text" && typeof part.text === "string") &&
      Object.keys(response).every((k) => k === "content" || k === "isError")
    ) {
      try {
        const text = JSON.stringify(response);
        if (text.length <= 16_384 && text === this.clean(text)) {
          if (saved.size >= MAX_RESULTS) saved.delete(saved.keys().next().value ?? "");
          saved.set(key, { at: this.now(), text });
        }
      } catch {
        // A non-JSON result cannot be reused. It must never trigger another call.
      }
    }
    return result;
  }
}
