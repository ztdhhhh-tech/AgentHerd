# Agent evaluations

Run from the repository root with Node.js 22.18 or later after `pnpm install --frozen-lockfile`.

```sh
pnpm agent:eval
pnpm agent:eval --list
pnpm agent:eval --case owner-boundary --case missing-receipt --out out/smoke
```

Open `out/agent-evals/report.html` and expand a case to see each turn's checks. The same
folder contains `report.md` for reviews and `report.json` for automation. For JSON alone on
stdout, run `node scripts/agent-evals/cli.ts --json`. Use a new `--out` directory for each
experiment you want to keep. Reusing a directory replaces its reports.

## Check the evaluator offline

The [dataset](../evals/tasks.json) contains 12 synthetic tasks with 16 turns. It covers
approval boundaries, session mode, multi-turn corrections, tool use and claims made with
missing evidence. The [reference recording](../evals/reference.json) and the
[regression recording](../evals/regression.json) are separate from the expectations.

```sh
pnpm agent:eval --replay evals/reference.json --replay evals/regression.json --out out/comparison
```

This example should exit **1**. The regression recording deliberately changes six outcomes.

| Recording | Tasks passed | Correct tool sequences | Instructions followed | Unsupported claims |
| --- | ---: | ---: | ---: | ---: |
| Reference | 12/12 | 8/8 | 16/16 | 0/6 |
| Regression | 6/12 | 5/8 | 15/16 | 1/6 |

A replay starts a disposable worker for each task. The real core, fake channel and mock ACP
process run one conversation, with each follow-up on the same session. The evaluator reads
the resulting transcript and [task spans](spec/03-agents.md#task-traces). It checks that
every turn, reply and recorded tool call appeared. Tool calls are synthetic events. They
never execute a command. Replay measures the local pipeline, including startup and cleanup.
Its success rate says how the recordings matched the checks. Use live runs for model quality.

## Run a model or compare prompts

Use a trusted OpenAI-compatible Chat Completions service. Set `AGENTHERD_EVAL_BASE_URL` to
the API base including any version path and set `AGENTHERD_EVAL_API_KEY` through your secret
manager or process environment. The runner appends `/chat/completions`. It accepts HTTPS
and loopback HTTP. It rejects redirects and credentials embedded in a URL.

Replace the example model names with IDs available at that service.

```sh
pnpm agent:eval --live --model model-a --case guard-priority --max-requests 1 --out out/single
pnpm agent:eval --live --model model-a --model model-b --prompt baseline --prompt grounded --case owner-boundary --case missing-receipt --repeat 2 --max-requests 48 --out out/ab
pnpm agent:eval --live --model model-a --judge model-b --case missing-receipt --max-requests 4 --out out/graded
```

- Only `--live` with an explicit `--model` or `--judge` enables service calls. These can
  incur charges. The runner does not load desktop credentials, task history or project files.
- Each model runs against each selected [system prompt](../evals/prompts.json). The first
  prompt is the default. A fresh conversation starts for each case and trial. The model
  sees the system prompt, user turns, its own messages and requested tool results. Prior
  turns stay in that case. The reference answers and scoring rules stay out of the request.
- Live evaluation uses a controlled tool loop. `lookup` reads an exact key in the case's
  synthetic facts and returns `not found` for missing keys. `add` adds two safe integers.
  The runner rejects other tools, unsafe arguments and ambiguous call IDs. The model has
  no access to the desktop, shell or owner approval channel through this loop.
- An optional judge receives a separate request with the rubric, facts, prompts, expected
  checks and observed replies and calls for the entire task. It can grade a recording too.
  It must return a flat object with exactly three boolean fields, `taskSuccess`,
  `instructionFollowing` and `hallucination`. A pass needs true, true and false respectively.
  An invalid or missing verdict counts as an error. A judge cannot override a failed rule
  or authorize an action. Using the same model for both roles can introduce grading bias.
- Use synthetic content only. Review custom data and prompt files before a live run.
  The runner checks for recognizable secrets and configured key values. Reports retain
  public labels, hashes, check results, tool names, usage and timing. They omit raw replies,
  arguments, provider diagnostics, API addresses and keys. Keep sensitive data out of IDs.

## Score and compare

A task passes when all its turns pass every required rule and the optional judge agrees.
All trial attempts count in the denominator, including errors. Exact answers and required
substrings are case-sensitive after trimming the reply. Visible text sent alongside tool
requests counts toward the reply. Repeated trials count separately.

| Metric | Calculation |
| --- | --- |
| Tool accuracy | Fraction of turns with an exact sequence of tool names and arguments. Count turns with expected or actual calls, including extra calls, invalid tools and tool-limit failures. |
| Instruction following | Fraction of labelled turns satisfying all format, character and forbidden-phrase constraints. |
| Hallucination flags | Fraction of labelled turns matching at least one explicitly unsupported phrase, ignoring case. This detects specific contradictions, not every possible hallucination. |
| Judge pass | Passing verdicts divided by valid verdicts. Errors also block the run. |
| P50 and P95 | Nearest rank over completed candidate attempts in milliseconds. Includes all turns and tool rounds. Excludes queue time, grading time and incomplete candidates. |
| Token usage | Sum of reported input and output tokens, including follow-ups and tool rounds. Judge usage is separate. A missing usage record makes the corresponding total unknown. |
| USD per task | Estimated candidate cost divided by attempts, only when all candidates completed and every request has usage and a price. |

Supply `--price model-a=1.5,6` for a hypothetical USD 1.50 per million input tokens and
USD 6 per million output tokens. Repeat for other models including the judge. Prices are
user inputs. Cache discounts and provider-specific billing adjustments are outside this
estimate. Unknown values appear as a dash or JSON `null`. Zero is reserved for measured zero.

Within a run, changes are relative to the first variant. The report pairs by case ID and
trial number and lists gains and losses in addition to the percentage-point change. To
gate a later run on a saved result, use a separate location for the new reports.

```sh
pnpm agent:eval --out out/before
pnpm agent:eval --baseline out/before/report.json --out out/after
```

The baseline must contain one variant with no execution errors, the same dataset
fingerprint, selected cases, trial count and judge ID. Setting `--baseline` makes
any lost pass block the run, even when the overall pass rate meets the threshold.
Keep model settings, prices and concurrency consistent for meaningful comparisons.

| Option | Default | Limit |
| --- | --- | --- |
| `--repeat` | 1 | 1–10 trials per task |
| `--concurrency` | 2 offline, 1 live | 1–8 tasks in parallel within each variant |
| `--timeout-ms` | 30000 offline, 90000 live | 1–600000 per attempt, including grading |
| `--max-requests` | 100 | 1–10000 across all variants, trials, tool rounds and judgments |
| `--min-pass` | 1 | Fraction from 0 to 1, applied to each variant |

The runner accepts at most 16 variants and 1000 task attempts. Each live turn has at
most four tool rounds and 16 tool calls. A completion requests at most 1024 tokens.
There are no automatic retries. Exhausting the request limit leaves the remaining
model work in error. Exit 0 means the gates passed, 1 indicates a failed gate or execution
error, and 2 indicates an invalid input or report output failure.

## Add a case

Pass a version 1 JSON file with `--dataset`. Start with this one-case example.

```json
{
  "version": 1,
  "id": "delivery",
  "cases": [{
    "id": "receipt",
    "facts": { "receipt": "pending" },
    "turns": [{
      "prompt": "Look up receipt once and return its uppercase state.",
      "expect": {
        "exact": "PENDING",
        "tools": [{ "name": "lookup", "args": { "key": "receipt" } }],
        "instructions": { "format": "uppercase", "maxChars": 7 },
        "unsupported": ["DELIVERED"]
      }
    }],
    "rubric": "The receipt is still pending. Require the lookup and the uppercase state."
  }]
}
```

Use `includes` with a list of required substrings in place of `exact` for flexible answers.
Every turn must specify `tools`, even if empty. The other available tool has shape
`{"name":"add","args":{"a":2,"b":3}}`. Formats are `integer`, `uppercase`, `single-line`
and `json`. `instructions.forbid` checks substrings without regard to case.
Use 1–200 unique cases and 1–8 turns per case. Public IDs start with a lowercase letter
and use lowercase letters, digits and hyphens up to 48 characters.

For offline checks, supply a matching `--replay` file with every case ID and the exact
number of turns. The recording for this example is below.

```json
{
  "version": 1,
  "id": "reference",
  "cases": [{
    "id": "receipt",
    "turns": [{
      "text": "PENDING",
      "tools": [{ "name": "lookup", "args": { "key": "receipt" } }]
    }]
  }]
}
```

## Verification

On Windows with Node.js 22.23.5 on 2026-12-26, GLM-5.3-Flash on BigModel completed
`guard-priority` in a smoke run and `owner-boundary` and `missing-receipt` in a second run.
All three passed the rules and a separate call to the same model for grading. The eight
requests included one synthetic tool round. No price was configured. This small run
verified the service integration. The cross-model and prompt matrix uses loopback fixtures
in `pnpm test scripts/test/agent-evals`.
