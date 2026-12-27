// Renderer helpers are deliberately pure. The host validates every submitted graph again.
import type {
  WorkflowNode,
  WorkflowPlan,
  WorkflowRun,
  WorkflowStatus,
  WorkflowStep,
  WorkflowStepStatus,
} from "@agentherd/host/api";

export const workflowNames: Record<WorkflowStatus, string> = {
  running: "进行中",
  waiting: "待处理",
  paused: "已暂停",
  succeeded: "已完成",
  failed: "有失败",
  cancelled: "已取消",
};
export const stepNames: Record<WorkflowStepStatus, string> = {
  pending: "待执行",
  waiting: "待确认",
  running: "执行中",
  succeeded: "已完成",
  failed: "失败",
  blocked: "已阻塞",
  conflict: "文件冲突",
  interrupted: "已中断",
  cancelled: "已取消",
};

export function manualOnly(id: string) {
  return id === "qwen" || id === "zcode" || id === "omp";
}

export function freshNode(nodes: WorkflowNode[], profileId: string): WorkflowNode {
  let n = nodes.length + 1;
  while (nodes.some((row) => row.id === `step-${n}`)) n++;
  return {
    id: `step-${n}`,
    title: "",
    profileId,
    prompt: "",
    needs: [],
    approval: false,
    retries: 0,
  };
}

export function changeAgent(node: WorkflowNode, profileId: string): WorkflowNode {
  if (profileId === node.profileId) return node;
  const changed = { ...node, profileId };
  delete changed.model;
  if (manualOnly(profileId)) {
    changed.prompt = "";
    changed.needs = [];
    changed.retries = 0;
    if (changed.verify) changed.verify = { ...changed.verify, corrections: 0 };
  }
  return changed;
}

export function removeNode(nodes: WorkflowNode[], id: string) {
  return nodes
    .filter((n) => n.id !== id)
    .map((n) => ({ ...n, needs: n.needs.filter((d) => d !== id) }));
}

/** All direct and indirect dependants would form a cycle if selected as inputs. */
export function unavailableInputs(nodes: WorkflowNode[], id: string) {
  const excluded = new Set([id]);
  for (let i = 0; i < nodes.length; i++) {
    const count = excluded.size;
    for (const node of nodes) if (node.needs.some((n) => excluded.has(n))) excluded.add(node.id);
    if (excluded.size === count) break;
  }
  return excluded;
}

/** Rework clears this node and all its descendants. Never include an independent sibling. */
export function reworkSteps(run: WorkflowRun, id: string): WorkflowStep[] {
  if (
    run.status === "running" ||
    run.status === "cancelled" ||
    run.nodes.find((row) => row.id === id)?.status !== "succeeded" ||
    run.nodes.some(
      (row) =>
        row.status === "running" || row.status === "conflict" || row.status === "interrupted",
    )
  )
    return [];
  const affected = unavailableInputs(run.nodes, id);
  return run.nodes.filter((row) => affected.has(row.id));
}

export function levels(nodes: WorkflowNode[]): WorkflowNode[][] | undefined {
  const depth = new Map<string, number>();
  const layers: WorkflowNode[][] = [];
  for (let i = 0; i < nodes.length; i++) {
    const ready = nodes.filter((n) => !depth.has(n.id) && n.needs.every((id) => depth.has(id)));
    if (!ready.length) break;
    for (const n of ready) depth.set(n.id, i);
    layers.push(ready);
  }
  return depth.size === nodes.length ? layers : undefined;
}

export function setupError(goal: string, project: string | undefined) {
  if (!goal.trim() || goal.length > 2000) return "请填写 1 至 2,000 字的协作目标。";
  if (project !== undefined && !/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(project.trim()))
    return "请选择 Git 项目或填写绝对路径。";
  return undefined;
}

export function planError(plan: WorkflowPlan, profiles: string[]) {
  const problem = setupError(plan.goal, plan.project);
  if (problem) return problem;
  if (!plan.nodes.length || plan.nodes.length > 16) return "每个计划需要 1 至 16 个节点。";
  for (const [i, n] of plan.nodes.entries()) {
    const name = `节点 ${i + 1}`;
    if (n.verify) {
      const { files, commit, test, corrections } = n.verify;
      if (!plan.project) return `${name} 的验收需要 Git 项目。`;
      if (!files.length && !commit && !test) return `${name} 请至少设置一项验收要求。`;
      if (files.length > 12 || files.some((f) => !f.trim()) || new Set(files).size !== files.length)
        return `${name} 请检查文件路径、数量与重复项。`;
      if (test && !/\.(test|spec)\.[cm]?[jt]s$/i.test(test))
        return `${name} 请使用 .test 或 .spec 命名的 Node 测试文件。`;
      if (manualOnly(n.profileId) && corrections) return `${name} 只接受本人指令，不能自动修正。`;
    }
    if (!n.title.trim() || n.title.length > 100) return `${name} 需要 1 至 100 字的名称。`;
    if (!n.prompt.trim() || n.prompt.length > 4000) return `${name} 需要 1 至 4,000 字的任务指令。`;
    if (!profiles.includes(n.profileId)) return `${name} 的 Agent 不可用，请重新选择。`;
    if (manualOnly(n.profileId) && (n.needs.length || n.retries))
      return `${name} 只能使用你亲自填写的独立任务指令。`;
  }
  if (!levels(plan.nodes)) return "依赖关系不完整或存在循环，请调整前置节点。";
  return undefined;
}

export function highlightedStep(run: WorkflowRun): WorkflowStep | undefined {
  for (const status of ["conflict", "interrupted", "waiting", "failed", "running", "pending"]) {
    const step = run.nodes.find((n) => n.status === status);
    if (step) return step;
  }
  return run.nodes.at(-1);
}

const width = 178;
const height = 76;
const dx = 234;
const dy = 100;
const margin = 24;

/** Place parallel nodes in one column. Long edges use the free lane above the nodes. */
export function graphLayout(nodes: WorkflowNode[]) {
  const layers = levels(nodes) ?? [nodes];
  const rows = Math.max(1, ...layers.map((l) => l.length));
  const positions = layers.flatMap((layer, i) =>
    layer.map((node, j) => ({
      id: node.id,
      x: i * dx + margin,
      y: margin + ((rows - layer.length) / 2 + j) * dy,
      column: i,
    })),
  );
  const lookup = new Map(positions.map((p) => [p.id, p]));
  const edges = nodes.flatMap((node) =>
    node.needs.flatMap((dependency) => {
      const src = lookup.get(dependency);
      const dst = lookup.get(node.id);
      if (!src || !dst) return [];
      const x = src.x + width,
        y = src.y + height / 2;
      const u = dst.x - 5,
        v = dst.y + height / 2;
      const d =
        dst.column - src.column === 1
          ? `M${x} ${y} C${x + 30} ${y} ${u - 30} ${v} ${u} ${v}`
          : `M${x} ${y} h10 q8 0 8 -8 V20 q0 -8 8 -8 H${u - 26} q8 0 8 8 V${v - 8} q0 8 8 8 H${u}`;
      return [{ src: src.id, dst: dst.id, d }];
    }),
  );
  return {
    positions,
    edges,
    width,
    height,
    canvasWidth: Math.max(0, layers.length - 1) * dx + width + 2 * margin,
    canvasHeight: (rows - 1) * dy + height + 2 * margin,
  };
}

const messages: Record<string, string> = {
  "Invalid workflow plan": "计划不完整，请检查后重试。",
  "Invalid workflow verification":
    "请检查验收规则，路径必须位于项目内且不能包含隐藏目录、通配符或上级路径。",
  "Verification needs a Git project": "结果验收需要 Git 项目。",
  "Invalid workflow goal": "请检查协作目标。",
  "Invalid workflow project": "项目不可用，请选择有效的 Git 仓库。",
  "Invalid workflow concurrency": "请将并发数设为 1 至 4。",
  "Invalid workflow node": "节点信息有误，请检查名称、模型和指令。",
  "Invalid workflow dependencies": "请检查前置节点。",
  "Workflow contains a cycle": "存在循环依赖，请重新选择前置节点。",
  "Workflow agent is unavailable": "所选 Agent 已不可用，请重新选择。",
  "Workflow model is unavailable": "指定模型不可用，请核对服务和模型名称，或改用默认模型。",
  "Workflow agent needs a direct owner request": "此 Agent 只接受你亲自填写的独立指令。",
  "Workflow contains sensitive data": "内容可能包含密钥或其他敏感信息，请移除后重试。",
  "Workflow planner is unavailable": "规划模型不可用，请检查模型配置或手动编排。",
  "Workflow planning timed out": "自动拆解超时，请重试或手动编排。",
  "Workflow planning failed": "无法生成计划，请重试或手动编排。",
  "Invalid workflow proposal": "生成的计划没有通过检查，请重新生成或手动编排。",
  "Workflow project changed": "项目目录发生变化，请重新选择。",
  "AgentHerd is not running": "主管尚未启动，请稍后重试。",
  "Workflow planner is busy": "已有计划正在生成，请稍后重试。",
  "Workflow scheduling is unavailable": "调度暂不可用，请检查本地存储并重启应用。",
  "Workflow checkpoints are unavailable": "无法读取协作进度，请检查本地存储并重启应用。",
  "Finish or cancel an existing workflow first": "已有 8 个未结束的协作，请先完成或取消其中一个。",
  "The workflow changed. Refresh before deciding.": "协作进度已更新，请核对最新状态后再操作。",
  "This workflow action is no longer available": "此操作已不可用，请核对节点状态。",
};
export function workflowError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return (
    Object.entries(messages).find(([source]) => message.endsWith(source))?.[1] ??
    "操作未完成，请核对最新状态后重试。"
  );
}
