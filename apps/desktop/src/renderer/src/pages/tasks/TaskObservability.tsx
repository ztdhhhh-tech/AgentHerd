import type { TaskMetricsView, TaskSpan, TaskTraceView } from "@agentherd/host/api";
import { Activity, ArrowLeft, ChevronRight, CircleAlert, Gauge, RotateCw } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { Badge, Button, type Tone } from "../../components/ui";
import { host, type Task } from "../../store";
import {
  elapsed,
  outcomes,
  phases,
  rate,
  reasons,
  timeline,
  tools,
  traceTime,
} from "../../task-trace";
import { VerificationResults } from "./WorkflowVerification";

const tones: Record<TaskSpan["status"], Tone> = {
  running: "blue",
  ok: "green",
  error: "red",
  denied: "amber",
  cancelled: "gray",
  interrupted: "amber",
};
const bars: Record<TaskSpan["status"], string> = {
  running: "bg-accent",
  ok: "bg-accent/65",
  error: "bg-danger",
  denied: "bg-warning",
  cancelled: "bg-ink-dim",
  interrupted: "bg-warning",
};
const time = (ms: number) =>
  new Date(ms).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
const amount = (cost: { currency: string; amount: number }) =>
  `${cost.amount.toLocaleString("zh-CN", { maximumSignificantDigits: 6 })} ${cost.currency}`;
const total = (t: TaskMetricsView["turns"]) =>
  t.ok + t.error + t.interrupted + t.running + t.cancelled;
const surface = "overflow-hidden rounded-card border border-line bg-surface";
const section =
  "flex items-center justify-between gap-3 border-line border-b px-4 py-3 font-semibold text-ink text-md";
const empty = "p-5 text-center text-ink-muted text-sm";

function Figure({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1">
      <div className="text-ink-muted text-xs">{name}</div>
      <div className="font-semibold text-[18px] text-ink leading-tight tracking-tight tabular-nums">
        {children}
      </div>
    </div>
  );
}

type Navigate = (id: string, spanId?: string) => void;
function Summary({
  data,
  tasks,
  open,
}: {
  data: TaskMetricsView;
  tasks: readonly Task[];
  open: Navigate;
}) {
  const { turns, agents, incidents, usage, costs } = data;
  const taskName = (id: string) =>
    tasks.find((t) => t.id === id)?.title ?? `任务 ${id.slice(0, 8)}`;
  if (!data.traced)
    return <div className={empty}>最近的任务暂无追踪记录。新运行的任务会显示在这里。</div>;
  return (
    <div className="min-h-0 space-y-4 overflow-auto p-1 text-sm">
      <div className={surface}>
        <div className="flex flex-wrap justify-between gap-2 px-4 pt-3 text-ink-muted text-xs">
          <span>
            最近更新的 {data.sampled} 个任务中，{data.traced} 个有记录
            {data.truncated > 0 ? `，其中 ${data.truncated} 个只统计保留的记录` : ""}
          </span>
          <span>按最近使用的 Agent 分组</span>
        </div>
        <div className="grid grid-cols-3 gap-4 px-4 py-4 tabular-nums md:grid-cols-6">
          <Figure name="执行轮次">{total(turns)}</Figure>
          <Figure name="轮次成功率">{rate(turns.successRate)}</Figure>
          <Figure name="成功耗时 P50">{traceTime(turns.p50Ms)}</Figure>
          <Figure name="成功耗时 P95">{traceTime(turns.p95Ms)}</Figure>
          <Figure name="失败或中断">
            <span className={turns.error + turns.interrupted ? "text-danger-text" : ""}>
              {turns.error + turns.interrupted}
            </span>
          </Figure>
          <Figure name="进行中">{turns.running}</Figure>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full whitespace-nowrap text-right text-ink-2 text-sm tabular-nums">
            <thead className="border-line border-y bg-inset text-ink-muted text-xs">
              <tr>
                {[
                  "Agent",
                  "任务",
                  "轮次",
                  "成功",
                  "失败",
                  "中断",
                  "取消",
                  "进行中",
                  "成功率",
                  "P95",
                ].map((name, i) => (
                  <th
                    key={name}
                    className={`px-3 py-2 font-medium ${i === 0 ? "pl-4 text-left" : ""}`}
                  >
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {agents.map(({ agent, tasks: count, turns: t }) => (
                <tr key={agent} className="hover:bg-hover">
                  <th
                    title={agent}
                    scope="row"
                    className="max-w-48 truncate px-3 py-2.5 pl-4 text-left font-medium text-ink"
                  >
                    {agent}
                  </th>
                  <td className="px-3">{count}</td>
                  <td className="px-3">{total(t)}</td>
                  <td className="px-3">{t.ok}</td>
                  <td className={t.error ? "px-3 text-danger-text" : "px-3"}>{t.error}</td>
                  <td className="px-3">{t.interrupted}</td>
                  <td className="px-3">{t.cancelled}</td>
                  <td className="px-3">{t.running}</td>
                  <td className="px-3">
                    <div className="flex items-center justify-end gap-2">
                      {t.successRate !== null && (
                        <div className="h-1.5 w-16 overflow-hidden rounded-full bg-control-hover">
                          <div
                            className="h-full rounded-full bg-success"
                            style={{ width: rate(t.successRate) }}
                          />
                        </div>
                      )}
                      {rate(t.successRate)}
                    </div>
                  </td>
                  <td className="px-3">{traceTime(t.p95Ms)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="border-line border-t px-4 py-2.5 text-ink-muted text-xs">
          成功指正常结束的执行轮次。成功率不计入已取消和进行中的轮次。P95 表示 95%
          的成功轮次在该时间内完成。
        </p>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <section className={surface}>
          <h4 className={section}>
            最近异常 <Badge tone={incidents.length ? "red" : "gray"}>{incidents.length} 条</Badge>
          </h4>
          {!incidents.length ? (
            <p className={empty}>没有失败或中断的执行记录</p>
          ) : (
            <div className="divide-y divide-line">
              {incidents.map((item) => (
                <button
                  key={item.spanId}
                  type="button"
                  className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-hover"
                  onClick={() => open(item.taskId, item.spanId)}
                >
                  <CircleAlert size={15} className="shrink-0 text-danger-text" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-ink">{taskName(item.taskId)}</div>
                    <div className="mt-1 text-ink-muted text-xs tabular-nums">
                      {time(item.at)} · {phases[item.kind]} ·{" "}
                      {item.reason ? reasons[item.reason] : outcomes[item.status]}
                    </div>
                  </div>
                  <ChevronRight size={15} className="shrink-0 text-ink-muted" />
                </button>
              ))}
            </div>
          )}
        </section>
        <section className={surface}>
          <h4 className={section}>
            上下文与会话费用{" "}
            <span className="font-normal text-ink-muted text-xs">各任务最后一次上报</span>
          </h4>
          {!usage.length ? (
            <p className={empty}>Agent 尚未上报上下文用量</p>
          ) : (
            <>
              <div className="flex flex-wrap gap-2 border-line border-b px-4 py-2.5 text-ink-2 text-xs">
                {costs.length
                  ? costs.map((c) => (
                      <span key={c.currency}>
                        {c.tasks} 个任务合计 <b className="text-ink tabular-nums">{amount(c)}</b>
                      </span>
                    ))
                  : "会话费用未上报"}
              </div>
              <div className="divide-y divide-line">
                {usage.map((u) => (
                  <button
                    key={u.taskId}
                    type="button"
                    className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-hover"
                    onClick={() => open(u.taskId)}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-ink">{taskName(u.taskId)}</div>
                      <div className="mt-1 flex items-center gap-2 text-ink-muted text-xs tabular-nums">
                        <div className="h-1.5 w-20 rounded-full bg-control-hover">
                          <div
                            className="h-full rounded-full bg-accent"
                            style={{ width: rate(Math.min(1, u.used / u.size)) }}
                          />
                        </div>
                        {u.used.toLocaleString()} / {u.size.toLocaleString()} tokens
                      </div>
                    </div>
                    <span className="text-ink-2 text-xs tabular-nums">
                      {u.cost ? amount(u.cost) : "费用未上报"}
                    </span>
                    <ChevronRight size={15} className="text-ink-muted" />
                  </button>
                ))}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}

function Trace({ data, initial }: { data: TaskTraceView; initial: string | undefined }) {
  const groups = timeline(data);
  const [selected, pick] = useState(initial);
  const current = groups.find((g) => g.root.id === selected) ?? groups[0];
  if (!current)
    return <div className={empty}>该任务暂无执行追踪。旧版本的任务从下次运行起开始记录。</div>;
  const { root, steps, range, duration } = current;
  const response = steps.find((s) => s.span.kind === "firstOutput");
  const usage = root.usage;
  const checks = (data.checks ?? []).filter((c) => c.turnId === root.id);
  return (
    <>
      {data.truncated && (
        <p className="text-warning-text text-xs">
          仅显示最近保留的 256 条记录，部分早期阶段可能缺失。
        </p>
      )}
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(148px,21%)_1fr] gap-3 p-1">
        <aside className={`${surface} flex min-h-0 flex-col`}>
          <h4 className={section}>
            执行记录 <span className="font-normal text-ink-muted text-xs">最新在前</span>
          </h4>
          <div className="min-h-0 overflow-auto">
            {groups.map((g) => (
              <button
                type="button"
                key={g.root.id}
                aria-pressed={g.root.id === root.id}
                className={`block w-full border-line border-b border-l-2 px-3 py-3 text-left ${g.root.id === root.id ? "border-l-accent bg-accent-soft" : "border-l-transparent hover:bg-hover"}`}
                onClick={() => pick(g.root.id)}
              >
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span className="font-medium text-ink text-sm">{phases[g.root.kind]}</span>
                  <Badge tone={tones[g.root.status]}>{outcomes[g.root.status]}</Badge>
                </div>
                <div className="mt-1.5 text-ink-muted text-xs tabular-nums">
                  {time(g.root.startedAt)}
                </div>
                {g.root.usage && (
                  <div className="mt-2 flex items-center gap-2 text-ink-muted text-xs">
                    <div className="h-1 min-w-4 flex-1 rounded-full bg-control-hover">
                      <div
                        className="h-full rounded-full bg-accent"
                        style={{ width: rate(Math.min(1, g.root.usage.used / g.root.usage.size)) }}
                      />
                    </div>
                    上下文 {rate(g.root.usage.used / g.root.usage.size)}
                  </div>
                )}
              </button>
            ))}
          </div>
        </aside>
        <div key={root.id} className={`${surface} min-w-0 overflow-y-auto`}>
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-4">
            <div className="flex items-center gap-2 font-semibold text-ink text-md">
              {phases[root.kind]}
              <Badge tone={tones[root.status]}>
                {root.reason ? reasons[root.reason] : outcomes[root.status]}
              </Badge>
            </div>
            <span className="text-ink-muted text-xs tabular-nums">{time(root.startedAt)} 开始</span>
          </div>
          <div className="grid grid-cols-2 gap-4 px-4 py-4 md:grid-cols-4">
            <Figure name={root.status === "running" ? "已用时间" : "总耗时"}>
              {traceTime(duration)}
            </Figure>
            <Figure name="首次文字回复">
              {traceTime(response ? elapsed(response.span, data.now) : null)}
            </Figure>
            <Figure name="工具调用">{steps.filter((s) => s.span.kind === "tool").length}</Figure>
            <Figure name="权限审批">
              {steps.filter((s) => s.span.kind === "approval").length}
            </Figure>
          </div>
          {root.kind === "turn" && (
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1 border-line border-t px-4 py-2.5 text-ink-2 text-xs tabular-nums">
              <span>
                上下文　
                {usage
                  ? `${usage.used.toLocaleString()} / ${usage.size.toLocaleString()} tokens`
                  : "未上报"}
              </span>
              <span>会话累计费用　{usage?.cost ? amount(usage.cost) : "未上报"}</span>
            </div>
          )}
          {!!checks.length && (
            <div className="px-4 pb-3">
              <VerificationResults checks={checks} />
            </div>
          )}
          <div className="overflow-x-auto">
            <div className="min-w-[520px]">
              <div className="grid grid-cols-[150px_1fr_88px_96px] items-center border-line border-y bg-inset px-4 py-2.5 text-ink-muted text-xs tabular-nums">
                <span>执行阶段</span>
                <div className="flex justify-between">
                  <span>0</span>
                  <span>{traceTime(Math.round(range / 2))}</span>
                  <span>{traceTime(range)}</span>
                </div>
                <span className="text-right">耗时</span>
                <span className="text-right">结果</span>
              </div>
              <div className="divide-y divide-line">
                {steps.map(({ span, depth }) => {
                  const length = elapsed(span, data.now);
                  const left = Math.min(
                    100,
                    Math.max(0, (100 * (span.startedAt - root.startedAt)) / range),
                  );
                  const label = span.tool
                    ? `${phases[span.kind]} · ${tools[span.tool]}`
                    : phases[span.kind];
                  return (
                    <div
                      key={span.id}
                      className="grid grid-cols-[150px_1fr_88px_96px] items-center px-4 text-sm tabular-nums hover:bg-hover"
                    >
                      <div
                        className="truncate pr-2 text-ink-2"
                        style={{ paddingLeft: Math.min(3, depth - 1) * 10 }}
                        title={label}
                      >
                        {label}
                      </div>
                      <div
                        className="relative flex h-10 items-center overflow-hidden border-line border-x"
                        title={`开始于 +${traceTime(Math.max(0, span.startedAt - root.startedAt))}`}
                      >
                        {[25, 50, 75].map((x) => (
                          <div
                            key={x}
                            className="absolute h-full border-line border-l"
                            style={{ left: `${x}%` }}
                          />
                        ))}
                        <div
                          className={`absolute h-2.5 rounded-sm ${bars[span.status]}`}
                          style={{
                            left: `min(${left}%, calc(100% - 3px))`,
                            width: `max(3px, ${(100 * (length ?? 0)) / range}%)`,
                          }}
                        />
                      </div>
                      <span className="text-right text-ink-2">{traceTime(length)}</span>
                      <div className="flex justify-end">
                        <Badge tone={tones[span.status]}>
                          {span.reason
                            ? reasons[span.reason]
                            : span.kind === "approval" && span.status === "ok"
                              ? "允许"
                              : outcomes[span.status]}
                        </Badge>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
          {!steps.length && <p className={empty}>此记录没有子阶段</p>}
          <p className="border-line border-t px-4 py-3 text-ink-muted text-xs">
            时间轴从本次执行开始。子阶段可同时发生，耗时不累加。未记录结束时间的阶段以横线表示。
          </p>
        </div>
      </div>
    </>
  );
}

function LiveView({
  taskId,
  spanId,
  tasks,
  open,
}: {
  taskId: string | null;
  spanId: string | undefined;
  tasks: readonly Task[];
  open: Navigate;
}) {
  const [data, setData] = useState<TaskTraceView | TaskMetricsView>();
  const [failed, setFailed] = useState(false);
  const retry = useRef<() => void>(() => {});
  useEffect(() => {
    let stopped = false;
    let loading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      if (loading || stopped) return;
      loading = true;
      clearTimeout(timer);
      try {
        const result =
          taskId === null ? await host().taskMetrics() : await host().taskTrace(taskId);
        if (!stopped) {
          setData(result);
          setFailed(false);
        }
      } catch {
        if (!stopped) setFailed(true);
      } finally {
        loading = false;
        if (!stopped) timer = setTimeout(load, taskId === null ? 8000 : 2500);
      }
    };
    retry.current = load;
    void load();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [taskId]);
  return (
    <>
      {failed && (
        <div
          role="alert"
          className="flex items-center justify-between rounded-md bg-warning-soft px-3 py-2 text-warning-text text-xs"
        >
          {data ? "刷新失败，当前为上一次的记录" : "暂时无法读取运行记录"}
          <Button size="sm" onClick={() => retry.current()}>
            <RotateCw size={12} />
            重试
          </Button>
        </div>
      )}
      {!data && !failed && <p className={empty}>正在读取运行记录…</p>}
      {data &&
        ("spans" in data ? (
          <Trace data={data} initial={spanId} />
        ) : (
          <Summary data={data} open={open} tasks={tasks} />
        ))}
    </>
  );
}

export function TaskObservability({
  initial,
  tasks,
  onClose,
}: {
  initial: string | null;
  tasks: readonly Task[];
  onClose: () => void;
}) {
  const [id, setId] = useState(initial);
  const [spanId, setSpanId] = useState<string>();
  const open = (value: string | null, span?: string) => {
    setId(value);
    setSpanId(span);
  };
  const selected = tasks.find((t) => t.id === id);
  return (
    <Modal
      size="large"
      title={id === null ? "运行统计" : "执行追踪"}
      description={
        id === null ? "最近更新的任务 · 最多 100 个" : (selected?.title ?? `任务 ${id.slice(0, 8)}`)
      }
      onClose={onClose}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
        {id !== null ? (
          <Button size="sm" onClick={() => open(null)}>
            <ArrowLeft size={13} />
            运行统计
          </Button>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-ink-2 text-xs">
            <Gauge size={14} /> 自动刷新 · 仅统计本机记录
          </span>
        )}
        <label className="flex min-w-0 items-center gap-1.5 text-ink-muted text-xs">
          <Activity size={14} />
          <select
            aria-label="选择任务查看执行追踪"
            value={id ?? ""}
            className="max-w-[min(360px,52vw)] rounded-md border border-line bg-surface px-2 py-1 text-ink text-sm"
            onChange={(e) => open(e.target.value || null)}
          >
            <option value="">查看任务执行追踪</option>
            {id !== null && !selected && <option value={id}>任务 {id.slice(0, 8)}</option>}
            {tasks.map((t) => (
              <option value={t.id} key={t.id}>
                {t.title}
              </option>
            ))}
          </select>
        </label>
      </div>
      <LiveView key={id ?? "overview"} taskId={id} tasks={tasks} open={open} spanId={spanId} />
    </Modal>
  );
}
