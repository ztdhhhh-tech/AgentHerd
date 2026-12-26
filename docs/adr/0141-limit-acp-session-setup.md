# ADR 0141: Limit each ACP setup request and leave retry to the owner after a timeout

- Status: Proposed
- Date: 2026-12-26
- Related: [First-turn fallback](0030-switch-model-when-a-turn-breaks-before-acting.md),
  [agent fallback](0031-pick-the-agent-from-the-model.md),
  [task recovery](0039-tasks-kept-and-continued.md),
  [mode confirmation](0112-zcode-the-owners-own-account-behind-zcode-acp.md)

## Context

An agent can stay alive and keep its output stream open without answering a request.
Waiting for a reply or process exit could then block startup or recovery indefinitely.
The task watchdog starts after setup. The Agent page's 验证 deadline covers only that check.

## Decision

Give each setup request a deadline in the ACP client. The [agent spec](../spec/03-agents.md#acp-startup-timeouts)
lists the limits. A mode change and its confirmation share one deadline. Normal turns and
owner approvals keep their own lifetimes.

On timeout, close the connection, cancel open permission requests and request process
termination. Report the stage to the owner. Silence leaves the result of the request
unknown, so a timeout ends the attempt even on a fallback agent. In particular, do not
infer that a saved session was lost and replay the conversation in a new session.
Explicit errors keep the existing fallback and recovery rules.

## Alternatives

- A single timer for the whole task could interrupt normal inference or an approval.
- Abandoning only the wait leaves the agent and its outstanding requests alive.

## Consequences

A slow but healthy agent may exceed a limit. The owner can retry. Process cleanup depends
on the OS, and a late reply cannot resume the timed-out attempt.
