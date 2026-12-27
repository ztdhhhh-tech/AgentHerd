// Managed ACP task models only. The Reviewer and agents with their own accounts never use this policy.
import type { Clock } from "./clock.ts";
import { countTokens } from "./herder-log.ts";
import type { Store } from "./store.ts";

export type TaskTier = "fast" | "balanced" | "strong";
export type RoutingGoal = "balanced" | "cost" | "quality";
export interface ModelRate {
  input: number;
  output: number;
}
export interface RoutingOverride {
  ref: string;
  rate?: ModelRate;
  window?: number;
  tools?: boolean;
  evaluation?: { passed: number; total: number };
}
export interface RoutingPolicy {
  enabled: boolean;
  goal: RoutingGoal;
  dailyTokens?: number;
  taskUsd?: number;
  models: RoutingOverride[];
}
export interface RouteModel {
  ref: string;
  agents: string[];
  tier: TaskTier;
  vision: boolean;
  window?: number;
  rate?: ModelRate;
}
export interface RoutingRequest {
  text: string;
  subject?: string;
  profileId?: string;
  refs?: readonly string[];
  pinned?: string;
  hard?: boolean;
  images?: number;
  exclude?: readonly string[];
}
export interface RoutingModelView extends RouteModel {
  tools: boolean;
  samples: number;
  successRate: number | null;
  p95Ms: number | null;
  retryAt?: number;
  evaluation?: { passed: number; total: number };
}
export interface RouteEstimate {
  tier: TaskTier;
  input: number;
  output: number;
  tools: boolean;
}
export interface RouteOption {
  ref: string;
  score: number;
  usd: number | null;
  blocked?:
    | "agent"
    | "pinned"
    | "context"
    | "images"
    | "tools"
    | "cooldown"
    | "unknown-price"
    | "task-limit"
    | "daily-limit"
    | "tried";
}
export interface RouteDecision extends RouteEstimate {
  taskId: string;
  ref: string;
  at: string;
  usd: number | null;
  via: "automatic" | "assigned" | "continuation" | "fallback" | "summary";
}
export interface RoutingView {
  policy: RoutingPolicy;
  models: RoutingModelView[];
  day: string;
  tokens: number;
  recent: RouteDecision[];
}

const POLICY = "routing.policy.v1";
const LEDGER = "routing.ledger.v1";
const taskKey = (id: string) => `routing.task.v1.${id}`;
type Ledger = Pick<RoutingView, "day" | "tokens" | "recent">;
const defaults = (): RoutingPolicy => ({ enabled: false, goal: "balanced", models: [] });
export class RoutingError extends Error {}
function valid(ok: unknown): asserts ok {
  if (!ok) throw new RoutingError("Invalid routing settings");
}
function amount(value: unknown, max = 1_000_000): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max;
}
function whole(v: unknown, min: number, max: number) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
}

/** Project each permitted field explicitly. Never persist host objects or user test text. */
export function checkedPolicy(input: RoutingPolicy, refs: Set<string>): RoutingPolicy {
  valid(
    input &&
      typeof input.enabled === "boolean" &&
      ["balanced", "cost", "quality"].includes(input.goal),
  );
  valid(input.dailyTokens === undefined || whole(input.dailyTokens, 1, 1_000_000_000));
  valid(input.taskUsd === undefined || amount(input.taskUsd));
  valid(Array.isArray(input.models) && input.models.length <= 500);
  const seen = new Set<string>();
  const models = input.models.map((m: RoutingOverride) => {
    valid(m && refs.has(m.ref) && !seen.has(m.ref));
    seen.add(m.ref);
    const row: RoutingOverride = { ref: m.ref };
    if (m.rate !== undefined) {
      valid(m.rate && amount(m.rate.input) && amount(m.rate.output));
      row.rate = { input: m.rate.input, output: m.rate.output };
    }
    if (m.window !== undefined) {
      valid(whole(m.window, 256, 10_000_000));
      row.window = m.window;
    }
    if (m.tools !== undefined) {
      valid(typeof m.tools === "boolean");
      row.tools = m.tools;
    }
    if (m.evaluation !== undefined) {
      const ev = m.evaluation;
      valid(ev && whole(ev.total, 1, 1000000) && whole(ev.passed, 0, ev.total));
      row.evaluation = { passed: ev.passed, total: ev.total };
    }
    return row;
  });
  return {
    enabled: input.enabled,
    goal: input.goal,
    models,
    ...(input.dailyTokens === undefined ? {} : { dailyTokens: input.dailyTokens }),
    ...(input.taskUsd === undefined ? {} : { taskUsd: input.taskUsd }),
  };
}

export function estimateRoute(input: RoutingRequest): RouteEstimate {
  const text = input.subject ?? input.text;
  const tokens = countTokens(input.text) + (input.images ?? 0) * 1024;
  const hard =
    input.hard ||
    tokens >= 1800 ||
    /架构|跨模块|多文件|迁移|重构|并发|死锁|architecture|migration|refactor|concurren|deadlock|multi[- ]file/i.test(
      text,
    );
  const tools =
    hard ||
    /运行|工具|测试|执行|修改|修复|代码|构建|部署|文件|脚本|审查|\b(test|tests|build|code|run|fix|edit|debug|deploy|file|review|tool)\b/i.test(
      text,
    );
  const tier = hard ? "strong" : tools || tokens > 256 ? "balanced" : "fast";
  return {
    tier,
    input: Math.max(1, tokens),
    output: { strong: 4096, balanced: 2048, fast: 512 }[tier],
    tools,
  };
}

function mismatch(m: RoutingModelView, request: RoutingRequest) {
  return (
    (request.profileId && !m.agents.includes(request.profileId)) ||
    !m.agents.length ||
    (request.refs && !request.refs.includes(m.ref))
  );
}

export function rankRoutes(view: RoutingView, request: RoutingRequest, usedUsd = 0) {
  const estimate = estimateRoute(request);
  const { goal, dailyTokens, taskUsd } = view.policy;
  const order = { fast: 0, balanced: 1, strong: 2 };
  const exact = request.pinned !== undefined && view.models.some((m) => m.ref === request.pinned);
  const ranked = view.models.map((m, i): RouteOption => {
    const usd = m.rate
      ? (estimate.input * m.rate.input + estimate.output * m.rate.output) / 1e6
      : null;
    let blocked: RouteOption["blocked"];
    if (mismatch(m, request)) blocked = "agent";
    else if (
      request.pinned &&
      (exact ? m.ref : m.ref.slice(m.ref.indexOf("/") + 1)) !== request.pinned
    )
      blocked = "pinned";
    else if (request.exclude?.includes(m.ref)) blocked = "tried";
    else if (m.retryAt !== undefined) blocked = "cooldown";
    else if (estimate.input + estimate.output > (m.window ?? Infinity)) blocked = "context";
    else if (request.images && !m.vision) blocked = "images";
    else if (estimate.tools && !m.tools) blocked = "tools";
    else if (
      dailyTokens !== undefined &&
      view.tokens + estimate.input + estimate.output > dailyTokens
    )
      blocked = "daily-limit";
    else if (taskUsd !== undefined && (usd === null || !Number.isFinite(usedUsd)))
      blocked = "unknown-price";
    else if (taskUsd !== undefined && usedUsd + (usd ?? 0) > taskUsd) blocked = "task-limit";
    const desired =
      goal === "quality"
        ? 2
        : goal === "cost" && estimate.tier === "balanced"
          ? 0
          : order[estimate.tier];
    const distance = order[m.tier] - desired;
    const fit = distance < 0 ? distance * 32 : -distance * 17;
    // Shrink small samples towards neutral. The owner's tier order resolves close ties.
    const history =
      (m.successRate === null ? 0 : ((m.successRate - 0.75) * m.samples) / (m.samples + 4)) * 36;
    const evidence = m.evaluation
      ? ((m.evaluation.passed - 0.7 * m.evaluation.total) / (m.evaluation.total + 5)) * 42
      : 0;
    const delay = m.p95Ms === null ? 0 : Math.min(12, Math.log2(1 + m.p95Ms / 1000) * 2);
    const cost =
      (usd === null ? 0.45 : usd / (0.01 + usd)) *
      (goal === "cost" ? 32 : goal === "quality" ? 4 : 14);
    const score = 100 + fit + history + evidence - delay - cost - i / 1000;
    return {
      ref: m.ref,
      usd,
      score: Math.round(score * 1000) / 1000,
      ...(blocked ? { blocked } : {}),
    };
  });
  ranked.sort((a, b) => Number(!!a.blocked) - Number(!!b.blocked) || b.score - a.score);
  return { estimate, ranked };
}

interface Source {
  catalog(): RouteModel[];
  check?: (ref: string) => Promise<{ ok: boolean }>;
}
const DEMOTED = 120_000;
export class ModelRouting {
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly source: Source;
  private readonly failures = new Map<string, { count: number; until: number }>();
  private readonly probes = new Map<string, Promise<boolean>>();
  constructor(store: Store, clock: Clock, source: Source) {
    this.store = store;
    this.clock = clock;
    this.source = source;
  }
  private policy() {
    return this.store.getState<RoutingPolicy>(POLICY) ?? defaults();
  }
  enabled() {
    return this.policy().enabled;
  }
  private catalog() {
    return this.source.catalog().filter((m) => m.ref === this.store.memory.redact(m.ref));
  }
  configure(input: RoutingPolicy) {
    const policy = checkedPolicy(input, new Set(this.catalog().map((m) => m.ref)));
    this.store.setState(POLICY, policy);
    return this.view();
  }
  private ledger(): Ledger {
    const day = this.clock.now().toISOString().slice(0, 10);
    const saved = this.store.getState<Ledger>(LEDGER);
    return saved?.day === day ? saved : { day, tokens: 0, recent: saved?.recent ?? [] };
  }
  private models(policy: RoutingPolicy) {
    const now = this.clock.now().getTime();
    return this.catalog().map((model) => {
      const override = policy.models.find((row) => row.ref === model.ref);
      const until = this.failures.get(model.ref)?.until ?? 0;
      return {
        ...model,
        ...override,
        tools: override?.tools ?? true,
        ...(until > now ? { retryAt: until } : {}),
      };
    });
  }
  view(): RoutingView {
    const policy = this.policy();
    const tasks = this.store
      .tasks(100)
      .map((r) => r.task)
      .filter((t) => t.model);
    const windows = this.store.traces.recent(tasks.map((t) => t.id));
    const stats = new Map<string, { total: number; success: number; times: number[] }>();
    for (const task of tasks) {
      const spans = windows.get(task.id)?.spans;
      if (!task.model || !spans || spans.some((s) => s.kind === "fallback")) continue;
      const stat = stats.get(task.model) ?? { total: 0, success: 0, times: [] as number[] };
      for (const s of spans) {
        if (s.kind !== "turn" || s.parentId || !["ok", "error"].includes(s.status)) continue;
        stat.total++;
        if (s.status === "ok") {
          stat.success++;
          if (s.endedAt !== undefined) stat.times.push(Math.max(0, s.endedAt - s.startedAt));
        }
      }
      stats.set(task.model, stat);
    }
    const models = this.models(policy).map((m) => {
      const stat = stats.get(m.ref);
      const times = stat?.times.sort((a, b) => a - b) ?? [];
      return {
        ...m,
        samples: stat?.total ?? 0,
        successRate: stat?.total ? stat.success / stat.total : null,
        p95Ms: times[Math.ceil(times.length * 0.95) - 1] ?? null,
      };
    });
    return { policy, models, ...this.ledger() };
  }
  private spent(id: string) {
    const current = this.store.getState<{ usd: number | null }>(taskKey(id));
    return current?.usd === null ? Infinity : (current?.usd ?? 0);
  }
  failed(ref: string) {
    const count = Math.min(4, (this.failures.get(ref)?.count ?? 0) + 1);
    this.failures.set(ref, {
      count,
      until: this.clock.now().getTime() + Math.min(600000, DEMOTED * 2 ** (count - 1)),
    });
  }
  healthy(ref: string) {
    this.failures.delete(ref);
  }
  private check(ref: string) {
    const pending = this.probes.get(ref);
    if (pending) return pending;
    const check = this.source.check;
    if (!check) return Promise.resolve(true);
    const work = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), 15000);
        });
        const success = await Promise.race([timeout, check(ref).then((result) => result.ok)]);
        if (!success) this.failed(ref);
        return success;
      } catch {
        this.failed(ref);
        return false;
      } finally {
        clearTimeout(timer);
      }
    })().finally(() => this.probes.delete(ref));
    this.probes.set(ref, work);
    return work;
  }
  async choose(request: RoutingRequest, signal?: AbortSignal, taskId?: string) {
    const view = this.view();
    const { ranked } = rankRoutes(view, request, taskId ? this.spent(taskId) : 0);
    let count = 0;
    for (const option of ranked) {
      signal?.throwIfAborted();
      if (option.blocked) continue;
      if (++count > 4) break;
      const probe = this.check(option.ref);
      const ok = signal ? await abortable(probe, signal) : await probe;
      if (ok) return option.ref;
    }
    if (!count)
      throw new RoutingError("No compatible model fits the routing policy and remaining budget.");
    throw new RoutingError("No selected model passed its health check.");
  }
  /** Authorize exactly the request about to leave. Concurrent branches share one SQLite transaction boundary. */
  reserve(
    taskId: string,
    ref: string,
    profileId: string,
    request: RoutingRequest,
    via: RouteDecision["via"],
  ) {
    if (!this.enabled()) return;
    const policy = this.policy();
    const model = this.models(policy).find((m) => m.ref === ref);
    if (!model?.agents.includes(profileId))
      throw new RoutingError("The assigned model is no longer configured.");
    const estimate = estimateRoute(request);
    if (
      estimate.input + estimate.output > (model.window ?? Infinity) ||
      (request.images && !model.vision) ||
      (estimate.tools && !model.tools)
    )
      throw new RoutingError("The assigned model cannot handle this task.");
    const usd = model.rate
      ? (estimate.input * model.rate.input + estimate.output * model.rate.output) / 1e6
      : null;
    try {
      this.store.transaction(() => {
        const ledger = this.ledger();
        const next = ledger.tokens + estimate.input + estimate.output;
        if (policy.dailyTokens !== undefined && next > policy.dailyTokens)
          throw new RoutingError("The daily task token budget is exhausted.");
        const spent = this.spent(taskId);
        if (policy.taskUsd !== undefined && (usd === null || spent + usd > policy.taskUsd))
          throw new RoutingError(
            "The estimated task cost exceeds the limit or the rate is unknown.",
          );
        const decision: RouteDecision = {
          taskId,
          ref,
          at: this.clock.now().toISOString(),
          via,
          usd,
          ...estimate,
        };
        this.store.setState(taskKey(taskId), {
          usd: usd === null || !Number.isFinite(spent) ? null : spent + usd,
        });
        this.store.setState(LEDGER, {
          day: ledger.day,
          tokens: next,
          recent: [decision, ...ledger.recent].slice(0, 30),
        });
      });
    } catch (error) {
      if (error instanceof RoutingError) throw error;
      throw new RoutingError("Could not reserve the task budget.");
    }
  }
}

function abortable(work: Promise<boolean>, signal: AbortSignal) {
  return new Promise<boolean>((resolve, reject) => {
    const stop = () => reject(new RoutingError("Model selection stopped."));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    void work.then((ok) => {
      signal.removeEventListener("abort", stop);
      resolve(ok);
    }, stop);
  });
}
