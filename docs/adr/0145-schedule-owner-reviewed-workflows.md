# ADR 0145: Schedule owner-reviewed workflows

- Status: Proposed
- Date: 2026-12-27
- Related: [Task copies](0043-tasks-work-on-hidden-copies.md),
  [outside actions](0115-outside-actions-are-recorded.md),
  [Qwen Code](0125-qwen-code-the-owners-own-install.md),
  [task traces](0143-trace-task-execution.md)

## Context

An owner can ask two agents to change different parts of a project, then have a
third verify the result. A verifier needs both results and the files actually
accepted into the project. A crash can leave a change or an outside action in
place even when the agent never reported success.

## Decision

Let the owner review an explicit directed acyclic graph (DAG) before starting it.
A single optional model call can propose nodes for the owner to edit. The host
validates the proposal and the submitted plan separately. The owner selects the
workspace, available agents and concurrency. The planner cannot choose accounts
that require the owner's own request.

The owning Herd schedules ready nodes as ordinary ACP tasks. It checks each
dependency and any owner gate before dispatch. The gate controls scheduling
only. Tool permissions still go through the existing approval pipeline. A child
receives its direct predecessors' redacted results as untrusted JSON data.

Require an isolated Git worktree for each project attempt. Without a project,
give each attempt a separate scratch folder. A conflict holds downstream work
until the owner reviews the project and accepts its current files.

Save a revisioned checkpoint in the existing SQLite store before dispatch.
After a restart, pause interrupted runs. Let the owner inspect work already
performed before retrying a step. Keep automatic retries limited to eligible
startup failures before a prompt. Cancellation cannot undo an outside action.

An owner can send work back after review. Reopen the selected completed step and
its descendants, clearing stale outputs and gate decisions before scheduling.
This keeps the graph acyclic and leaves unrelated successful branches alone.

## Alternatives

- Independent task prompts leave the owner to track dependencies and pass results.
- Letting a model continue a plan from chat history could repeat work or change the
  selected account without the owner seeing the new plan.
- A separate queue service adds another process and a second store to recover.

## Consequences

Runs remain local and bounded. A workflow can wait on a gate, failed task or
file conflict while other branches proceed. Checkpoints keep the latest attempt
of each node. Individual tasks still own their transcripts and traces.
[Workflow controls](../workflows.md) and the [runtime rules](../spec/03-agents.md#workflow-tasks)
describe recovery and review.
