import type { WorkflowNode, WorkflowPlan, WorkflowRun } from "@agentherd/host/api";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  FolderOpen,
  GitFork,
  ListPlus,
  Plus,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { Badge, Button, Field, Segmented, Switch } from "../../components/ui";
import { host } from "../../store";
import {
  changeAgent,
  freshNode,
  manualOnly,
  planError,
  removeNode,
  setupError,
  unavailableInputs,
  workflowError,
} from "../../workflows";
import { WorkflowGraph } from "./WorkflowGraph";
import { Criteria, VerificationEditor } from "./WorkflowVerification";

const panel = "min-h-0 overflow-y-auto rounded-card border border-line bg-surface";
const textBox = "ah-input resize-none py-2! leading-relaxed!";
const note = "text-ink-muted text-xs leading-relaxed";
const tag =
  "inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50";
function choice(on: boolean) {
  return (
    tag +
    (on
      ? " border-accent/50 bg-accent-soft text-accent-text"
      : " border-line-strong bg-control text-ink-2 hover:bg-control-hover")
  );
}

function NodeEditor({
  git,
  node,
  nodes,
  names,
  update,
  remove,
}: {
  git: boolean;
  node: WorkflowNode;
  nodes: WorkflowNode[];
  names: Map<string, string>;
  update: (node: WorkflowNode) => void;
  remove: () => void;
}) {
  const blocked = unavailableInputs(nodes, node.id);
  const direct = manualOnly(node.profileId);
  const reason = direct
    ? "这个 Agent 仅接受你填写的独立指令，不能接收上游结果或自动重试。"
    : "选择前置节点。它们全部完成后才能开始，结果会随任务传给此 Agent。";
  return (
    <div className={`${panel} space-y-4 p-4`}>
      <div className="flex items-center justify-between">
        <h4 className="font-semibold text-ink text-md">编辑节点</h4>
        <Button variant="ghost" size="sm" onClick={remove} className="hover:text-danger-text">
          <Trash2 size={13} />
          移除节点
        </Button>
      </div>
      <Field label="节点名称">
        <input
          className="ah-input"
          value={node.title}
          maxLength={100}
          placeholder="例如，检查订单状态流转"
          onChange={(e) => update({ ...node, title: e.target.value })}
        />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="执行 Agent">
          <select
            className="ah-input"
            value={node.profileId}
            onChange={(e) => update(changeAgent(node, e.target.value))}
          >
            {!names.has(node.profileId) && (
              <option value={node.profileId} disabled>
                {node.profileId} 不可用
              </option>
            )}
            {[...names].map(([id, name]) => (
              <option value={id} key={id}>
                {name}
                {manualOnly(id) ? " · 仅手动" : ""}
              </option>
            ))}
          </select>
        </Field>
        <Field label="指定模型（可选）">
          <input
            placeholder="使用默认模型"
            className="ah-input"
            maxLength={200}
            value={node.model ?? ""}
            onChange={(e) => {
              const next = { ...node };
              if (e.target.value) next.model = e.target.value;
              else delete next.model;
              update(next);
            }}
          />
        </Field>
      </div>
      <Field label="任务指令">
        <textarea
          className={`${textBox} h-24!`}
          placeholder="写明要完成的工作、限制和交付内容"
          value={node.prompt}
          maxLength={4000}
          onChange={(e) => update({ ...node, prompt: e.target.value })}
        />
      </Field>
      <div>
        <h5 className="font-medium text-ink text-md">
          前置节点{" "}
          <span className={note}>
            {node.needs.length === 0 ? "独立执行" : `已选 ${node.needs.length} 个`}
          </span>
        </h5>
        <p className={note}>{reason}</p>
        {!direct && nodes.length > 1 && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            {nodes.map((n, i) => {
              if (n.id === node.id) return null;
              const on = node.needs.includes(n.id);
              return (
                <button
                  type="button"
                  key={n.id}
                  aria-pressed={on}
                  disabled={blocked.has(n.id)}
                  title={blocked.has(n.id) ? "无法依赖自己的下游节点" : n.title}
                  className={`${choice(on)} max-w-full`}
                  onClick={() =>
                    update({
                      ...node,
                      needs: on ? node.needs.filter((id) => id !== n.id) : [...node.needs, n.id],
                    })
                  }
                >
                  {on && <Check size={13} />}
                  <span className="truncate">{n.title || `节点 ${i + 1}`}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-line border-t pt-3">
        <div className="flex items-center gap-2 text-ink text-sm">
          <Switch
            label="执行前需我确认"
            checked={node.approval}
            onChange={(v) => update({ ...node, approval: v })}
          />
          执行前需我确认
        </div>
        <label className="flex items-center gap-2 text-ink-2 text-sm">
          启动失败重试
          <select
            aria-label="启动失败重试"
            className="ah-input w-auto!"
            disabled={direct}
            value={node.retries}
            onChange={(e) => update({ ...node, retries: Number(e.target.value) })}
          >
            {[0, 1, 2].map((n) => (
              <option value={n} key={n}>
                {n === 0 ? "不重试" : `${n} 次`}
              </option>
            ))}
          </select>
        </label>
      </div>
      <VerificationEditor node={node} update={update} git={git} />
    </div>
  );
}

function Review({
  plan,
  names,
  pick,
  selected,
}: {
  plan: WorkflowPlan;
  names: Map<string, string>;
  pick: (id: string) => void;
  selected: string | undefined;
}) {
  return (
    <div className={`${panel} space-y-3 p-4`}>
      <h4 className="selectable whitespace-pre-wrap break-words font-semibold text-base text-ink">
        {plan.goal}
      </h4>
      <p className="selectable break-all text-ink-2 text-sm">
        {plan.project ?? "独立临时目录"} · 最多并行 {plan.concurrency} 个节点
      </p>
      <WorkflowGraph
        nodes={plan.nodes}
        selected={selected}
        onPick={(id) => {
          pick(id);
          document.getElementById(`review-${id}`)?.scrollIntoView({ block: "nearest" });
        }}
        names={names}
      />
      <p className={note}>
        请逐项核对。节点会接收前置任务的输出，工具调用仍按现有审批规则处理。
        {plan.project
          ? "各节点在独立工作副本中运行，修改会同步到此项目。"
          : "每个节点使用独立临时目录，文件不共享。"}
      </p>
      {plan.nodes.map((node, i) => (
        <article
          key={node.id}
          id={`review-${node.id}`}
          className="space-y-1.5 border-line border-t pt-3"
        >
          <div className="flex flex-wrap items-center gap-2">
            <h5 className="break-all font-semibold text-ink text-md">
              {i + 1}. {node.title}
            </h5>
            <Badge>{names.get(node.profileId) ?? node.profileId}</Badge>
            {node.approval && <Badge tone="amber">执行前确认</Badge>}
          </div>
          <div className="break-all text-ink-muted text-xs">
            模型 {node.model ?? "默认"} · 启动重试 {node.retries} 次 · 前置{" "}
            {node.needs.map((id) => plan.nodes.find((n) => n.id === id)?.title).join("、") || "无"}
          </div>
          <p className="selectable whitespace-pre-wrap break-words text-ink-2 text-sm leading-relaxed">
            {node.prompt}
          </p>
          {node.verify && <Criteria rule={node.verify} />}
        </article>
      ))}
    </div>
  );
}

export function WorkflowEditor({
  names,
  onStarted,
  onBack,
}: {
  names: Map<string, string>;
  onStarted: (run: WorkflowRun) => void;
  onBack: (() => void) | undefined;
}) {
  const [stage, setStage] = useState<"setup" | "edit" | "review">("setup");
  const [goal, setGoal] = useState("");
  const [project, setProject] = useState("");
  const [workspace, setWorkspace] = useState<"scratch" | "git">("scratch");
  const [concurrency, setConcurrency] = useState(2);
  const auto = [...names.keys()].filter((id) => !manualOnly(id));
  const [roster, setRoster] = useState(auto);
  const selected = roster.filter((id) => auto.includes(id));
  const [nodes, setNodes] = useState<WorkflowNode[]>([]);
  const [current, setCurrent] = useState<string>();
  const node = nodes.find((n) => n.id === current) ?? nodes[0];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const plan: WorkflowPlan = {
    goal: goal.trim(),
    concurrency,
    nodes,
    ...(workspace === "git" ? { project: project.trim() } : {}),
  };
  const alert = setupError(goal, plan.project);
  const invalid = planError(plan, [...names.keys()]);
  const add = () => {
    const next = freshNode(nodes, selected[0] ?? [...names.keys()][0] ?? "");
    setNodes([...nodes, next]);
    setCurrent(next.id);
  };
  const change = (next: typeof stage) => {
    setError("");
    setStage(next);
  };
  const start = async () => {
    if (invalid || busy) return;
    setBusy(true);
    setError("");
    try {
      onStarted(await host().startWorkflow(plan));
    } catch (e) {
      setError(workflowError(e));
    } finally {
      setBusy(false);
    }
  };
  const generate = async () => {
    if (alert || busy || !selected.length) return;
    setBusy(true);
    setError("");
    try {
      const { nodes: proposal } = await host().planWorkflow({
        goal: plan.goal,
        concurrency,
        profiles: selected,
        ...(plan.project ? { project: plan.project } : {}),
      });
      if (proposal.some((n) => !selected.includes(n.profileId)))
        throw new Error("Invalid workflow proposal");
      setNodes(proposal);
      setCurrent(proposal[0]?.id);
      change("edit");
    } catch (e) {
      setError(workflowError(e));
    } finally {
      setBusy(false);
    }
  };
  const choose = async () => {
    try {
      const path = await window.agentherd.chooseWorkflowProject();
      if (path) setProject(path);
    } catch {
      setError("无法选择项目，请填写项目绝对路径。");
    }
  };
  const part = stage === "setup" ? 0 : stage === "edit" ? 1 : 2;
  return (
    <>
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-1">
        <ol className="flex gap-5">
          {["设置目标", "编排节点", "检查计划"].map((label, i) => (
            <li
              key={label}
              aria-current={part === i ? "step" : undefined}
              className={`flex items-center gap-1.5 text-sm ${part === i ? "font-semibold text-ink" : "text-ink-muted"}`}
            >
              <span
                className={`grid h-5 w-5 place-items-center rounded-full text-xs ${part === i ? "bg-invert text-on-invert" : "bg-control-hover"}`}
              >
                {part > i ? <Check size={12} /> : i + 1}
              </span>
              {label}
            </li>
          ))}
        </ol>
        {part > 0 && (
          <span className={note}>
            {nodes.length} / 16 个节点 · 最多并行 {concurrency} 个
          </span>
        )}
      </div>
      {stage === "setup" && (
        <div className={`${panel} flex-1`}>
          <fieldset className="mx-auto flex max-w-2xl flex-col gap-5 px-8 py-6" disabled={busy}>
            <Field label="协作目标">
              <textarea
                maxLength={2000}
                value={goal}
                onChange={(e) => setGoal(e.target.value)}
                className={`${textBox} h-24!`}
                placeholder="例如，为订单服务增加退款入口，完成接口、页面、测试和审查。"
              />
            </Field>
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-ink-2 text-md">工作目录</span>
                <Segmented
                  label="工作目录"
                  options={[
                    { value: "scratch", label: "临时目录" },
                    { value: "git", label: "Git 项目" },
                  ]}
                  value={workspace}
                  onChange={setWorkspace}
                />
              </div>
              {workspace === "git" && (
                <div className="flex gap-2">
                  <input
                    value={project}
                    onChange={(e) => setProject(e.target.value)}
                    aria-label="项目绝对路径"
                    placeholder="填写项目绝对路径"
                    className="ah-input min-w-0 flex-1"
                  />
                  <Button onClick={() => void choose()}>
                    <FolderOpen size={14} />
                    选择项目
                  </Button>
                </div>
              )}
              <p className={note}>
                {workspace === "git"
                  ? "项目需要已有 Git 提交。节点使用各自的工作副本，修改会同步到项目。"
                  : "每个节点独立运行，仅传递任务结果，不共享文件。如需协作改代码，请选择 Git 项目。"}
              </p>
            </div>
            <div className="space-y-2">
              <h4 className="font-medium text-ink-2 text-md">参与自动拆解的 Agent</h4>
              <div className="flex flex-wrap gap-2">
                {auto.map((id) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={selected.includes(id)}
                    className={choice(selected.includes(id))}
                    onClick={() =>
                      setRoster(
                        selected.includes(id)
                          ? selected.filter((x) => x !== id)
                          : [...selected, id],
                      )
                    }
                  >
                    {selected.includes(id) && <Check size={13} />}
                    {names.get(id)}
                  </button>
                ))}
              </div>
              {!names.size ? (
                <p className="text-sm text-warning-text">
                  没有可用的 Agent，请先到 Agent 页面完成配置。
                </p>
              ) : (
                <p className={note}>
                  自动拆解会将目标发送给已配置的规划模型。计划经你确认后才执行。
                  {[...names.keys()].some(manualOnly) && "仅限本人指令的 Agent 需要手动添加。"}
                </p>
              )}
            </div>
            <div className="flex items-center justify-between border-line border-t pt-4">
              <span className="font-medium text-ink-2 text-md">最多同时执行</span>
              <Segmented
                label="最多同时执行"
                value={String(concurrency)}
                options={[1, 2, 3, 4].map((n) => ({ value: String(n), label: `${n} 个` }))}
                onChange={(v) => setConcurrency(Number(v))}
              />
            </div>
          </fieldset>
        </div>
      )}
      {stage === "edit" && (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(170px,28%)_minmax(0,1fr)] gap-3">
          <aside className={`${panel} flex flex-col`}>
            <div className="min-h-0 flex-1 overflow-y-auto">
              {nodes.map((n, i) => (
                <button
                  type="button"
                  key={n.id}
                  aria-pressed={node?.id === n.id}
                  onClick={() => setCurrent(n.id)}
                  className={`flex w-full gap-2 border-line border-b border-l-2 p-3 text-left ${node?.id === n.id ? "border-l-accent bg-accent-soft" : "border-l-transparent hover:bg-hover"}`}
                >
                  <span className="font-mono text-ink-muted text-xs">
                    {String(i + 1).padStart(2, "0")}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-ink text-md">
                      {n.title || "未命名节点"}
                    </span>
                    <span className="mt-1 flex items-center gap-1 truncate text-ink-muted text-xs">
                      <GitFork size={12} />
                      {names.get(n.profileId) ?? n.profileId} ·{" "}
                      {n.needs.length ? `${n.needs.length} 个前置` : "独立"}
                    </span>
                  </span>
                </button>
              ))}
            </div>
            <div className="border-line border-t p-3">
              <Button className="w-full" onClick={add} disabled={nodes.length >= 16 || !names.size}>
                <Plus size={14} />
                添加节点
              </Button>
            </div>
          </aside>
          {node ? (
            <NodeEditor
              git={!!plan.project}
              key={node.id}
              node={node}
              nodes={nodes}
              update={(next) => setNodes(nodes.map((n) => (n.id === node.id ? next : n)))}
              remove={() => {
                setNodes(removeNode(nodes, node.id));
                setCurrent(undefined);
              }}
              names={names}
            />
          ) : (
            <p className="m-auto text-ink-muted text-sm">添加节点后可编辑任务指令和依赖。</p>
          )}
        </div>
      )}
      {stage === "review" && (
        <Review plan={plan} names={names} selected={current} pick={setCurrent} />
      )}
      {error && (
        <p role="alert" className="text-danger-text text-sm">
          {error}
        </p>
      )}
      <footer className="flex shrink-0 items-center justify-between gap-2 px-1">
        {stage === "setup" && (
          <>
            {onBack && (
              <Button variant="ghost" disabled={busy} onClick={onBack}>
                <ArrowLeft size={13} />
                返回协作
              </Button>
            )}
            <p className={`min-w-0 flex-1 truncate ${note}`}>
              {alert ?? (nodes.length ? "重新生成会替换现有节点。" : "")}
            </p>
            <Button
              disabled={busy || !!alert || !names.size}
              onClick={() => {
                if (!nodes.length) add();
                change("edit");
              }}
            >
              <ListPlus size={14} />
              {nodes.length ? "继续编辑" : "手动编排"}
            </Button>
            <Button
              variant="primary"
              disabled={busy || !!alert || !selected.length}
              onClick={() => void generate()}
            >
              <Sparkles size={14} />
              {busy ? "生成中…" : nodes.length ? "重新生成" : "自动拆解"}
            </Button>
          </>
        )}
        {stage === "edit" && (
          <>
            <Button variant="ghost" onClick={() => change("setup")}>
              <ArrowLeft size={13} />
              设置目标
            </Button>
            <p className={note}>{invalid ?? "可继续添加独立节点或设置前置节点。"}</p>
            <Button variant="primary" disabled={!!invalid} onClick={() => change("review")}>
              检查计划
              <ArrowRight size={13} />
            </Button>
          </>
        )}
        {stage === "review" && (
          <>
            <Button variant="ghost" disabled={busy} onClick={() => change("edit")}>
              <ArrowLeft size={13} />
              返回编辑
            </Button>
            <p className={note}>
              {invalid ?? "执行可能产生模型费用。需要确认的节点会等待你的操作。"}
            </p>
            <Button variant="primary" disabled={busy || !!invalid} onClick={() => void start()}>
              {busy ? "开始执行…" : "确认并执行"}
            </Button>
          </>
        )}
      </footer>
    </>
  );
}
