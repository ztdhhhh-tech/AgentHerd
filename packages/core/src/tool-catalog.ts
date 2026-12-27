// One catalog of every tool AgentHerd can run, and the three entry tools over it
// (docs/spec/09-agent-tools.md §1b, ADR 0110). The gateway and the Herder read the same object,
// so a source adds its tools in one place and neither lists them directly.
//
// Sources are cheap to list and expensive to describe (Composio answers one request per slug),
// so listing is done up front and describing only for the entries a caller actually sees.

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppHints } from "@agentherd/protocol";
import { redact } from "@agentherd/rules";
import {
  type CatalogHealth,
  checkArguments,
  ToolActivity,
  type ToolDirectory,
  type ToolMode,
  type ToolModes,
  toolMode,
  validToolName,
} from "./catalog-policy.ts";
import type { AppToolInfo, AppTools } from "./mcp-gateway.ts";
import type { Embedder } from "./memory-store.ts";
import { deadline, ToolRetrieval } from "./tool-retrieval.ts";

/** One source's tools, as the catalog reads them, and how to name it to the owner. */
export interface CatalogSource {
  /** What the owner calls it (`小红书`); absent for a source with no on/off switch. */
  connection?: string;
  /** Only Composio runs a batch of its own tools. */
  batch?: boolean;
  hidden?: ReadonlySet<string>;
  /** Restrict Herder discovery even if a plugin cannot describe a hidden tool. */
  herderTools?(): ReadonlySet<string>;
  reservedNames?: readonly string[];
  /** The tools it publishes now; undefined when it is off. */
  tools?(): AppTools | undefined;
  /** Skills it carries (ADR 0094): their `SKILL.md` is read through `tool_show`. */
  skills?(): CatalogSkill[];
}

/** A skill a source carries: a folder with a `SKILL.md` and the files it names. */
export interface CatalogSkill {
  name: string;
  description: string;
  toolkit: string;
  /** The `SKILL.md` file. */
  path: string;
}

/** One line of the catalog. */
export interface CatalogEntry {
  name: string;
  /** The source that lists it, for `call`. */
  apps: AppTools;
  source: CatalogSource;
  description: string;
  schema: unknown;
  binding: string;
  generation: number;
}

/** A tool as `tool_search` shows it. */
export interface CatalogRow {
  name: string;
  toolkit: string;
  title: string;
  description: string;
  /** Runs without asking, by the one read-only rule. */
  readOnly: boolean;
  /** False when the source gave no hints, so read-only is unknown rather than false. */
  known: boolean;
  source: string;
}

/** What `tool_show` answers about a tool. */
export interface CatalogShown extends CatalogRow {
  schema: unknown;
  /** The source's hints, so `isReadOnly` can decide without another lookup. */
  hints?: AppHints;
  /** The source's notes on using this tool, if it has any. */
  notes?: string;
}

/** A file of a skill. */
export interface CatalogFile {
  path: string;
  text: string;
  sha256: string;
  size: number;
}

export const SEARCH_MAX = 40;
export const FILE_READ_MAX = 30_000;

/**
 * Read-only as docs/spec/09-agent-tools.md §1b means it: the hints say so and none of the other
 * three does. A tool without hints is not read-only.
 */
export function isReadOnly(hints: AppHints | undefined): boolean {
  return (
    hints?.readOnly === true &&
    hints.create === false &&
    hints.update === false &&
    hints.destructive === false
  );
}

const words = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/)
    .filter((w) => w !== "");

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The line `tool_search` prints for one row. */
export function rowLine(row: CatalogRow): string {
  const one = row.description.replace(/\s+/g, " ").trim();
  const cut = one.length > 160 ? `${one.slice(0, 160)}…` : one;
  const may = row.readOnly ? ", read-only" : row.known ? ", write" : "";
  return `- ${row.name} (${row.toolkit}${may}): ${cut}`;
}

interface Snapshot {
  at: number;
  entries: CatalogEntry[];
  byName: Map<string, CatalogEntry>;
  sources: CatalogHealth[];
}

export class ToolCatalog {
  private readonly sources: readonly CatalogSource[];
  private readonly reserved = new Map<string, CatalogSource>();
  private readonly notes: () => readonly string[];
  private readonly now: () => number;
  private readonly modes: () => ToolModes;
  private readonly clean: (text: string) => string;
  private readonly waitMs: number;
  private readonly retrieval: ToolRetrieval;
  readonly activity: ToolActivity;
  private generation = 0;
  private listed: Snapshot | undefined;
  private pending: Promise<Snapshot> | undefined;
  private readonly described = new Map<string, { at: number; info: AppToolInfo | undefined }>();
  private readonly digests = new Map<string, string>();

  constructor(
    sources: readonly CatalogSource[],
    opts: {
      notes?: () => readonly string[];
      now?: () => number;
      modes?: () => ToolModes;
      clean?: (text: string) => string;
      embedder?: Embedder;
      discoveryMs?: number;
      retrievalMs?: number;
    } = {},
  ) {
    this.sources = sources;
    for (const source of sources) {
      for (const name of source.reservedNames ?? []) this.reserved.set(name, source);
    }
    this.notes = opts.notes ?? (() => []);
    this.now = opts.now ?? Date.now;
    this.clean = opts.clean ?? redact;
    this.waitMs = opts.discoveryMs ?? 5000;
    this.modes = opts.modes ?? (() => new Map());
    this.retrieval = new ToolRetrieval(opts.embedder, opts.retrievalMs);
    this.activity = new ToolActivity(this.now, this.clean);
  }

  invalidate(): void {
    this.generation++;
    this.listed = undefined;
    this.pending = undefined;
    this.described.clear();
    this.activity.invalidate();
    this.retrieval.clear();
  }

  mode(name: string): ToolMode {
    try {
      return toolMode(this.modes(), name);
    } catch {
      return "off";
    }
  }

  safe(text: string): string {
    return this.clean(text);
  }

  async entries(): Promise<CatalogEntry[]> {
    const list = await this.listing();
    const modes = this.modes();
    return list.entries.filter(
      (entry) => toolMode(modes, entry.name) !== "off" && this.active(entry),
    );
  }

  private async discover(source: CatalogSource, refresh: boolean) {
    const start = this.now();
    const health: CatalogHealth = {
      connection: source.connection ?? "always on",
      state: "off",
      count: 0,
      elapsedMs: 0,
    };
    try {
      const apps = source.tools?.();
      if (!apps) return { health };
      const tools = await deadline(apps.list(refresh), this.waitMs);
      if (!tools) {
        health.state = "timeout";
        return { health };
      }
      if (!Array.isArray(tools)) throw new Error("Invalid list");
      health.state = apps.degraded?.() ? "partial" : "ready";
      return { apps, tools, health };
    } catch {
      health.state = "failed";
      return { health };
    } finally {
      health.elapsedMs = Math.max(0, this.now() - start);
    }
  }

  private async collect(refresh: boolean, generation: number): Promise<Snapshot> {
    const all = await Promise.all(this.sources.map((s) => this.discover(s, refresh)));
    const byName = new Map<string, CatalogEntry>();
    for (const [index, { apps, tools, health }] of all.entries()) {
      const source = this.sources[index];
      if (!source || !apps || !tools) continue;
      for (const tool of tools) {
        if (!validToolName(tool?.name) || this.clean(tool.name) !== tool.name) {
          health.state = "partial";
          continue;
        }
        if (
          source.hidden?.has(tool.name) ||
          (this.reserved.get(tool.name) ?? source) !== source ||
          byName.has(tool.name)
        )
          continue;
        try {
          const description =
            typeof tool.description === "string" ? this.clean(tool.description.slice(0, 4096)) : "";
          const schema = structuredClone(tool.inputSchema);
          const binding = sha256(JSON.stringify([index, tool.name, description, schema]));
          byName.set(tool.name, {
            name: tool.name,
            apps,
            source,
            description,
            schema,
            binding,
            generation,
          });
          health.count++;
        } catch {
          health.state = "partial";
        }
      }
    }
    if (generation !== this.generation) throw new Error("Connections changed. Search again.");
    const live = new Set([...byName.values()].map((entry) => entry.binding));
    for (const binding of this.described.keys())
      if (!live.has(binding)) this.described.delete(binding);
    const fresh = {
      at: this.now(),
      byName,
      entries: [...byName.values()],
      sources: all.map((row) => row.health),
    };
    if (this.listed?.entries.some((e) => !live.has(e.binding))) this.activity.invalidate();
    this.listed = fresh;
    return fresh;
  }

  private listing(refresh = false): Promise<Snapshot> {
    if (refresh) this.invalidate();
    const cached = this.listed;
    if (cached && this.now() >= cached.at && this.now() - cached.at < 1000)
      return Promise.resolve(cached);
    if (this.pending) return this.pending;
    const request = this.collect(refresh, this.generation).finally(() => {
      if (this.pending === request) this.pending = undefined;
    });
    this.pending = request;
    return request;
  }

  private active(entry: CatalogEntry): boolean {
    try {
      return (
        this.generation === entry.generation &&
        this.listed?.byName.get(entry.name)?.binding === entry.binding &&
        entry.source.tools?.() !== undefined
      );
    } catch {
      return false;
    }
  }

  current(entry: CatalogEntry): boolean {
    return this.mode(entry.name) !== "off" && this.active(entry);
  }

  async entry(name: string): Promise<CatalogEntry | undefined> {
    const entry = (await this.listing()).byName.get(name);
    return entry && this.current(entry) ? entry : undefined;
  }

  validate(entry: CatalogEntry, args: unknown): void {
    if (!this.current(entry)) throw new Error("The tool is no longer available.");
    try {
      checkArguments(entry.schema, args === undefined ? {} : args);
    } catch (error) {
      this.activity.reject(entry.name);
      throw error;
    }
  }

  private async info(entry: CatalogEntry, fresh = false): Promise<AppToolInfo | undefined> {
    const cached = this.described.get(entry.binding);
    if (!fresh && cached && this.now() >= cached.at && this.now() - cached.at < 60_000)
      return cached.info;
    try {
      const info = (await deadline(entry.apps.describe([entry.name]), this.waitMs))?.get(
        entry.name,
      );
      if (!info || !this.active(entry)) return;
      const safe = { ...info, title: this.clean(info.title), toolkit: this.clean(info.toolkit) };
      this.described.set(entry.binding, { at: this.now(), info: safe });
      return safe;
    } catch {
      return;
    }
  }

  private async row(entry: CatalogEntry): Promise<CatalogRow> {
    const info = await this.info(entry);
    return {
      name: entry.name,
      toolkit: info?.toolkit ?? toolkitOf(entry.name),
      title: info?.title ?? entry.name,
      description: entry.description,
      readOnly: isReadOnly(info?.hints),
      known: info?.hints !== undefined,
      source: info?.toolkit ?? toolkitOf(entry.name),
    };
  }

  /** Skills of every source that carries them. */
  skills(): CatalogSkill[] {
    return this.sources
      .flatMap((source) => source.skills?.() ?? [])
      .filter((skill) => !this.reserved.has(skill.name));
  }

  /** Whether a connection is on: its source answers with tools. */
  isOpen(connection: string): boolean {
    return this.sources.some((s) => s.connection === connection && s.tools?.() !== undefined);
  }

  /** The connections that can be turned on: the sources that name one. */
  connections(): string[] {
    const out: string[] = [];
    for (const s of this.sources) {
      if (s.connection !== undefined && !out.includes(s.connection)) out.push(s.connection);
    }
    return out;
  }

  private async find(
    query: string,
    toolkit?: string,
    visible?: (row: CatalogRow) => boolean,
    owner = false,
    refresh = false,
  ) {
    const snapshot = await this.listing(refresh);
    const modes = this.modes();
    const restricted = new Map<CatalogSource, ReadonlySet<string>>();
    if (visible) {
      for (const source of this.sources)
        if (source.herderTools) restricted.set(source, source.herderTools());
    }
    const entries = snapshot.entries.filter(
      (e) =>
        owner ||
        (toolMode(modes, e.name) !== "off" && restricted.get(e.source)?.has(e.name) !== false),
    );
    const ranked = await this.retrieval.rank(
      this.clean(query),
      entries,
      this.offSource(query) === undefined,
    );
    const matched = ranked.names.flatMap((name) => snapshot.byName.get(name) ?? []);
    const wanted = toolkit?.toLowerCase();
    const kept: CatalogRow[] = [];
    let seen = 0;
    const limit = owner || !query.trim() || ranked.strategy === "lexical" ? SEARCH_MAX : 8;
    while (kept.length < limit && seen < matched.length) {
      const batch = matched.slice(seen, seen + limit);
      const rows = await pool(
        batch.map((entry) => () => this.row(entry)),
        8,
      );
      seen += batch.length;
      for (const row of rows) {
        if (wanted !== undefined && !row.toolkit.toLowerCase().includes(wanted)) continue;
        if (!visible || visible(row)) kept.push(row);
      }
    }
    if (snapshot.entries[0] && snapshot.entries[0].generation !== this.generation)
      throw new Error("Connections changed. Search again.");
    const total = wanted !== undefined ? kept.length : kept.length + matched.length - seen;
    return {
      snapshot,
      rows: kept.slice(0, limit),
      total,
      strategy: ranked.strategy,
      indexed: ranked.indexed,
    };
  }

  /** Filter before the cut, and describe only as many candidates as the answer needs. */
  async search(
    query: string,
    toolkit?: string,
    visible?: (row: CatalogRow) => boolean,
  ): Promise<{ rows: CatalogRow[]; total: number }> {
    const { rows, total } = await this.find(query, toolkit, visible);
    return { rows, total };
  }

  cacheable(entry: CatalogEntry, readOnly: boolean): boolean {
    return (
      readOnly &&
      entry.apps.preflight === undefined &&
      !/^(DOCS_|COMPOSIO_|MIJIA_|WECOM_|DINGTALK_)/i.test(entry.name)
    );
  }

  /** Only the desktop owner's directory includes blocked tools. */
  async directory(query = "", refresh = false): Promise<ToolDirectory> {
    const { snapshot, rows, total, strategy, indexed } = await this.find(
      query,
      undefined,
      undefined,
      true,
      refresh,
    );
    const modes = this.modes();
    return {
      sources: snapshot.sources,
      total,
      strategy,
      indexed,
      rows: rows.map((row) => {
        const entry = snapshot.byName.get(row.name);
        return {
          ...row,
          ...this.activity.stats(row.name),
          mode: toolMode(modes, row.name),
          cacheable: !!entry && this.cacheable(entry, row.readOnly),
        };
      }),
    };
  }

  /** The connections that are on, from the same snapshot as search. */
  async openSources(skillAllowed?: (skill: CatalogSkill) => boolean): Promise<string[]> {
    const { entries } = await this.listing();
    const modes = this.modes();
    const lines: string[] = [];
    for (const source of this.sources) {
      const count = entries.filter(
        (t) => t.source === source && toolMode(modes, t.name) !== "off",
      ).length;
      if (count === 0) continue;
      const name = source.connection ?? "always on";
      lines.push(`- ${name}: ${count} ${count === 1 ? "tool" : "tools"}`);
    }
    for (const skill of this.skills())
      if (!skillAllowed || skillAllowed(skill))
        lines.push(`- skill: ${skill.name} (${skill.toolkit})`);
    return lines;
  }

  /**
   * The connection that covers a query but is off, so a search that finds nothing can point at it
   * (ADR 0110).
   */
  offSource(query: string): string | undefined {
    const wanted = words(query);
    if (wanted.length === 0) return undefined;
    for (const source of this.sources) {
      if (source.connection === undefined) continue;
      try {
        if (source.tools?.() !== undefined) continue;
      } catch {
        continue;
      }
      const name = source.connection.toLowerCase();
      if (source.reservedNames?.includes(query)) return source.connection;
      if (wanted.some((w) => name.includes(w) || w.includes(name))) return source.connection;
    }
    return undefined;
  }

  /** `tool_show` of a tool: what the source knows, its schema and the notes about it. */
  async show(name: string, herder = false): Promise<CatalogShown | undefined> {
    const entry = await this.entry(name);
    if (entry === undefined || (herder && entry.source.herderTools?.().has(name) === false))
      return undefined;
    const row = await this.row(entry);
    if (!this.current(entry)) return undefined;
    const note = this.noteAbout(name);
    const hints = (await this.info(entry))?.hints;
    const raw = JSON.stringify(entry.schema);
    if (!this.current(entry)) return;
    return {
      ...row,
      schema: raw && this.clean(raw) === raw ? entry.schema : { description: "Schema unavailable" },
      ...(hints === undefined ? {} : { hints }),
      ...(note === undefined ? {} : { notes: this.clean(note) }),
    };
  }

  /** The source's notes that mention this tool, so they are read when the tool is. */
  private noteAbout(name: string): string | undefined {
    const wanted = name.toLowerCase();
    const lines = this.notes().filter((line) => line.toLowerCase().includes(wanted));
    return lines.length === 0 ? undefined : lines.join("\n");
  }

  /**
   * `tool_show` of a skill: its `SKILL.md`, or one file it names under `references/`. The digest
   * from the first read is checked on the next, so a file changed under a running conversation is
   * refused instead of half-followed.
   */
  async readSkill(name: string, path?: string): Promise<CatalogFile | string> {
    const skill = this.skills().find((s) => s.name === name);
    if (skill === undefined) {
      const known = this.skills().map((s) => s.name);
      return `no skill named ${name}; the skills are: ${known.join(", ") || "none"}`;
    }
    if (path !== undefined && !isInside(path)) {
      return "a skill file is named relative to the skill's folder, without ..";
    }
    const file = path === undefined ? skill.path : beside(skill.path, path);
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return `the skill ${name} has no file ${path ?? "SKILL.md"}`;
    }
    const digest = sha256(text);
    const known = this.digests.get(file);
    if (known !== undefined && known !== digest) {
      return `${path ?? "SKILL.md"} of the skill ${name} changed since it was read; it is not followed half-changed. Ask the owner to look at the plugin.`;
    }
    this.digests.set(file, digest);
    return {
      path: file,
      text: text.length > FILE_READ_MAX ? `${text.slice(0, FILE_READ_MAX)}\n… (cut)` : text,
      sha256: digest,
      size: statSync(file).size,
    };
  }

  /** Direct Herder reads check the current provider's hints again at dispatch. */
  async call(
    name: string,
    args: unknown,
    authorize?: (info: AppToolInfo) => boolean,
  ): Promise<unknown> {
    const entry = await this.entry(name);
    if (entry === undefined) throw new Error(`unknown tool ${name}`);
    this.validate(entry, args);
    const info = await this.info(entry, true);
    if (!info || !isReadOnly(info.hints) || !this.current(entry) || (authorize && !authorize(info)))
      throw new Error("This tool is unavailable for a direct read.");
    return this.activity.record([name], () => entry.apps.call(name, args));
  }
}

function toolkitOf(name: string): string {
  const cut = name.indexOf("_");
  return cut <= 0 ? name.toLowerCase() : name.slice(0, cut).toLowerCase();
}

/** Runs the tasks a few at a time: describing 40 tools one after another is 40 round trips. */
async function pool<T>(tasks: (() => Promise<T>)[], width: number): Promise<T[]> {
  const out: T[] = new Array(tasks.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next;
      next += 1;
      const task = tasks[i];
      if (task === undefined) return;
      out[i] = await task();
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, tasks.length) }, worker));
  return out;
}

/** Whether a path stays inside a skill's folder: relative, no `..`, no drive or root. */
function isInside(path: string): boolean {
  if (path.startsWith("/") || path.startsWith("\\") || /^[a-z]:/i.test(path)) return false;
  return !path.split(/[\\/]+/).includes("..");
}

/** A path in a skill's folder, beside its `SKILL.md` (either separator, on any OS). */
function beside(skillPath: string, path: string): string {
  return join(dirname(skillPath), ...path.replace(/^\.\//, "").split(/[\\/]+/));
}

export const TOOL_SEARCH = "tool_search";
export const TOOL_SHOW = "tool_show";
export const TOOL_CALL = "tool_call";

export const TOOL_SEARCH_TOOL = {
  name: TOOL_SEARCH,
  description:
    "Find a tool by name or intent using local search. Up to 40 lines of name, toolkit, whether " +
    "it is read-only, and one line. Call it before saying you cannot do something. A query that " +
    "names a service that is off says so, and connection_open turns it on. With no query it " +
    "lists the connections that are on now.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "words to look for, e.g. 'gmail send' or '小红书'" },
      toolkit: { type: "string", description: "only tools of this toolkit" },
    },
    additionalProperties: false,
  },
} as const;

export const TOOL_SHOW_TOOL = {
  name: TOOL_SHOW,
  description:
    "One tool's description, schema and the source's notes on using it; for a skill its " +
    "SKILL.md, or one file it names, with the file's SHA-256. Needed only when the arguments are " +
    "not obvious.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string" },
      path: { type: "string", description: "a file a skill names, relative to the skill's folder" },
    },
    required: ["name"],
    additionalProperties: false,
  },
} as const;

export const TOOL_CALL_TOOL = {
  name: TOOL_CALL,
  description:
    "Run one tool of the catalog with its arguments. The owner's rules decide as usual, so a tool " +
    "that changes something may wait for the owner.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string" },
      args: { type: "object", description: "the tool's arguments" },
    },
    required: ["name"],
    additionalProperties: false,
  },
} as const;

/** `tool_call`'s answer, cut like a plugin's (ADR 0094). */
export const CALL_READ_MAX = 20_000;

/** The text of an MCP tools/call result, cut, or its JSON. */
export function resultText(result: unknown): string {
  const parts = (result as { content?: { type?: string; text?: unknown }[] } | null)?.content;
  if (Array.isArray(parts)) {
    const text = parts
      .filter((p) => p.type === "text" && typeof p.text === "string")
      .map((p) => p.text as string)
      .join("\n");
    if (text !== "") return cut(text);
    return cut(JSON.stringify(result, null, 2));
  }
  return cut(typeof result === "string" ? result : JSON.stringify(result, null, 2));
}

function cut(text: string): string {
  return text.length > CALL_READ_MAX
    ? `${text.slice(0, CALL_READ_MAX)}\n… (${text.length - CALL_READ_MAX} more characters left out)`
    : text;
}

/** `<path> (<size> bytes, sha256 <hex>)` above a skill's file text. */
export function fileText(file: CatalogFile): string {
  return `${file.path} (${file.size} bytes, sha256 ${file.sha256})\n\n${file.text}`;
}

export function connectionHint(connection: string): string {
  return connection === "米家"
    ? "only the owner can connect it in 应用连接 → 发现与扩展 → 米家"
    : "connection_open turns it on";
}

/** `tool_search`'s answer, the same words for the gateway and the Herder. */
export function searchAnswer(
  query: string,
  found: { rows: readonly CatalogRow[]; total: number },
  open: readonly string[],
  off: string | undefined,
  toolkit?: string,
): string {
  if (query.trim() === "" && toolkit === undefined) {
    return open.length === 0
      ? "No connection is on. connection_open turns one on."
      : `On now:\n${open.join("\n")}`;
  }
  if (found.rows.length > 0) {
    const shown = found.rows.map(rowLine).join("\n");
    return found.rows.length < found.total
      ? `${shown}\n… ${found.total - found.rows.length} more; add a word`
      : shown;
  }
  if (off !== undefined) {
    return `No tool matches "${query}" because ${off} is off; ${connectionHint(off)}.`;
  }
  return toolkit === undefined
    ? `No tool matches "${query}". Try one word, or tool_search with no query to see what is on.`
    : `No tool in the toolkit ${toolkit} matches "${query}".`;
}

/** `tool_show`'s answer for a tool. */
export function showAnswer(shown: CatalogShown): string {
  const may = shown.readOnly
    ? ", read-only"
    : shown.known
      ? ", write"
      : ", no hints: neither you nor a task may call it";
  return [
    `${shown.title} (${shown.name}, ${shown.toolkit}${may})`,
    shown.description,
    "",
    "Arguments:",
    JSON.stringify(shown.schema, null, 2).slice(0, SHOW_SCHEMA_MAX),
    ...(shown.notes === undefined ? [] : ["", "Notes:", shown.notes]),
  ].join("\n");
}

/** How much of a tool's schema `tool_show` prints. */
export const SHOW_SCHEMA_MAX = 4_000;
