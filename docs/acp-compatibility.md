# ACP compatibility checks

Run from the repository root after `pnpm install --frozen-lockfile` with Node.js 22.18 or later.

```sh
pnpm acp:compat
pnpm acp:compat --list
pnpm acp:compat --agent mock-qwen --agent qwen --timeout-ms 30000
pnpm acp:compat --agent pi --agent codex --agent qwen --runtime
pnpm acp:compat --profile ./local-agent.json --out out/my-comparison
```

The first command runs four offline fixtures. Each `--agent` or `--profile` adds one target
and replaces the default selection. Use both flags together to compare a new adapter with a
fixture. The runner starts a fresh worker for each target and continues after a failed target.
The per-check deadline defaults to 15 seconds. Use `--timeout-ms` with an integer from 1 to
120000. The [client's own timeouts](spec/03-agents.md#acp-startup-timeouts) still apply.

## Read the result

Open `out/acp-compat/report.md` for the matrix, then find the failing target's evidence and
timings below it. The same directory contains `report.json` (schema version 1). Each run
replaces both reports. Use separate `--out` directories to compare releases. For JSON alone
on stdout, run `node scripts/acp-compat/cli.ts --json`.

| Result | Meaning |
| --- | --- |
| `pass` | The runner observed the expected outcome. |
| `fail` | A request failed, the deadline expired or the outcome was wrong. This always blocks the run. |
| `unsupported` | The peer did not advertise session loading, or the Windows wrapper test does not apply to this OS. |
| `unverified` | The check was skipped or lacked evidence. The reason identifies a missing installation, authentication, a disabled probe or an incomplete step. |

Exit code 0 requires every required check to pass and no failures. Exit code 1 means at least
one check blocked the run. See `blockers` in the JSON report. Exit code 2 indicates invalid
input or a runner or output error. Counts cover the agent matrix only. The optional runtime
groups have their own results and can also block the run.

The report records the OS, architecture, Node.js version, negotiated ACP version, numeric
release strings when known and advertised capabilities. The peer can report a different
release from the installed package. Capability flags alone never earn a pass.

## Choose the evidence

| Target | Checks |
| --- | --- |
| `mock` | All 13 checks against the scripted ACP server. |
| `mock-minimal` | Basic startup, prompt and cleanup. Session loading is unsupported. |
| `mock-qwen`, `mock-zcode` | All 13 checks using the built-in mode and version requirements with scripted responses. |
| `qwen`, `pi`, `codex` | Installed CLIs with a local model stub. Require a turn, stdio MCP startup, reload, follow-up and cancellation in addition to basic startup and cleanup. Qwen also requires its initial mode and model selection. |
| Other built-in IDs from `--list` | Startup, any required mode and cleanup. They receive no prompt. |

Built-ins use the catalog's executable override, releases staged in `apps/desktop/agents`
or system discovery. The runner does not install missing CLIs. A missing CLI or a login
requirement leaves the required checks unverified. A fixture result applies only to that fixture.

| Check | Evidence |
| --- | --- |
| `initialize` | The peer returns ACP v1 and meets the profile's bridge version requirement. A restart repeats this check. |
| `newSession` | A new session has a nonempty ID. |
| `mode` | Qwen reports `default`. Profiles that request a mode change must confirm it. |
| `model` | The client accepts the requested ACP selection. Pi and Codex select their stub model at launch and get no credit for ACP selection. |
| `prompt`, `continue` | The first turn and the turn after reload each return the exact marker and `end_turn`. With a stub, the last user message in a model request must contain that turn's unique marker. |
| `allowOnce`, `rejectOnce` | The scripted peer receives the expected one-time option ID even with persistent choices first. |
| `mcp`, `mcpCall` | The stdio server records the initialization handshake. The scripted peer also calls the test tool and returns its fixed answer. |
| `cancel` | The fixture cancels a pending approval. With a stub, cancellation must end an in-flight turn and close its delayed model request before it expires. |
| `loadSession` | A new process loads the previous ID after a completed turn. Model and mode checks run again before the follow-up. Repeated checks accumulate time. |
| `cleanup` | The client observes process exit and the worker's temporary directory is removed. |

The model stub binds to a random port on `127.0.0.1` and accepts a disposable credential.
It serves Chat Completions for Pi and Qwen and Responses for Codex. The Codex bridge can
send a separate warning about the synthetic model's missing metadata. The report labels
that case explicitly and still checks the entire model reply. These runs cover the local
ACP path. Live service authentication, output quality and a real CLI's permission choices
need separate evidence.

## Try another ACP command

Save one JSON object in a local file. Replace the executable and optional model with
values your agent supports.

```json
{
  "id": "example-agent",
  "command": ["example-acp", "--stdio"],
  "model": "acp-compat",
  "loopback": true,
  "required": ["mcp", "loadSession", "continue", "cancel"]
}
```

- `id` is a public report label. Use up to 48 lowercase letters, digits and hyphens,
  starting with a letter. Fixture IDs, built-ins and `runtime` are reserved.
- `command` holds the executable and separate arguments. A bare name uses PATH. A relative
  executable path with a directory is resolved beside the manifest. Use absolute paths
  for file arguments because the working directory is temporary.
- `mode` and `model` are optional strings. Supplying either makes its check mandatory.
- `loopback: true` enables turns through a local Chat Completions stub. The command must
  honor `OPENAI_BASE_URL`, `OPENAI_API_KEY` and `OPENAI_MODEL`. For a controlled peer that
  can answer directly, use `prompt: true` alone. The expected reply is `ACP_COMPAT_OK`.
  Both options default to false. Either option requires a successful prompt.
- `required` adds check names to the mandatory `initialize`, `newSession` and `cleanup`.
  Requiring `mcp` mounts the test server even without loopback. Loading needs a completed
  prompt. Requiring a check that cannot run blocks the result.

Only run trusted executables. Each worker gets a temporary project, home and a small
environment allowlist. This does not sandbox the program or prevent it from using the
network or OS credential stores. Check the command's provider settings before enabling
prompts. Keep secrets out of labels, arguments and files. Profiles cannot supply environment
variables. Only the scripted fixtures receive approval decisions. Any unexpected permission
request is cancelled. The reports omit commands, raw messages, session IDs, paths and stderr.

## Check the AgentHerd runtime

Add `--runtime` to run the offline Vitest groups for session recovery, history consistency,
account isolation, startup timeouts, crashes, connection loss, process cleanup and Windows
command wrappers. These tests use AgentHerd's own fixtures and have a separate three-minute
limit. Check each group's passed, failed and skipped counts. A missing group, an unreadable
test result or an unexpected skip blocks the run. The Windows group is optional on other systems.

To run the framework's own regression tests, use `pnpm test scripts/test/acp-compat`.
