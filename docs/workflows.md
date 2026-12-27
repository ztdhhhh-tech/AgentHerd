# Run a multi-agent workflow

Open **任务 → 多 Agent 协作** in the main desktop window. A workflow is a reviewed
set of tasks and their dependencies. The graph shows which tasks can overlap, which
ones must wait and where the owner needs to decide.

## Create a plan

1. Choose **新建协作** and enter a goal. Pick an existing Git project to share file
   changes, or **临时目录** for separate scratch folders. Select a parallelism limit.
2. Choose **手动编排** to add steps yourself. For **自动拆解**, select the participating
   agents first. The configured Herder model receives the goal, eligible profile IDs,
   whether a project is selected and the planning format. The planner has no tools.
   It does not receive the project path, repository contents or conversation history.
   The request can incur model charges. Avoid including secrets in the goal.
3. Select each node and edit its title, agent, optional model, instruction and
   prerequisites. Use **执行前需我确认** for a checkpoint where you want to review
   previous results. Set the startup retry allowance per node.
4. Choose **检查计划**. Review the project, each instruction, agent, model, result
   handoff and approval gate. Only **确认并执行** starts the workflow. A proposal
   does not run any commands. If planning times out or the proposal fails validation,
   edit a plan manually or try again.
5. Select a node in the graph for its result, attempts and linked task. Open the
   task to see its transcript, tool approvals and [execution trace](spec/03-agents.md#task-traces).
   **协作汇总** collects terminal results and exceptions without an additional model call.

The host accepts 1–16 steps per workflow, a parallelism limit of 1–4 and up to four
simultaneous workflow attempts across runs. The dependency graph must be acyclic.
A plan may use one agent more than once. Every attempt starts a separate task and
session. Agent and model calls during execution can also incur charges.

## Example

Ask for a plan to validate the refund path of an order service. Confirm a graph with
the following dependencies, substituting agents installed on your own computer.

| Step | Agent | Wait for | Instruction |
| --- | --- | --- | --- |
| Scope | Pi | None | List the refund rules and acceptance criteria. |
| Form | Codex | Scope | Check the form and fix client-side validation. |
| API | Pi | Scope | Check the request handler and add server-side tests. |
| Verify | Codex | Form, API | Run the checks and report the evidence. Ask the owner before starting this step. |
| Review | Pi | Verify | Review the integrated result and list any remaining problems. |

Set the gate on Verify in the editor. With parallelism two, Form and API can work at
the same time. Verify waits for both to succeed and for the owner's decision. If
Review finds a form defect, select Form and choose **返工**. After confirmation the
scheduler runs Form, Verify and Review again, including the Verify gate. It keeps
the results of Scope and API. The owner decides whether further work is needed.

## What agents receive

A dependent task gets its instruction and a JSON list of direct predecessor results,
in dependency order. Each result has a node ID, agent profile ID and redacted text
limited to 4,000 characters. The prompt marks these results as untrusted data.
Include every required predecessor in the graph. Distant ancestors' conversations,
credentials and permissions do not travel along the edges.

Qwen Code, ZCode and Oh My Pi use owner-managed accounts. Add one of these profiles
manually as an independent node with your own instruction. Such nodes receive no
upstream results and allow no automatic retries. The planner cannot select them.
Other nodes run on their assigned profile. A specified model must be available.
Leaving the model blank uses the normal setup for that profile. Failure does not
silently move a node to another profile.

The workflow gate controls when a step starts. Commands and tool calls still use
the [ordinary approval pipeline](spec/06-security.md). Answer those requests in
the task, the pet, or the applicable bound channel. A workflow gate cannot grant
tool permissions or authorize external actions.

## Files and conflicts

A selected project must be a Git working tree with a commit. Each attempt gets its
own detached worktree. The [usual task folder rules](spec/03-agents.md#task-folders)
apply to snapshots, linked dependencies, settings files and copy-back. Isolation
separates working files. It does not sandbox agent executables or isolate external
services. Review changes in the original project before committing.

If the host cannot create or synchronize a copy, the attempt fails. Concurrent changes
to the same file keep the current project version and hold dependent nodes. Inspect the
files and reconcile them in the project. The panel shows up to 50 paths and reports
the total if more exist. Choose **已处理冲突 → 接受当前版本** only after review.
This confirms the current project contents without writing files. The next step is
told to check those files before relying on the earlier result.

Without a project, attempts have separate temporary folders. Share findings in the
results or select a Git project when a later step needs files.

## Verify a step

Select a Git project and enable **结果验收** when editing a node. The planner cannot
choose checks. Set one or more conditions.

- List up to 12 files relative to the selected folder. Each must be a regular,
  non-linked file with a change from the task baseline. An unchanged file or
  a file that was already edited in the owner's initial snapshot earns no credit.
- Require a new local Git commit. The task's HEAD must descend from its initial
  snapshot and contain a change in the selected project. Required files must
  also have no outstanding changes relative to HEAD. This does not push a branch
  or grant permission to commit.
- Name one Node test such as `test/refund.test.mjs`. The fixed command uses
  `node --test`, the TAP reporter and one worker. Each run needs a separate
  approval. Only approve code you trust, including imports and uncommitted changes.
  Review the copy before approving. A file change while approval is pending
  invalidates the check. Empty, skipped or inconclusive suites cannot pass.

Use forward slashes. Paths cannot point outside the project or into hidden folders.
Tests use `.test` or `.spec` followed by a JS or TS extension supported by the runtime.
With an independent test, the selected files and test must fit the 8 MiB per-file
integrity check. No raw test output is copied into the retry message.

Select zero, one or two automatic corrections. When a required change is missing
or an approved test fails, the same session can receive a bounded correction prompt.
The existing tool approvals and estimated budgets apply. Refused steps, missing
evidence, cancellation and the 60-second test timeout stop correction. A missing
commit alone requires owner review. Direct-owner accounts have no automatic correction.

Inspect the results under **节点详情** or **执行追踪**. A failed check holds downstream
nodes. The final turn can still leave uncommitted edits in the project. Checks apply
to the task copy. If you resolve a conflict by keeping other files, verify them again.

## Recover or change a run

| Control | Effect |
| --- | --- |
| 暂停调度 | Stop new dispatch. Already running tasks continue. |
| 继续调度 | Schedule eligible pending work. Interrupted steps still need a separate retry. |
| 允许执行 / 拒绝 | Release or reject a gated step. Rejection blocks its descendants. Independent branches can proceed. |
| 重试节点 | Check for earlier effects, optionally change the instruction and start a new attempt for a failed or interrupted step. Gates apply again. |
| 返工 | Revise a completed step and review the list of affected descendants before rerunning them. No step may be running, interrupted or awaiting conflict review. Unrelated results survive. |
| 取消协作 | Stop active attempts and cancel remaining work. Already applied edits and outside actions stay in place. |

Up to two configured automatic retries are possible for eligible spawn or initialization
failures before the first prompt. A crash during work, missing result, incomplete report
or failed synchronization cannot release dependants. Check the transcript before retrying.
An ordinary completed turn records the agent's reported result. It does not independently
prove a patch is correct. Add explicit verification and review steps.

Reopen the workflow panel after a restart. Completed steps keep their results. The host
pauses an interrupted run and never automatically repeats a possibly executed turn.
A gate approved but not started needs confirmation again. Checkpoints in the local
database retain the latest attempt per node. The panel keeps up to 24 runs with at most
eight open. Finish or cancel an unresolved run to free a slot. Normal task history
and traces are kept independently.

## Verification

On Windows on 2026-12-27, one GLM-5.3-Flash planning request on BigModel proposed
two independent tasks and an owner-gated join for a synthetic goal. The proposal
passed validation and was never executed. A separate three-step smoke test ran
the installed Pi and Codex bridges against local model stubs. The two branches
overlapped, the join waited for confirmation, and all three tasks closed with traces.
The automated tests cover real temporary Git worktrees, conflicting edits, owner
checks, cancellation, disk-backed restart and failure recovery.

Run `pnpm test packages/core/test/workflow packages/core/test/e2e/workflow packages/host/test/workflow apps/desktop/test/workflows`
for the focused suite. See [ADR 0145](adr/0145-schedule-owner-reviewed-workflows.md)
for the scheduling and recovery guarantees.
