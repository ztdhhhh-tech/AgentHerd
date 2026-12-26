# ADR 0142: Manage the process tree of each ACP connection

- Status: Proposed
- Date: 2026-12-26
- Related: [First-turn fallback](0030-switch-model-when-a-turn-breaks-before-acting.md),
  [task recovery](0039-tasks-kept-and-continued.md),
  [ACP setup limits](0141-limit-acp-session-setup.md)

## Context

An agent can close its ACP pipe and keep running. It can also exit while a tool it
started keeps working. Waiting for the next prompt misses both cases when a task is
idle or waiting for approval. Retrying a prompt after losing the connection can
repeat work whose outcome is unknown.

## Decision

The ACP client watches the transport and the process. Losing either ends the
connection's authority to run tools or answer pending permissions. A brief wait
for the exit status preserves the cause of a crash. A turn can stay quiet while
the model works or the owner reads a card.

Start one supervisor per ACP connection in `packages/acp-client/src/supervisor.ts`.
The agent inherits the ACP pipes. Only the host and supervisor share the control
channel. The supervisor stops the remaining processes when the agent exits or
the host disconnects.

- On Windows the supervisor uses `koffi` to join a new anonymous Job Object before
  starting the agent. It holds the only job handle. With
  `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, closing that handle stops the job's members.
  If the supervisor cannot set up the job, the agent does not start.
- On POSIX the supervisor leads a private process group. It sends the agent's
  exit status to the host before stopping the group.

## Alternatives

- A silence timeout would interrupt some healthy turns. The Watchdog already
  raises an alarm about long pauses.
- Looking up descendants after the parent exits can miss them. The OS may have
  reused a saved PID for an unrelated process.

## Consequences

Each connection costs one extra process. Windows builds must include the native
`koffi` dependency. Cleanup covers members of this launch's job or process group.
A POSIX descendant that starts a new session with `setsid` leaves the group.
Stopping processes cannot undo an action that has already run.

The process-tree tests ran on Windows with Node 22.23.5 and local fixtures.
They covered agent exit, normal close, a batch wrapper, cancellation and forced
host termination. The unrelated process stayed alive. POSIX was not run locally.
