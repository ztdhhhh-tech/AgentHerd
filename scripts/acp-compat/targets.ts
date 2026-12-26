import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Agents } from "../../packages/host/src/agents.ts";
import { AGENTS } from "../../packages/host/src/catalog.ts";
import { builtinProfile } from "../../packages/host/src/profiles.ts";
import { RuntimeStore } from "../../packages/host/src/runtimes.ts";
import type { AgentProfile } from "../../packages/protocol/src/index.ts";
import { redact } from "../../packages/rules/src/redact.ts";
import { mockTarget } from "./fixtures.ts";
import { type Check, checks } from "./report.ts";

export const fixtures = ["mock", "mock-minimal", "mock-qwen", "mock-zcode"] as const;
export const builtins = AGENTS.map((d) => d.id);
const installed = new Agents({
  bundled: new RuntimeStore(fileURLToPath(new URL("../../apps/desktop/agents/", import.meta.url))),
  onChange() {},
});
type Fixture = (typeof fixtures)[number];

type Launch =
  | { source: "fixture"; id: Fixture }
  | { source: "builtin"; id: string; bin?: string; bundledVersion?: string }
  | { source: "custom"; id: string; command: string[]; mode?: string; prompt: boolean };

export type Target = Launch & {
  loopback: boolean;
  model?: string;
  required: Check[];
};

const base: Check[] = ["initialize", "newSession", "cleanup"];

export function namedTarget(id: string): Target {
  const fixture = fixtures.find((x) => x === id);
  if (fixture) {
    if (fixture === "mock-minimal") {
      return { source: "fixture", id: fixture, loopback: false, required: [...base, "prompt"] };
    }
    return {
      source: "fixture",
      id: fixture,
      loopback: false,
      model: "compat-model",
      required: [...checks],
    };
  }
  const def = AGENTS.find((d) => d.id === id);
  if (!def) throw new Error("Unknown agent. Use --list or --profile.");
  const found = installed.find(id);
  const loopback = id === "qwen" || id === "pi" || id === "codex";
  const required = [...base];
  if (def.mode || def.initialMode) required.push("mode");
  if (id === "qwen") required.push("model");
  if (loopback) required.push("prompt", "mcp", "cancel", "loadSession", "continue");
  return {
    source: "builtin",
    id,
    required,
    loopback,
    ...(found ? { bin: resolve(found.path) } : {}),
    ...(found?.version && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(found.version)
      ? { bundledVersion: found.version }
      : {}),
    ...(id === "qwen" ? { model: "acp-compat" } : {}),
  };
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function word(value: unknown): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\r\n\0]/.test(value)
  );
}

/** A test manifest is not an AgentHerd config file. It cannot opt into mock approvals. */
export function readTarget(file: string): Target {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("Cannot read profile JSON.");
  }
  const fields = ["id", "command", "mode", "model", "loopback", "prompt", "required"];
  if (!object(value) || Object.keys(value).some((k) => !fields.includes(k))) {
    throw new Error(
      "Invalid profile. Allowed fields: id, command, mode, model, loopback, prompt, required.",
    );
  }
  const { id, command, model, mode, loopback = false, prompt = false, required = [] } = value;
  if (
    typeof id !== "string" ||
    !/^[a-z][a-z0-9-]{0,47}$/.test(id) ||
    redact(id) !== id ||
    [...fixtures, ...builtins, "runtime"].includes(id)
  ) {
    throw new Error("Invalid or reserved profile id. Use a short lowercase label.");
  }
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    !command.every((s: unknown) => typeof s === "string" && !/[\r\n\0]/.test(s)) ||
    !command[0].trim()
  )
    throw new Error("Expected a non-empty executable and argument array.");
  if (
    typeof loopback !== "boolean" ||
    typeof prompt !== "boolean" ||
    (model !== undefined && !word(model)) ||
    (mode !== undefined && !word(mode))
  )
    throw new Error("Invalid model, mode, prompt or loopback setting.");
  if (!Array.isArray(required) || !required.every((item) => checks.includes(item))) {
    throw new Error("Unknown required check.");
  }
  const args: string[] = command.slice();
  const exe = args[0] ?? "";
  if (!isAbsolute(exe) && /[\\/]/.test(exe)) args[0] = resolve(dirname(file), exe);
  const must = new Set<Check>([...base, ...required]);
  if (mode) must.add("mode");
  if (model) must.add("model");
  if (loopback || prompt) must.add("prompt");
  return {
    source: "custom",
    id,
    command: args,
    loopback,
    prompt,
    required: [...must],
    ...(mode ? { mode } : {}),
    ...(model ? { model } : {}),
  };
}

export function profileFor(target: Target, dir: string): AgentProfile | undefined {
  if (target.source === "fixture") return mockTarget(dir, target.id);
  if (target.source === "builtin") {
    if (!target.bin || !existsSync(target.bin)) return;
    return builtinProfile(target.id, target.bin);
  }
  return {
    id: target.id,
    name: target.id,
    command: target.command,
    env: {},
    exporter: null,
    ...(target.mode ? { mode: target.mode } : {}),
  };
}
