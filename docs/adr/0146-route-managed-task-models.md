# ADR 0146: Route managed task models within an estimated budget

- Status: Proposed
- Date: 2026-12-27
- Related: [tiers](0028-model-tiers-by-drag.md), [early failures](0030-switch-model-when-a-turn-breaks-before-acting.md), [task traces](0143-trace-task-execution.md), [workflows](0145-schedule-owner-reviewed-workflows.md)

## Context

The configured tier order cannot distinguish a short editing request from a
cross-project refactor on its own. A service can fail after a probe, and two
workflow branches may compete for the same remaining budget. ACP context
snapshots describe occupancy and some agents omit cost entirely.

## Decision

Keep adaptive selection off by default. When enabled, restrict choices to compatible
configured models, respect explicit assignments, and rank the rest locally. Track recent
task outcomes and latency, optional owner-supplied evaluation scores and prices. Check
health before launching and back off after failures. Keep existing boundaries on
switches and never cross an explicitly selected service or agent.

Reserve an input estimate and an output allowance in a transaction immediately
before each managed task prompt. Daily totals use UTC. A price ceiling excludes
unknown rates. Each task's reserved cost survives a restart. Keep the latest 30
decisions separately from conversational content. The existing state and change
log are sufficient.

## Consequences

The owner can preview rankings locally. A concurrent reservation may change
availability between preview and dispatch. The allowance cannot measure hidden
tool loops, cached input discounts or provider billing. Separate service probes,
the Herder, the Reviewer and agents that use their own accounts are outside this
ledger. Precise billing would need trustworthy per-request receipts.
