import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { mcpProbe } from "../acp-compat/fixtures.ts";

const init = {
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "probe", version: "1" },
  },
};
const ready = { method: "notifications/initialized" };
const echo = {
  id: 2,
  method: "tools/call",
  params: { name: "compat_echo", arguments: { text: "MCP_OK" } },
};

function markerPath() {
  const dir = mkdtempSync(join(tmpdir(), "acp-compat-mcp-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return join(dir, "probe marker");
}

function run(marker: string | undefined, ...messages: object[]) {
  const server = mcpProbe(marker);
  const input = messages
    .map((message) => JSON.stringify({ jsonrpc: "2.0", ...message }))
    .join("\n");
  const child = spawnSync(server.command, server.args, {
    input: `${input}\n`,
    encoding: "utf8",
    windowsHide: true,
    timeout: 3000,
  });
  expect(child.status).toBe(0);
  return child.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line): unknown => JSON.parse(line));
}

it("requires an initialize reply followed by an initialized notification in the same process", () => {
  const marker = markerPath();
  expect(run(marker, ready, init)).toMatchObject([
    { id: 1, result: { protocolVersion: "2025-06-18" } },
  ]);
  expect(run(marker, ready)).toEqual([]);
  run(marker, { method: "initialize" }, ready);
  run(marker, init, { ...ready, id: 2 });
  expect(existsSync(marker)).toBe(false);
  run(marker, init, ready);
  expect(readFileSync(marker, "utf8")).toBe("initialized");
});

it("accepts repeated handshakes without replacing a marker or an unrelated file", () => {
  const marker = markerPath();
  writeFileSync(marker, "keep");
  run(marker, init, ready, ready);
  run(marker, init, ready);
  expect(readFileSync(marker, "utf8")).toBe("keep");
});

it("serves only the fixed echo with or without the optional marker", () => {
  for (const marker of [undefined, markerPath()]) {
    const replies = run(marker, init, ready, echo, {
      ...echo,
      id: 3,
      params: { name: "compat_echo", arguments: { text: "unexpected input" } },
    });
    expect(replies).toMatchObject([
      { id: 1 },
      { id: 2, result: { content: [{ text: "MCP_OK" }] } },
      { id: 3, result: { isError: true } },
    ]);
    expect(JSON.stringify(replies)).not.toContain("unexpected input");
  }
});
