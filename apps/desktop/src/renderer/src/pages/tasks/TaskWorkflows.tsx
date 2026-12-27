import type { WorkflowAction, WorkflowRun, WorkflowStep } from "@agentherd/host/api";
import {
  ArrowUpRight,
  CircleAlert,
  GitFork,
  ListChecks,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Square,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { Button, Field } from "../../components/ui";
import { host, useApp } from "../../store";
import { taskFullTime } from "../../tasks";
import {
  highlightedStep,
  manualOnly,
  reworkSteps,
  workflowError,
  workflowNames,
} from "../../workflows";
import { WorkflowEditor } from "./WorkflowEditor";
import { RunBadge, StepBadge, WorkflowGraph } from "./WorkflowGraph";
import { Criteria, VerificationResults } from "./WorkflowVerification";

type Change = (action: WorkflowAction) => void;
const muted = "text-ink-muted text-xs leading-relaxed";
const value = "selectable whitespace-pre-wrap break-words text-ink-2 text-sm leading-relaxed";
const panel = "min-h-0 overflow-y-auto rounded-card border border-line bg-surface p-4";

function StepDetail({
  run,
  node,
  names,
  busy,
  act,
  openTask,
}: {
  run: WorkflowRun;
  node: WorkflowStep;
  names: Map<string, string>;
  busy: boolean;
  act: Change;
  openTask: (id: string) => void;
}) {
  const linked = useApp(
    (s) => node.taskId !== undefined && s.tasks?.tasks.some((t) => t.id === node.taskId),
  );
  const [confirm, setConfirm] = useState<"retry" | "reject" | "resolve" | "rework">();
  const [prompt, setPrompt] = useState(node.prompt);
  const affected = reworkSteps(run, node.id);
  const actionable =
    node.status === "succeeded"
      ? affected.length > 0
      : run.status !== "cancelled" && run.status !== "succeeded";
  const dependency = (id: string) => run.nodes.find((n) => n.id === id)?.title ?? id;
  return (
    <section className={`${panel} flex-1 space-y-3`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <StepBadge status={node.status} />
          <h4 className="break-words font-semibold text-ink text-md">{node.title}</h4>
          {linked && node.taskId && (
            <Button
              size="sm"
              variant="link"
              onClick={() => {
                if (node.taskId) openTask(node.taskId);
              }}
            >
              查看任务
              <ArrowUpRight size={13} />
            </Button>
          )}
        </div>
        {actionable && !confirm && (
          <div className="flex gap-2">
            {affected.length > 0 && (
              <Button
                size="sm"
                disabled={busy}
                onClick={() => {
                  setPrompt(manualOnly(node.profileId) ? "" : node.prompt);
                  setConfirm("rework");
                }}
              >
                <RefreshCw size={12} />
                返工
              </Button>
            )}
            {node.status === "waiting" && (
              <>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={busy}
                  onClick={() => setConfirm("reject")}
                >
                  拒绝
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={busy}
                  onClick={() => act({ type: "approve", nodeId: node.id })}
                >
                  允许执行
                </Button>
              </>
            )}
            {(node.status === "failed" || node.status === "interrupted") && (
              <Button size="sm" disabled={busy} onClick={() => setConfirm("retry")}>
                <RefreshCw size={12} />
                重试节点
              </Button>
            )}
            {node.status === "conflict" && (
              <Button size="sm" disabled={busy} onClick={() => setConfirm("resolve")}>
                已处理冲突
              </Button>
            )}
          </div>
        )}
      </div>
      <p className={muted}>
        {names.get(node.profileId) ?? node.profileId} · {node.model ?? "默认模型"} · 已尝试{" "}
        {node.attempts} 次 · 启动重试上限 {node.retries} 次
        {node.approval && (node.approved ? " · 已确认" : " · 执行前需确认")}
        {node.startedAt && ` · ${taskFullTime(node.startedAt)} 开始`}
        {node.endedAt && ` · ${taskFullTime(node.endedAt)} 结束`}
      </p>
      {node.verify && <Criteria rule={node.verify} />}
      {node.checks?.length ? <VerificationResults checks={node.checks} /> : null}
      {node.error && (
        <p className="selectable break-words rounded-md bg-danger-soft px-3 py-2 text-danger-text text-sm">
          {node.error}
        </p>
      )}
      {!!node.conflicts?.length && (
        <div className="space-y-1.5 rounded-md bg-warning-soft p-3 text-sm text-warning-text">
          <p>
            {node.status === "succeeded"
              ? "已接受项目当前版本。"
              : "并行修改产生冲突，请先在项目中逐项核实并处理。"}
            {node.conflictCount !== undefined &&
              node.conflictCount > node.conflicts.length &&
              `共 ${node.conflictCount} 个文件，仅显示前 ${node.conflicts.length} 个。`}
          </p>
          {node.conflicts.map((path) => (
            <div key={path} className="selectable break-all font-mono text-xs">
              {path}
            </div>
          ))}
          {node.verify && <p>验收结果仅限任务副本，保留的项目版本需要另行核实。</p>}
        </div>
      )}
      {actionable && confirm && (
        <div className="space-y-2 rounded-lg border border-line bg-inset p-3">
          {confirm === "rework" && (
            <div className="space-y-1 text-sm">
              <p className="font-medium text-ink">
                重新执行此节点和所有下游节点（共 {affected.length} 个）
              </p>
              <ol className="flex flex-wrap gap-1.5">
                {affected.map((step) => (
                  <li
                    key={step.id}
                    className="max-w-full break-all rounded bg-control-hover px-2 py-1 text-ink-2 text-xs"
                  >
                    {step.title}
                  </li>
                ))}
              </ol>
              <p className={muted}>
                以上节点的结果和执行确认将清除，需确认的节点会再次询问。其他分支的结果保留。
                {run.status === "paused" ? "继续调度后开始。" : "确认后立即调度。"}
              </p>
            </div>
          )}
          {(confirm === "retry" || confirm === "rework") && (
            <Field label={confirm === "rework" ? "返工指令" : "重试指令"}>
              <textarea
                value={prompt}
                placeholder={manualOnly(node.profileId) ? "请亲自填写本次指令" : "请填写本次指令"}
                maxLength={4000}
                onChange={(e) => setPrompt(e.target.value)}
                className="ah-input h-20! resize-none py-2!"
              />
            </Field>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <span className="mr-auto text-sm text-warning-text">
              {confirm === "retry" || confirm === "rework"
                ? "已执行的操作可能重复。请先核实之前的结果。"
                : confirm === "resolve"
                  ? "接受项目当前文件，不会覆盖项目内容。"
                  : "拒绝后此节点将失败，依赖它的节点不会开始。"}
            </span>
            <Button size="sm" disabled={busy} onClick={() => setConfirm(undefined)}>
              返回
            </Button>
            <Button
              size="sm"
              variant={confirm === "reject" ? "danger" : "primary"}
              disabled={busy || ((confirm === "retry" || confirm === "rework") && !prompt.trim())}
              onClick={() =>
                act(
                  confirm === "rework"
                    ? { type: "rework", nodeId: node.id, prompt }
                    : confirm === "retry"
                      ? {
                          type: "retry",
                          nodeId: node.id,
                          ...(prompt !== node.prompt ? { prompt } : {}),
                        }
                      : { type: confirm, nodeId: node.id },
                )
              }
            >
              {confirm === "rework"
                ? "确认返工"
                : confirm === "retry"
                  ? "确认重试"
                  : confirm === "resolve"
                    ? "接受当前版本"
                    : "确认拒绝"}
            </Button>
          </div>
        </div>
      )}
      <div className="grid grid-cols-2 gap-4 border-line border-t pt-3">
        <div className="min-w-0 space-y-1.5">
          <h5 className="font-medium text-ink text-sm">任务指令</h5>
          <p className={value}>{node.prompt}</p>
          <p className={`${muted} break-words`}>
            前置节点　{node.needs.map(dependency).join("、") || "无"}
          </p>
        </div>
        <div className="min-w-0 space-y-1.5">
          <h5 className="font-medium text-ink text-sm">节点结果</h5>
          <p className={node.output ? value : muted}>
            {node.output ||
              (node.status === "waiting" ? "确认后才会开始，工具权限仍需按规则审批。" : "尚无输出")}
          </p>
        </div>
      </div>
    </section>
  );
}

function RunPanel({
  run,
  names,
  busy,
  act,
  openTask,
}: {
  run: WorkflowRun;
  names: Map<string, string>;
  busy: boolean;
  act: Change;
  openTask: (id: string) => void;
}) {
  const [nodeId, pick] = useState<string>();
  const [summary, setSummary] = useState(run.status === "succeeded");
  const [cancel, setCancel] = useState(false);
  const selected = run.nodes.find((n) => n.id === nodeId) ?? highlightedStep(run);
  const finished = run.nodes.filter((n) => n.status === "succeeded").length;
  const isFinal = run.status === "succeeded" || run.status === "cancelled";
  return (
    <>
      <div className="flex shrink-0 items-center justify-between gap-3 px-1">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2">
            <RunBadge status={run.status} />
            <h4 className="truncate font-semibold text-base text-ink" title={run.goal}>
              {run.goal}
            </h4>
          </div>
          <div className={`${muted} flex items-center gap-2 tabular-nums`}>
            <span title={run.project} className="max-w-60 truncate">
              {run.project ?? "独立临时目录"}
            </span>
            · 完成 {finished} / {run.nodes.length} · 最多并行 {run.concurrency} 个 · 更新于{" "}
            {taskFullTime(run.updatedAt)}
          </div>
        </div>
        {!isFinal && (
          <div className="flex shrink-0 gap-2">
            {run.status === "paused" && (
              <Button size="sm" disabled={busy} onClick={() => act({ type: "resume" })}>
                <Play size={12} />
                继续调度
              </Button>
            )}
            {(run.status === "running" || run.status === "waiting") && (
              <Button
                size="sm"
                disabled={busy}
                onClick={() => act({ type: "pause" })}
                title="只暂停后续调度，正在执行的节点会继续"
              >
                <Pause size={12} />
                暂停调度
              </Button>
            )}
            <Button size="sm" disabled={busy || cancel} onClick={() => setCancel(true)}>
              <Square size={11} />
              取消协作
            </Button>
          </div>
        )}
      </div>
      {cancel && !isFinal ? (
        <div className="flex items-center gap-2 rounded-md bg-danger-soft px-3 py-2 text-danger-text text-sm">
          <p className="mr-auto">取消后将停止正在执行的节点。已经产生的修改不会撤销。</p>
          <Button size="sm" disabled={busy} onClick={() => setCancel(false)}>
            返回
          </Button>
          <Button
            size="sm"
            disabled={busy}
            variant="danger"
            onClick={() => act({ type: "cancel" })}
          >
            确认取消
          </Button>
        </div>
      ) : run.status === "paused" ? (
        <p className="px-1 text-sm text-warning-text">
          已暂停后续调度，正在执行的节点会继续。中断的节点需要单独重试。
        </p>
      ) : null}
      <div className="flex min-h-[130px] flex-1 flex-col [&>div]:flex-1">
        <WorkflowGraph
          nodes={run.nodes}
          steps={run.nodes}
          selected={summary ? undefined : selected?.id}
          onPick={(id) => {
            pick(id);
            setSummary(false);
          }}
          names={names}
        />
      </div>
      <div className="flex shrink-0 items-center justify-between gap-3 px-1">
        <div className="flex items-center gap-1">
          <Button
            size="sm"
            aria-pressed={!summary}
            variant={summary ? "ghost" : "secondary"}
            onClick={() => setSummary(false)}
          >
            <GitFork size={13} />
            节点详情
          </Button>
          <Button
            size="sm"
            aria-pressed={summary}
            variant={summary ? "secondary" : "ghost"}
            onClick={() => setSummary(true)}
          >
            <ListChecks size={13} />
            协作汇总
          </Button>
        </div>
        <span className={muted}>选择节点查看指令、结果和待处理事项</span>
      </div>
      {summary ? (
        <section className={`${panel} flex-1 space-y-2`}>
          <h4 className="font-semibold text-ink text-md">协作目标</h4>
          <p className={value}>{run.goal}</p>
          <h4 className="border-line border-t pt-3 font-semibold text-ink text-md">结果汇总</h4>
          <p className={value}>{run.summary || "暂无汇总，等待节点完成。"}</p>
        </section>
      ) : (
        selected && (
          <StepDetail
            key={`${selected.id}:${selected.status}:${selected.attempts}`}
            node={selected}
            run={run}
            names={names}
            busy={busy}
            act={act}
            openTask={openTask}
          />
        )
      )}
    </>
  );
}

export function TaskWorkflows({ onClose }: { onClose: () => void }) {
  const agents = useApp((s) => s.agents);
  const profiles = useApp((s) => s.status?.profiles ?? EMPTY);
  const names = new Map(profiles.map((id) => [id, agents.find((a) => a.id === id)?.name ?? id]));
  const [runs, setRuns] = useState<WorkflowRun[]>();
  const [current, setCurrent] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [offline, setOffline] = useState(false);
  const refresh = useRef<() => void>(() => {});
  const generation = useRef(0);
  useEffect(() => {
    let stopped = false;
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      if (stopped || pending) return;
      pending = true;
      clearTimeout(timer);
      const request = generation.current;
      try {
        const views = await host().workflows();
        if (!stopped && request === generation.current) {
          setRuns(views);
          setOffline(false);
        }
      } catch {
        if (!stopped && request === generation.current) setOffline(true);
      } finally {
        pending = false;
        if (!stopped) timer = setTimeout(load, 2000);
      }
    };
    refresh.current = load;
    void load();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);
  const show = (next: WorkflowRun) => {
    generation.current++;
    setRuns((old) => [next, ...(old ?? []).filter((row) => row.id !== next.id)]);
    setError("");
    setCurrent(next.id);
    setEditing(false);
  };
  const run = runs?.find((r) => r.id === current) ?? runs?.[0];
  const creating = editing || runs?.length === 0;
  const act = async (action: WorkflowAction) => {
    if (!run || busy || offline) return;
    setBusy(true);
    setError("");
    generation.current++;
    try {
      show(await host().workflowAction(run.id, run.revision, action));
    } catch (e) {
      setError(workflowError(e));
      refresh.current();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      size="large"
      title="多 Agent 协作"
      description={creating ? "新建计划" : undefined}
      onClose={onClose}
    >
      {offline && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-md bg-warning-soft px-3 py-2 text-sm text-warning-text"
        >
          <CircleAlert size={14} />
          协作状态读取失败，当前记录可能已过期。
          <Button size="sm" onClick={() => refresh.current()}>
            重试
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-danger-text text-sm">
          {error}
        </p>
      )}
      {runs === undefined && !offline && (
        <p className="m-auto text-ink-muted text-sm">正在读取协作记录…</p>
      )}
      {creating ? (
        <WorkflowEditor
          names={names}
          onStarted={show}
          onBack={runs?.length ? () => setEditing(false) : undefined}
        />
      ) : (
        run && (
          <>
            <div className="flex items-center justify-between gap-2 px-1">
              <label className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 text-ink-muted text-sm">协作记录</span>
                <select
                  className="ah-input max-w-[min(54vw,470px)]"
                  aria-label="协作记录"
                  disabled={busy}
                  value={run.id}
                  onChange={(e) => {
                    setCurrent(e.target.value);
                    setError("");
                  }}
                >
                  {runs?.map((r) => (
                    <option key={r.id} value={r.id}>
                      {workflowNames[r.status]} · {r.goal}
                    </option>
                  ))}
                </select>
              </label>
              <Button
                variant="primary"
                disabled={busy || offline}
                onClick={() => {
                  setError("");
                  setEditing(true);
                }}
              >
                <Plus size={14} />
                新建协作
              </Button>
            </div>
            <RunPanel
              key={run.id}
              run={run}
              names={names}
              busy={busy || offline}
              act={(action) => void act(action)}
              openTask={(id) => {
                onClose();
                useApp.setState({ openTask: id });
              }}
            />
          </>
        )
      )}
    </Modal>
  );
}
const EMPTY: string[] = [];
