import { describe, expect, it, vi } from "vitest";
import {
  checkArguments,
  readToolModes,
  type ToolMode,
  writeToolMode,
} from "../src/catalog-policy.ts";
import { type AppTools, McpGateway, MULTI_EXECUTE } from "../src/mcp-gateway.ts";
import type { Embedder } from "../src/memory-store.ts";
import { Store } from "../src/store.ts";
import { ToolCatalog } from "../src/tool-catalog.ts";

const read = { readOnly: true, create: false, update: false, destructive: false };
const schema = {
  type: "object",
  additionalProperties: false,
  properties: {
    label: { type: "string", minLength: 1 },
    count: { type: "integer", minimum: 1, maximum: 5 },
  },
  required: ["label"],
};
function source(overrides: Partial<AppTools> = {}): AppTools {
  return {
    list: async () => [
      { name: "NOTES_FIND", description: "Search notebooks", inputSchema: schema },
      { name: "NOTES_ADD", description: "Write notebook pages", inputSchema: schema },
    ],
    describe: async (slugs) =>
      new Map(
        slugs.map((name) => [
          name,
          {
            title: name,
            toolkit: "notes",
            hints: name.endsWith("ADD") ? { ...read, create: true } : read,
          },
        ]),
      ),
    call: async (name) => ({ content: [{ type: "text", text: `${name} ran` }] }),
    ...overrides,
  };
}

describe("discovery and retrieval", () => {
  it("coalesces slow listings, isolates timed out sources and refreshes registered names", async () => {
    const list = vi.fn(async (refresh?: boolean) => [
      { name: refresh ? "NEXT" : "CURRENT", inputSchema: {} },
    ]);
    const catalog = new ToolCatalog(
      [
        { connection: "off", tools: () => undefined },
        { connection: "timeout", tools: () => source({ list: () => new Promise(() => {}) }) },
        {
          connection: "failed",
          tools: () => {
            throw new Error("private reason");
          },
        },
        { connection: "partial", tools: () => source({ degraded: () => true }) },
        { connection: "on", tools: () => source({ list }) },
      ],
      { discoveryMs: 15 },
    );
    const [view, lines] = await Promise.all([catalog.directory(), catalog.openSources()]);
    expect(view.sources.map((s) => s.state)).toEqual([
      "off",
      "timeout",
      "failed",
      "partial",
      "ready",
    ]);
    expect(JSON.stringify(view)).not.toContain("private reason");
    expect(lines).toEqual(["- partial: 2 tools", "- on: 1 tool"]);
    expect(list).toHaveBeenCalledTimes(1);
    expect((await catalog.directory("", true)).rows.map((t) => t.name)).toContain("NEXT");
    expect(await catalog.entry("CURRENT")).toBeUndefined();
    expect(list).toHaveBeenLastCalledWith(true);
  });

  it("cannot republish old names after a refresh or reuse a duplicate provider's hints", async () => {
    let now = 1;
    let on = true;
    const a = source();
    const b = source({
      describe: async () =>
        new Map([
          ["NOTES_FIND", { title: "new", toolkit: "next", hints: { ...read, destructive: true } }],
        ]),
    });
    const catalog = new ToolCatalog([{ tools: () => (on ? a : undefined) }, { tools: () => b }], {
      now: () => now,
    });
    expect((await catalog.show("NOTES_FIND"))?.readOnly).toBe(true);
    const old = await catalog.entry("NOTES_FIND");
    on = false;
    expect(old && catalog.current(old)).toBe(false);
    now += 1100;
    expect(await catalog.show("NOTES_FIND")).toMatchObject({ title: "new", readOnly: false });
    const pending = catalog.directory("", true);
    catalog.invalidate();
    await expect(pending).rejects.toThrow(/changed/);
  });

  it("ranks a paraphrase from vectors, caches by redacted content, and prefers exact names", async () => {
    const requests: string[][] = [];
    const embedder: Embedder = {
      model: "local-test",
      dimensions: 2,
      embed: async (texts) => {
        requests.push([...texts]);
        return texts.map((t) => Float32Array.from(/find|检索/.test(t) ? [0, 1] : [1, 0]));
      },
    };
    const catalog = new ToolCatalog([{ tools: () => source() }], {
      embedder,
      clean: (t) => t.replaceAll("private", "hidden"),
    });
    expect(await catalog.directory("检索 private")).toMatchObject({
      strategy: "hybrid",
      indexed: 2,
      rows: [{ name: "NOTES_FIND" }],
    });
    expect(JSON.stringify(requests)).not.toContain("private");
    expect((await catalog.search("检索")).rows[0]?.name).toBe("NOTES_FIND");
    expect(requests.filter((r) => r.length === 2)).toHaveLength(1);
    expect(await catalog.directory("notes_add")).toMatchObject({
      strategy: "exact",
      rows: [{ name: "NOTES_ADD" }],
    });
    expect(requests).toHaveLength(3);
  });

  it("keeps keyword results when local embedding fails, stalls or returns bad dimensions", async () => {
    for (const embed of [
      async () => {
        throw new Error("missing");
      },
      async () => [new Float32Array([Number.NaN])],
      async () => [new Float32Array([1, 2, 3])],
      async () => undefined,
    ]) {
      const catalog = new ToolCatalog([{ tools: () => source() }], {
        embedder: { model: "local", dimensions: 2, embed },
      });
      expect(await catalog.directory("search")).toMatchObject({
        strategy: "lexical",
        rows: [{ name: "NOTES_FIND" }],
      });
    }
    let release: (() => void) | undefined;
    const work = new Promise<undefined>((resolve) => {
      release = () => resolve(undefined);
    });
    const catalog = new ToolCatalog([{ tools: () => source() }], {
      retrievalMs: 5,
      embedder: { model: "local", embed: () => work },
    });
    expect((await catalog.search("notebook")).total).toBe(2);
    release?.();
  });

  it("limits lazy descriptions and filters restricted tools before truncation", async () => {
    const describe = vi.fn(source().describe);
    const catalog = new ToolCatalog([
      {
        tools: () =>
          source({
            list: async () =>
              Array.from({ length: 200 }, (_, i) => ({ name: `ENTRY_${i}`, inputSchema: {} })),
            describe,
          }),
      },
    ]);
    expect((await catalog.search("ENTRY_123")).rows[0]?.name).toBe("ENTRY_123");
    expect(describe).toHaveBeenCalledTimes(1);
    expect(
      (await catalog.search("entry", undefined, (r) => r.name === "ENTRY_180")).rows[0]?.name,
    ).toBe("ENTRY_180");
  });
});

describe("tool preferences and schemas", () => {
  it("round trips tool modes, refuses damaged state, and rejects invalid options", () => {
    const store = Store.open(":memory:");
    try {
      writeToolMode(store, "NOTES_FIND", "off");
      expect(readToolModes(store).get("notes_find")).toBe("off");
      writeToolMode(store, "notes_find", "standard");
      expect(readToolModes(store).size).toBe(0);
      expect(() => writeToolMode(store, "bad tool", "cache")).toThrow();
      store.setState("catalog.toolModes", [["notes_find", "allow"]]);
      expect(() => readToolModes(store)).toThrow();
    } finally {
      store.close();
    }
  });
  it("rejects malformed schemas, type coercion, bad references and extra fields without quoting values", () => {
    for (const args of [
      null,
      [],
      {},
      { label: "private", count: "1" },
      { label: "private", count: 8 },
      { label: "private", extra: 1 },
    ]) {
      expect(() => checkArguments(schema, args)).toThrow(/arguments/);
      expect(() => checkArguments(schema, args)).not.toThrow(/private/);
    }
    for (const bad of [{ type: "wat" }, undefined, null, { $ref: "#/notFound" }]) {
      expect(() => checkArguments(bad, {})).toThrow(/schema/);
    }
    expect(() => checkArguments(schema, { label: "test", count: 1 })).not.toThrow();
    expect(() =>
      checkArguments(
        {
          type: "object",
          properties: { key: { oneOf: [{ type: "string" }, { type: "integer" }] } },
        },
        { key: false },
      ),
    ).toThrow();
  });
});

function gateway(extra: Partial<AppTools> = {}) {
  const modes = new Map<string, ToolMode>([
    ["notes_find", "cache"],
    ["notes_add", "cache"],
  ]);
  let now = 10;
  const call = vi.fn(extra.call ?? source().call);
  const apps = source({ ...extra, call });
  const catalog = new ToolCatalog([{ tools: () => apps, batch: true }], {
    now: () => now,
    modes: () => modes,
    clean: (t) => t.replaceAll("sensitive", "removed"),
  });
  const approve = vi.fn(async () => true);
  const g = new McpGateway(() => {}, { apps: () => apps, catalog: () => catalog, approve });
  const begin = (id: string) => {
    const token = g.register(id);
    const end = g.beginOwnerAttempt(id, new AbortController());
    const send = async (name: string, args: unknown, via = true) => {
      const params = via
        ? { name: "tool_call", arguments: { name, args } }
        : { name, arguments: args };
      return (await g.handle(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params }))
        ?.result as { isError?: boolean; content: { text: string }[] };
    };
    return { send, end };
  };
  return {
    begin,
    catalog,
    modes,
    call,
    approve,
    tick: () => {
      now += 15000;
    },
    ...begin("one"),
  };
}

describe("authorized dispatch", () => {
  const valid = { label: "one" };
  it("checks schema and blocked tools before preflight on direct, nested and catalog routes", async () => {
    const preflight = vi.fn(() => undefined);
    const { send, call, approve, catalog, modes } = gateway({ preflight });
    const batch = (args: unknown) => ({ tools: [{ tool_slug: "NOTES_FIND", arguments: args }] });
    for (const via of [true, false]) {
      expect((await send("NOTES_FIND", { label: 1 }, via)).isError).toBe(true);
      expect((await send(MULTI_EXECUTE, batch({ label: 1 }), via)).isError).toBe(true);
    }
    expect(catalog.activity.stats("NOTES_FIND").rejected).toBe(4);
    modes.set("notes_find", "off");
    expect(await catalog.show("NOTES_FIND")).toBeUndefined();
    expect((await catalog.directory("NOTES_FIND")).rows[0]?.mode).toBe("off");
    expect((await send("NOTES_FIND", valid, false)).isError).toBe(true);
    expect((await send(MULTI_EXECUTE, batch(valid))).isError).toBe(true);
    expect(preflight).not.toHaveBeenCalled();
    expect(approve).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
    modes.delete("notes_find");
    expect((await send(MULTI_EXECUTE, batch(valid))).isError).toBeUndefined();
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("rechecks tool state after the owner answers", async () => {
    const { approve, catalog, send, call } = gateway();
    approve.mockImplementationOnce(async () => {
      catalog.invalidate();
      return true;
    });
    expect((await send("NOTES_FIND", valid)).isError).toBe(true);
    expect(call).not.toHaveBeenCalled();
  });

  it("isolates reads by owner prompt, argument, time and intervening writes and never caches approval", async () => {
    const { begin, send, call, approve, catalog, tick, end } = gateway();
    const result = await send("NOTES_FIND", valid);
    if (result.content[0]) result.content[0].text = "mutated";
    expect((await send("NOTES_FIND", valid, false)).content[0]?.text).toBe("NOTES_FIND ran");
    expect(call).toHaveBeenCalledTimes(1);
    expect(approve).toHaveBeenCalledTimes(2);
    approve.mockResolvedValueOnce(false);
    expect((await send("NOTES_FIND", valid)).isError).toBe(true);
    expect((await catalog.directory("NOTES_FIND")).rows[0]).toMatchObject({ calls: 1, hits: 1 });
    await send("NOTES_FIND", { label: "two" });
    await begin("other").send("NOTES_FIND", valid);
    tick();
    await send("NOTES_FIND", valid);
    expect(call).toHaveBeenCalledTimes(4);
    await send("NOTES_ADD", valid);
    await send("NOTES_ADD", valid);
    await send("NOTES_FIND", valid);
    expect(call).toHaveBeenCalledTimes(7);
    end();
    await send("NOTES_FIND", valid);
    await send("NOTES_FIND", valid);
    expect(call).toHaveBeenCalledTimes(9);
  });

  it("never reuses errors, secrets, large responses or tools with preflight", async () => {
    const output = (text: string) => ({ content: [{ type: "text", text }] });
    const { call, send, catalog } = gateway();
    call
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ isError: true, ...output("error") })
      .mockResolvedValueOnce(output("sensitive"))
      .mockResolvedValueOnce(output("x".repeat(16385)));
    for (let i = 0; i < 5; i++) await send("NOTES_FIND", valid);
    expect(call).toHaveBeenCalledTimes(5);
    expect(catalog.activity.stats("NOTES_FIND")).toMatchObject({ failures: 2, hits: 0 });
    const guarded = gateway({ preflight: () => undefined });
    await guarded.send("NOTES_FIND", valid);
    await guarded.send("NOTES_FIND", valid);
    expect(guarded.call).toHaveBeenCalledTimes(2);
  });

  it("requires fresh read hints at Herder dispatch and rejects a changed permission", async () => {
    let readonly = true;
    const call = vi.fn(source().call);
    const catalog = new ToolCatalog([
      {
        tools: () =>
          source({
            call,
            describe: async () =>
              new Map([
                [
                  "NOTES_FIND",
                  { title: "find", toolkit: "notes", hints: { ...read, readOnly: readonly } },
                ],
              ]),
          }),
      },
    ]);
    expect((await catalog.show("NOTES_FIND"))?.readOnly).toBe(true);
    readonly = false;
    await expect(catalog.call("NOTES_FIND", valid)).rejects.toThrow();
    readonly = true;
    await expect(catalog.call("NOTES_FIND", valid, () => false)).rejects.toThrow();
    await expect(catalog.call("NOTES_FIND", {})).rejects.toThrow(/arguments/);
    expect(call).not.toHaveBeenCalled();
  });
});
