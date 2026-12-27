// One scheduler per owning Herd. Only the local owner starts runs or releases a gate.
import { randomUUID } from "node:crypto";
import type { Clock } from "./clock.ts";
import type { Store } from "./store.ts";
import { verificationLog } from "./task-verification.ts";
import { validateWorkflowPlan, validateWorkflowProject } from "./workflow-plan.ts";
import {
  applyAction,
  clearAttempt,
  clip,
  definition,
  planOf,
  ready,
  reconcile,
  summarize,
  suspend,
  workflowPrompt,
} from "./workflow-state.ts";
import type {
  WorkflowAction,
  WorkflowLaunch,
  WorkflowOutcome,
  WorkflowPlan,
  WorkflowRun,
  WorkflowStep,
} from "./workflow-types.ts";

const INDEX = "workflows.index.v1";
const key = (id: string) => `workflows.run.v1.${id}`;
export const MAX_WORKFLOW_WORKERS = 4;
const HISTORY = 24;
const OPEN_LIMIT = 8;
const OUTPUT_LIMIT = 4000;

interface Options {
  store: Store;
  clock: Clock;
  home: string;
  profiles: () => readonly string[];
  execute: (input: WorkflowLaunch) => Promise<WorkflowOutcome>;
  redact: (text: string) => string;
  english: boolean;
  owner: boolean;
}
interface Flight {
  runId: string;
  controller: AbortController;
  done: Promise<void>;
}
function closed(r: WorkflowRun) {
  return r.status === "cancelled" || r.status === "succeeded";
}
function needsSuspension(run: WorkflowRun) {
  return (
    run.status === "running" ||
    run.nodes.some(
      (node) => node.status === "running" || (node.status === "pending" && node.approved),
    )
  );
}

export class Workflows {
  private readonly options: Options;
  private readonly runs = new Map<string, WorkflowRun>();
  private readonly flights = new Set<Flight>();
  private stopped = false;
  private queued = false;
  private unavailable = false;

  constructor(options: Options) {
    this.options = options;
    if (!options.owner) return;
    const { store } = options;
    try {
      const ids = store.getState<string[]>(INDEX) ?? [];
      if (!Array.isArray(ids) || ids.length > HISTORY) throw new Error("Invalid workflow index");
      for (const id of ids) {
        const saved = store.getState<WorkflowRun>(key(id));
        if (!saved || saved.id !== id || !Array.isArray(saved.nodes))
          throw new Error("Invalid workflow checkpoint");
        this.runs.set(id, saved);
        // A running task may have performed an outside action. Never redispatch it on boot.
        if (needsSuspension(saved)) {
          const run = structuredClone(saved);
          suspend(run);
          this.save(run);
        }
      }
    } catch {
      // Keep ordinary tasks available even if a checkpoint cannot be recovered.
      this.stopped = true;
      this.unavailable = true;
      this.runs.clear();
    }
  }

  private now() {
    return this.options.clock.now().toISOString();
  }
  get(id: string): WorkflowRun | undefined {
    const run = this.runs.get(id);
    return run ? structuredClone(run) : undefined;
  }
  list(): WorkflowRun[] {
    if (this.unavailable) throw new Error("Workflow checkpoints are unavailable");
    return structuredClone([...this.runs.values()].reverse());
  }
  owns(taskId: string) {
    for (const run of this.runs.values())
      if (run.nodes.some((n) => n.taskId === taskId)) return true;
    // Failed attempts can outlive their slot in the bounded workflow history.
    return this.options.store.getState<boolean>(`workflow.task.${taskId}`) === true;
  }

  private available() {
    if (this.stopped || !this.options.owner) throw new Error("Workflow scheduling is unavailable");
  }

  private plan(input: WorkflowPlan, initial = true) {
    const { profiles, home, redact } = this.options;
    // Historical steps need not keep their agents installed. Check each live assignment at dispatch.
    const plan = validateWorkflowPlan(
      input,
      initial ? profiles() : input.nodes.map((n) => n.profileId),
      redact,
    );
    if (plan.project !== undefined) {
      plan.project = validateWorkflowProject(plan.project, home);
      if (redact(plan.project) !== plan.project)
        throw new Error("Workflow contains sensitive data");
    }
    return plan;
  }

  start(input: WorkflowPlan): WorkflowRun {
    this.available();
    const plan = this.plan(input);
    if ([...this.runs.values()].filter((r) => !closed(r)).length >= OPEN_LIMIT)
      throw new Error("Finish or cancel an existing workflow first");
    const now = this.now();
    const run: WorkflowRun = {
      ...plan,
      id: randomUUID(),
      revision: 0,
      status: "running",
      createdAt: now,
      updatedAt: now,
      summary: "",
      nodes: plan.nodes.map((node) => ({ ...node, status: "pending", attempts: 0 })),
    };
    this.save(run);
    this.schedule();
    return structuredClone(run);
  }

  act(id: string, revision: number, action: WorkflowAction): WorkflowRun {
    this.available();
    const run = this.get(id);
    if (!run || run.revision !== revision)
      throw new Error("The workflow changed. Refresh before deciding.");
    if (
      run.status === "succeeded" &&
      action?.type === "rework" &&
      [...this.runs.values()].filter((r) => !closed(r)).length >= OPEN_LIMIT
    )
      throw new Error("Finish or cancel an existing workflow first");
    applyAction(run, action, this.now());
    if (action.type !== "cancel" && action.type !== "pause" && action.type !== "reject") {
      const checked = this.plan(planOf(run), false);
      if (checked.project !== run.project) throw new Error("The workflow project changed");
    }
    this.save(run);
    if (run.status === "cancelled") {
      for (const flight of this.flights) if (flight.runId === id) flight.controller.abort();
    }
    this.schedule();
    return structuredClone(run);
  }

  /** Persist each transition before any new side effect. Never expose internal mutable objects. */
  private save(run: WorkflowRun) {
    const { store, english } = this.options;
    reconcile(run);
    run.summary = summarize(run, english);
    run.updatedAt = this.now();
    const prior = run.revision++;
    let retire: string | undefined;
    if (!prior && this.runs.size >= HISTORY) {
      retire = [...this.runs.values()].find(closed)?.id;
      if (!retire) throw new Error("Workflow history is full");
    }
    store.transaction(() => {
      const saved = store.getState<WorkflowRun>(key(run.id));
      if ((saved?.revision ?? 0) !== prior) throw new Error("Workflow checkpoint changed");
      if (!prior) {
        const ids = store.getState<string[]>(INDEX) ?? [];
        if (ids.join(",") !== [...this.runs.keys()].join(","))
          throw new Error("Workflow history changed");
        if (retire) store.deleteState(key(retire));
        store.setState(INDEX, [...ids.filter((id) => id !== retire), run.id]);
      }
      store.setState(key(run.id), run);
    });
    if (retire) this.runs.delete(retire);
    this.runs.set(run.id, run);
  }

  private schedule() {
    if (this.queued || this.stopped) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      if (this.stopped) return;
      try {
        // Give each run a slot before filling the remaining slots.
        let progress = true;
        while (progress && this.flights.size < MAX_WORKFLOW_WORKERS) {
          progress = false;
          for (const saved of this.runs.values()) {
            if (this.flights.size >= MAX_WORKFLOW_WORKERS) break;
            if (
              saved.status !== "running" ||
              saved.nodes.filter((s) => s.status === "running").length >= saved.concurrency
            )
              continue;
            const run = structuredClone(saved);
            const next = run.nodes.find((n) => ready(run, n));
            if (!next) continue;
            this.dispatch(run, next);
            progress = true;
          }
        }
      } catch {
        this.failClosed();
      }
    });
  }

  private dispatch(run: WorkflowRun, step: WorkflowStep) {
    clearAttempt(step);
    step.status = "running";
    step.startedAt = this.now();
    step.attempts++;
    this.save(run);
    const controller = new AbortController();
    const flight: Flight = { runId: run.id, controller, done: Promise.resolve() };
    this.flights.add(flight);
    // Do not allow synchronous task setup to re-enter the scheduling loop.
    flight.done = Promise.resolve()
      .then(() => this.execute(run, step, controller.signal))
      .catch(() => this.failClosed())
      .finally(() => {
        this.flights.delete(flight);
        this.schedule();
      });
  }

  private current(runId: string, step: WorkflowStep) {
    const run = this.get(runId);
    const node = run?.nodes.find((n) => n.id === step.id);
    if (
      this.stopped ||
      !run ||
      !node ||
      node.status !== "running" ||
      node.attempts !== step.attempts
    )
      return;
    return { run, node };
  }

  private async execute(snapshot: WorkflowRun, step: WorkflowStep, signal: AbortSignal) {
    const { execute, redact } = this.options;
    if (signal.aborted || this.stopped) return;
    let result: WorkflowOutcome;
    try {
      const plan = this.plan(planOf(snapshot), false);
      if (plan.project !== snapshot.project || !this.options.profiles().includes(step.profileId))
        throw new Error("Workflow project or profile changed");
      result = await execute({
        node: definition(step),
        prompt: workflowPrompt(snapshot, step, redact),
        signal,
        ...(plan.project === undefined ? {} : { project: plan.project }),
        onTask: (taskId) => {
          const live = this.current(snapshot.id, step);
          if (!live || signal.aborted || live.node.taskId !== undefined)
            throw new Error("Workflow stopped");
          live.node.taskId = taskId;
          this.save(live.run);
        },
      });
    } catch {
      result = { status: "failed", error: "The workflow step could not start or complete." };
    }
    // A sibling, an owner action or a stop may have changed the run during the await.
    const live = this.current(snapshot.id, step);
    if (!live || signal.aborted) return;
    const { run, node } = live;
    node.endedAt = this.now();
    if (node.verify) {
      const checks = node.taskId ? verificationLog(this.options.store, node.taskId) : [];
      node.checks = checks;
      if (result.status !== "failed" && checks.at(-1)?.status !== "passed")
        result = { status: "failed", error: "Required checks have no passing evidence." };
    }
    if (result.status === "failed") {
      node.error = clip(redact(result.error), 500);
      node.status = result.retryable && node.attempts <= node.retries ? "pending" : "failed";
    } else {
      const output = clip(redact(result.output.trim()), OUTPUT_LIMIT);
      if (!output) {
        node.status = "failed";
        node.error = "The agent returned no result.";
      } else {
        node.output = output;
        node.status = result.status;
        if (result.status === "conflict") {
          node.conflictCount = result.conflicts.length;
          node.conflicts = result.conflicts.slice(0, 50).map((path) => clip(redact(path), 300));
          if (!node.conflicts.length) {
            node.status = "failed";
            node.error = "Missing workspace conflict details.";
          }
        }
      }
    }
    this.save(run);
  }

  private failClosed() {
    this.stopped = true;
    this.unavailable = true;
    for (const flight of this.flights) flight.controller.abort();
  }

  /** Stop new dispatch first, then drain actual tasks before their shared database closes. */
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    try {
      for (const current of this.runs.values()) {
        if (!needsSuspension(current)) continue;
        const run = structuredClone(current);
        suspend(run);
        this.save(run);
      }
    } catch {
      // A running checkpoint is also treated as interrupted on the next host start.
      this.unavailable = true;
    } finally {
      for (const flight of this.flights) flight.controller.abort();
    }
  }
  async settle() {
    await Promise.allSettled([...this.flights].map((f) => f.done));
  }
}
