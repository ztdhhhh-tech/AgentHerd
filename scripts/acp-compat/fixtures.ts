import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { StdioMcpServer } from "../../packages/acp-client/src/index.ts";
import { builtinProfile, mockProfile } from "../../packages/host/src/profiles.ts";
import type { Expectation, ScriptOption } from "../../packages/mock-agent/src/index.ts";
import { type AgentProfile, ZCODE_BRIDGE_MIN_VERSION } from "../../packages/protocol/src/index.ts";

type MockTarget = "mock" | "mock-minimal" | "mock-qwen" | "mock-zcode";

// Put persistent choices first. The runner must check the selected id in the mock's
// permission diagnostic because the script's expect field only checks the outcome.
function approval(expect: Expectation, qwen: boolean) {
  const options: ScriptOption[] = qwen
    ? [
        { id: "proceed_always_project", kind: "allow_always", name: "Always in this project" },
        { id: "proceed_always_user", kind: "allow_always", name: "Always for this user" },
        { id: "proceed_once", kind: "allow_once", name: "Once" },
        { id: "cancel", kind: "reject_once", name: "Cancel" },
      ]
    : [
        { id: "allow_always", kind: "allow_always", name: "Allow always" },
        { id: "reject_always", kind: "reject_always", name: "Reject always" },
        { id: "allow_once", kind: "allow_once", name: "Allow once" },
        { id: "reject_once", kind: "reject_once", name: "Reject once" },
      ];
  return {
    request_permission: {
      toolCall: { id: `compat-${expect}`, kind: "read", title: "Read a synthetic sample" },
      options,
      expect,
      on_reject: "continue",
    },
  };
}

/** Only the mock CLI runs. Use the catalog's actual mode and version requirements. */
export function mockTarget(dir: string, id: MockTarget): AgentProfile {
  const path = resolve(dir, `${randomUUID()}.yaml`);
  const mock = mockProfile(path);
  const hello = [{ message: "ACP_COMPAT_OK" }, { end_turn: "end_turn" }];
  if (id === "mock-minimal") {
    const script = { name: id, reject_model: true, turns: [hello] };
    writeFileSync(path, JSON.stringify(script), { flag: "wx" });
    return { ...mock, id, name: id };
  }

  const qwen = id === "mock-qwen";
  const full = id === "mock";
  const script = {
    name: id,
    load_session: true,
    models: [{ value: "compat-model", name: "Compatibility model" }],
    steer: full,
    notes: full,
    agent_version: id === "mock-zcode" ? ZCODE_BRIDGE_MIN_VERSION : "0.0.0",
    ...(qwen
      ? { new_mode: "default", load_mode: "default", config_mode: "default" }
      : { set_mode: "confirm" }),
    turns: [
      hello,
      [approval("allow", qwen), { message: "ALLOW_ONCE_OK" }],
      [approval("deny", qwen), { message: "DENY_ONCE_OK" }],
      [{ mcp_call: { tool: "compat_echo", arguments: { text: "MCP_OK" } } }],
      [approval("cancelled", qwen)],
    ],
  };
  writeFileSync(path, JSON.stringify(script), { flag: "wx" });
  if (full) return { ...mock, ownModels: true, mode: "build" };
  const builtin = builtinProfile(qwen ? "qwen" : "zcode", process.execPath);
  if (!builtin) throw new Error(`Missing built-in profile for ${id}`);
  return { ...builtin, command: mock.command, env: mock.env };
}

/** The caller owns the private temporary directory containing the optional marker. */
export function mcpProbe(marker?: string): StdioMcpServer {
  const args = [fileURLToPath(new URL("./mcp-probe.mjs", import.meta.url))];
  if (marker !== undefined) {
    if (!isAbsolute(marker)) throw new Error("The MCP marker path must be absolute");
    args.push(marker);
  }
  return {
    name: "compat",
    command: process.execPath,
    args,
    env: [],
  };
}
