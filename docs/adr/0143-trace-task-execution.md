# ADR 0143: Trace task execution in the local store

- Status: Proposed
- Date: 2026-12-26
- Related: [Task recovery](0039-tasks-kept-and-continued.md),
  [the change log](0129-herd-db-changes-are-kept-in-an-append-only-log.md),
  [ACP setup limits](0141-limit-acp-session-setup.md),
  [connection loss](0142-manage-the-acp-process-tree.md)

## Context

The transcript shows what an agent said and did. A slow reply can include session setup,
tool calls and time waiting for the owner. A task can also outlive several agent processes.
The owner needs to see where time went and which attempt failed, even after restarting the app.

## Decision

The core records spans under the existing task ID. Each attempt has a root span. Child
spans measure phases, tools and approvals. The task runner observes the existing permission
response. A trace write failure leaves the decision and the task's control flow unchanged.

Use the same SQLite store and change log as the task. Keep only internal IDs, times,
fixed categories and validated context and cost figures. Never copy prompts, replies,
tool arguments, agent IDs from the wire or raw errors into a span.

A one-off `agentherd run` can share the database with the host. For each open span the
store keeps the writer's process ID private. Before the host starts work, it checks each
other writer once with signal 0. This checks whether the process exists without sending
it a signal. A live writer or an inconclusive check leaves its spans open. Mark stale
spans interrupted, with no end time, and clear the writer ID when a span closes.

The host serves the timeline and computes [summary statistics](../spec/02-architecture.md#4-local-api)
from retained spans on demand. The renderer reads both through the local API.

## Alternatives

- Rebuilding timings from transcript entries would miss session setup and approvals
  that overlap a tool call.
- A separate trace service would need another process, a retention policy and a way
  to protect data leaving the device.

## Consequences

Each task keeps up to 256 spans. Older detail can disappear, including a parent of
a retained span. The change log still holds earlier writes, including writer IDs.
If another program reuses a writer's process ID, recovery can leave a stale span open.
Tracing adds local writes and can leave gaps if the store is unavailable. Tasks from
before the upgrade gain trace data only when they run again.

Agent context snapshots can shrink after compaction. Reported cost can reset when the
session changes. The [task trace](../spec/03-agents.md#task-traces) can show these
observations without estimating a token bill or recovering costs from earlier sessions.
