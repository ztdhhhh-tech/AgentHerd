# ADR 0147: Verify workflow results in the task copy

- Status: Proposed
- Date: 2026-12-27
- Related: [delegated result checks](0136-the-herder-checks-a-result-before-telling-it.md),
  [owner-reviewed workflows](0145-schedule-owner-reviewed-workflows.md)

## Context

An agent can mark a command completed even when it exited with an error. An
agent that promises to fix a file can also finish without touching the file.
Some work requires no files. Inferring a mandatory command from free text could
repeat an operation the owner declined.

## Decision

Only the owner can attach acceptance conditions to a Git workflow node. Keep
these conditions outside the model's plan schema. Check file changes against the
task baseline, verify a nonempty descendant commit when required and optionally
run a named Node test after a fresh decision on a separate card. Use the
host's observed exit and test counters. A missing or inconclusive check holds
dependants. Keep only structured receipts linked to the actual task turn.

A failed required file or test can trigger up to two owner-configured corrections.
These use the task's existing session and permissions. A refusal, uncertain
outside action or incomplete evidence stops automatic repair. Checking for
a commit never grants permission to commit or push.

For ordinary delegated tasks, give the Herder host-observed workspace facts and
clearly mark numeric exit codes reported by an agent. Preserve the existing
authority and send-back limits.

## Consequences

A check certifies specific conditions in the task copy at that time. It cannot
prove completeness, test quality or remote publication. The normal project
copy-back policy still applies to a final failed turn. A test runs with the
user's OS rights. The separate approval is required even in automatic mode.
No arbitrary shell command, model-selected verifier or raw test log is needed.
