// A local stdio MCP server with one fixed request and response. No agent input is echoed.
import { writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";

// Only the launcher chooses the path. A second session can mount the same probe.
const marker = process.argv[2];
let answeredInitialize = false;
let recorded = false;

function recordHandshake() {
  if (!answeredInitialize || recorded || !marker || !isAbsolute(marker)) return;
  try {
    writeFileSync(marker, "initialized", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST") throw new Error("Could not write the MCP initialization marker");
  }
  recorded = true;
}

const tool = {
  name: "compat_echo",
  description: "Confirm the compatibility probe.",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string", const: "MCP_OK" } },
    required: ["text"],
    additionalProperties: false,
  },
};

function resultFor(method, params) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "compat", version: "1.0.0" },
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: [tool] };
    case "tools/call":
      if (
        params?.name === tool.name &&
        params.arguments?.text === "MCP_OK" &&
        Object.keys(params.arguments).length === 1
      ) {
        return { content: [{ type: "text", text: "MCP_OK" }] };
      }
      return { isError: true, content: [{ type: "text", text: "Unexpected probe arguments" }] };
    default:
      return undefined;
  }
}

function send(id, body) {
  const line = `${JSON.stringify({ jsonrpc: "2.0", id, ...body })}\n`;
  return new Promise((resolve, reject) => {
    process.stdout.write(line, (error) => (error ? reject(error) : resolve()));
  });
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    await send(null, { error: { code: -32700, message: "Parse error" } });
    continue;
  }
  if (request?.id === undefined) {
    if (request?.jsonrpc === "2.0" && request.method === "notifications/initialized")
      recordHandshake();
    continue;
  }
  const result = resultFor(request.method, request.params);
  if (result === undefined) {
    await send(request.id, { error: { code: -32601, message: "Method not found" } });
    continue;
  }
  await send(request.id, { result });
  if (
    request.method === "initialize" &&
    request.jsonrpc === "2.0" &&
    (typeof request.id === "string" || typeof request.id === "number")
  ) {
    answeredInitialize = true;
  }
}
