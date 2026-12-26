import { isEntry } from "../entry.ts";
import { InputError } from "./inputs.ts";
import { options } from "./options.ts";
import { markdown, prior, report, writeReports } from "./report.ts";
import { run } from "./runner.ts";
import { EvaluationError } from "./types.ts";

const help = `Usage: pnpm agent:eval [options]
  --dataset FILE     Versioned JSON tasks (default evals/tasks.json)
  --case ID          Select a case, repeatable
  --replay FILE      Replay recorded turns through AgentHerd, repeatable
  --live             Enable explicitly named model or judge requests
  --model MODEL      Candidate model, repeatable
  --prompts FILE     Prompt definitions (default evals/prompts.json)
  --prompt ID        System prompt, repeatable (default first)
  --judge MODEL      Require a separate model verdict for each task
  --price MODEL=I,O  USD per million input and output tokens, repeatable
  --repeat N         Trials per task and variant (1–10)
  --concurrency N    Parallel cases (1–8, default offline 2, live 1)
  --max-requests N   Global candidate and judge request cap (1–10000, default 100)
  --timeout-ms MS    Deadline per attempt including judge (1–600000)
  --baseline FILE    Single-variant report.json to check for regressions
  --min-pass RATE    Minimum fraction of tasks passing (0–1, default 1)
  --out DIR          JSON, Markdown and HTML reports (default out/agent-evals)
  --json             Write JSON to stdout
  --list             List selected task ids without starting agents or models
  --help             Show this help
Default: offline reference replay. Live service: AGENTHERD_EVAL_BASE_URL and AGENTHERD_EVAL_API_KEY.
See docs/agent-evals.md for usage and scoring.`;

export async function main(args: string[]) {
  try {
    const plan = options(args);
    if (plan.action === "help") {
      console.log(help);
      return 0;
    }
    if (plan.action === "list") {
      console.log(plan.cases.map((c) => `${c.id}\t${c.turns.length} turn(s)`).join("\n"));
      return 0;
    }
    const baseline = prior(plan);
    const result = report(plan, await run(plan.candidates, plan.runOptions), baseline);
    writeReports(plan.out, result);
    process.stdout.write(plan.json ? `${JSON.stringify(result)}\n` : markdown(result));
    return result.ok ? 0 : 1;
  } catch (error) {
    // Never print rejected command-line arguments, file contents, provider errors or paths.
    console.error(
      error instanceof InputError
        ? error.message
        : error instanceof EvaluationError
          ? "Invalid model configuration. Check the evaluation service and key."
          : "Invalid arguments or report output. See --help.",
    );
    return 2;
  }
}

if (isEntry(process.argv[1], import.meta.url)) process.exitCode = await main(process.argv.slice(2));
