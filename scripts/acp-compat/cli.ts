import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { isEntry } from "../entry.ts";
import { type AgentResult, markdown, report, writeReport } from "./report.ts";
import { runRuntime } from "./runtime.ts";
import { builtins, fixtures, namedTarget, readTarget, type Target } from "./targets.ts";
import { runTarget } from "./worker.ts";

const usage = `Usage: pnpm acp:compat [options]
  --agent ID        Select a fixture or installed agent. Repeat to compare.
  --profile FILE    Add a trusted test profile (JSON). Repeat for multiple agents.
  --runtime         Also run the offline AgentHerd regression groups.
  --timeout-ms MS   Per-check deadline (default 15000, maximum 120000).
  --out DIR         Report directory (default out/acp-compat).
  --json            Print JSON instead of Markdown.
  --list            List known targets without starting agents.
  --help            Show this help.
Without targets only bundled test fixtures run. See docs/acp-compatibility.md.`;

export function options(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      agent: { type: "string", multiple: true },
      profile: { type: "string", multiple: true },
      runtime: { type: "boolean" },
      json: { type: "boolean" },
      list: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      out: { type: "string" },
      "timeout-ms": { type: "string" },
    },
  });
  const timeoutMs = Number(values["timeout-ms"] ?? 15000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new Error("--timeout-ms must be an integer between 1 and 120000.");
  }
  const targets: Target[] = [
    ...(values.agent ?? []).map(namedTarget),
    ...(values.profile ?? []).map(readTarget),
  ];
  if (!targets.length) targets.push(...fixtures.map(namedTarget));
  if (new Set(targets.map((t) => t.id)).size !== targets.length)
    throw new Error("Duplicate target id.");
  return {
    targets,
    timeoutMs,
    out: resolve(values.out ?? "out/acp-compat"),
    runtime: values.runtime,
    help: values.help,
    list: values.list,
    json: values.json,
  };
}

async function main(args: string[]) {
  let input: ReturnType<typeof options>;
  try {
    input = options(args);
  } catch (error) {
    // parseArgs may quote the original argument in its error. Do not print it.
    console.error(
      error instanceof Error && !("code" in error)
        ? error.message
        : "Invalid arguments. See --help.",
    );
    return 2;
  }
  if (input.help) {
    console.log(usage);
    return 0;
  }
  if (input.list) {
    console.log(
      `Fixtures: ${fixtures.join(", ")}\nBuilt-in CLI profiles (opt in): ${builtins.join(", ")}`,
    );
    return 0;
  }
  const agents: AgentResult[] = [];
  for (const target of input.targets) agents.push(await runTarget(target, input.timeoutMs));
  const result = report(agents, input.runtime ? await runRuntime() : []);
  writeReport(input.out, result);
  process.stdout.write(input.json ? `${JSON.stringify(result)}\n` : markdown(result));
  return result.ok ? 0 : 1;
}

if (isEntry(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      console.error("Compatibility runner or report output failed.");
      process.exitCode = 2;
    },
  );
}
