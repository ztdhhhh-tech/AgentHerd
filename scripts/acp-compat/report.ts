import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RuntimeCheck } from "./runtime.ts";

export const checks = [
  "initialize",
  "newSession",
  "mode",
  "model",
  "prompt",
  "allowOnce",
  "rejectOnce",
  "mcp",
  "mcpCall",
  "cancel",
  "loadSession",
  "continue",
  "cleanup",
] as const;
export type Check = (typeof checks)[number];
export type Status = "pass" | "fail" | "unsupported" | "unverified";
export interface Result {
  status: Status;
  reason: string;
  ms?: number;
}
export interface AgentResult {
  id: string;
  source: "fixture" | "builtin" | "custom";
  loopback: boolean;
  version?: string;
  bundledVersion?: string;
  protocolVersion?: number;
  capabilities?: { loadSession: boolean; images: boolean; steer: boolean; permissionNote: boolean };
  required: Check[];
  checks: Record<Check, Result>;
}

export function blank(
  target: Pick<AgentResult, "id" | "source" | "loopback" | "required">,
  reason = "not-run",
): AgentResult {
  const results = {} as Record<Check, Result>;
  for (const check of checks) results[check] = { status: "unverified", reason };
  // Never spread a launch manifest into an artifact. It may include sensitive arguments.
  const { id, source, loopback, required } = target;
  return { id, source, loopback, required, checks: results };
}

export function report(agents: AgentResult[], runtime: RuntimeCheck[]) {
  const counts = { pass: 0, fail: 0, unsupported: 0, unverified: 0 };
  const blockers: string[] = [];
  for (const agent of agents) {
    for (const check of checks) {
      const { status } = agent.checks[check];
      counts[status]++;
      if (status === "fail" || (status !== "pass" && agent.required.includes(check))) {
        blockers.push(`${agent.id}/${check}`);
      }
    }
  }
  for (const item of runtime) {
    if (item.status !== "pass" && item.status !== "unsupported")
      blockers.push(`runtime/${item.id}`);
  }
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    environment: { platform: process.platform, arch: process.arch, node: process.version },
    ok: agents.length > 0 && blockers.length === 0,
    counts,
    blockers,
    agents,
    runtime,
  };
}

export function markdown(data: ReturnType<typeof report>): string {
  const { agents, runtime, counts, environment } = data;
  const lines = [
    "# ACP compatibility",
    "",
    `${data.generatedAt} · ${environment.platform} ${environment.arch} · Node ${environment.node}`,
    "",
    `**${data.ok ? "PASS" : "FAIL"}** · ${counts.pass} passed · ${counts.fail} failed · ${counts.unsupported} unsupported · ${counts.unverified} unverified`,
    "",
    `| Check | ${agents.map((a) => a.id).join(" | ")} |`,
    `| --- | ${agents.map(() => "---").join(" | ")} |`,
  ];
  const row = (name: string, value: (a: AgentResult) => string) =>
    lines.push(`| ${name} | ${agents.map(value).join(" | ")} |`);
  row("Source", (a) => a.source + (a.loopback ? " + local model stub" : ""));
  row("ACP peer release", (a) => a.version ?? "unknown");
  if (agents.some((a) => a.bundledVersion)) row("Bundled release", (a) => a.bundledVersion ?? "—");
  row("ACP version", (a) => String(a.protocolVersion ?? "unknown"));
  for (const check of checks) row(check, (a) => a.checks[check].status);
  lines.push("", "A pass applies only to the checks run. A fixture does not qualify the real CLI.");
  for (const agent of agents) {
    lines.push("", `## ${agent.id}`, "", `Required checks · ${agent.required.join(", ")}`);
    if (agent.capabilities) {
      const names = Object.entries(agent.capabilities)
        .filter(([, on]) => on)
        .map(([k]) => k);
      lines.push(
        "",
        `Advertised capabilities · ${names.join(", ") || "none of the tracked capabilities"}`,
      );
    }
    lines.push("", "| Check | Result | Evidence | ms |", "| --- | --- | --- | ---: |");
    for (const check of checks) {
      const result = agent.checks[check];
      lines.push(`| ${check} | ${result.status} | ${result.reason} | ${result.ms ?? "—"} |`);
    }
  }
  if (runtime.length > 0) {
    lines.push(
      "",
      "## AgentHerd runtime",
      "",
      "Local regression tests, independent of the agent matrix.",
      "",
      "| Group | Result | Passed | Failed | Skipped |",
      "| --- | --- | ---: | ---: | ---: |",
    );
    for (const r of runtime)
      lines.push(`| ${r.id} | ${r.status} | ${r.passed} | ${r.failed} | ${r.skipped} |`);
  }
  if (data.blockers.length)
    lines.push("", "## Blocking checks", "", ...data.blockers.map((s) => `- ${s}`));
  return `${lines.join("\n")}\n`;
}

export function writeReport(dir: string, data: ReturnType<typeof report>): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of [
    ["report.json", `${JSON.stringify(data, null, 2)}\n`],
    ["report.md", markdown(data)],
  ] as const) {
    const tmp = join(dir, `.${randomUUID()}.tmp`);
    writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
    renameSync(tmp, join(dir, name));
  }
}
