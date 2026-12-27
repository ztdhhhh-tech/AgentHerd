import type { TaskSpan, TaskTraceView } from "@agentherd/host/api";

export const phases: Record<TaskSpan["kind"], string> = {
  startup: "启动任务",
  reopen: "恢复会话",
  fallback: "切换模型",
  turn: "执行轮次",
  workspace: "准备工作区",
  initialize: "ACP 握手",
  newSession: "新建会话",
  loadSession: "加载会话",
  model: "选择模型",
  mode: "确认审批模式",
  prompt: "Agent 执行",
  firstOutput: "等待首次回复",
  tool: "工具调用",
  approval: "权限审批",
  sync: "同步工作区",
  report: "生成与发送汇报",
  verification: "独立验收",
  disconnect: "连接断开",
};
export const outcomes: Record<TaskSpan["status"], string> = {
  ok: "完成",
  error: "失败",
  denied: "拒绝",
  cancelled: "取消",
  interrupted: "中断",
  running: "进行中",
};
export const reasons: Record<NonNullable<TaskSpan["reason"]>, string> = {
  timeout: "请求超时",
  disconnected: "连接断开",
  spawn: "进程启动失败",
  "initial-mode": "初始审批模式不符",
  failed: "执行失败",
  cancelled: "已取消",
  stopped: "已停止",
  restart: "运行时重启",
  incomplete: "未收到结果",
  max_tokens: "达到 Token 上限",
  max_turn_requests: "达到请求上限",
  refusal: "Agent 拒绝",
  "tool-failed": "工具失败",
  "mode-drift": "审批模式改变",
};
export const tools: Record<NonNullable<TaskSpan["tool"]>, string> = {
  read: "读取",
  edit: "编辑",
  delete: "删除",
  move: "移动",
  search: "搜索",
  execute: "执行命令",
  think: "思考",
  fetch: "获取内容",
  other: "其他",
};

export function elapsed(span: TaskSpan, now: number): number | null {
  const end = span.endedAt ?? (span.status === "running" ? now : undefined);
  return end === undefined ? null : Math.max(0, end - span.startedAt);
}

export function traceTime(ms: number | null) {
  if (ms === null) return "—";
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(Math.floor(ms / 10) / 100).toFixed(2)} s`;
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

export function rate(value: number | null) {
  return value === null ? "—" : `${Number((value * 100).toFixed(1))}%`;
}

/** Missing parents are expected at the retention boundary. Never attach them to a different turn. */
export function timeline({ spans, now }: TaskTraceView) {
  const seen = new Map<string, { parent: string; depth: number }>();
  const groups = new Map<
    string,
    {
      root: TaskSpan;
      duration: number | null;
      range: number;
      steps: { span: TaskSpan; depth: number }[];
    }
  >();
  for (const span of spans) {
    const ancestor = span.parentId ? seen.get(span.parentId) : undefined;
    const group = ancestor && groups.get(ancestor.parent);
    const duration = elapsed(span, now);
    if (!group || !ancestor) {
      groups.set(span.id, { root: span, duration, range: Math.max(1, duration ?? 0), steps: [] });
      seen.set(span.id, { parent: span.id, depth: 0 });
    } else {
      group.steps.push({ span, depth: ancestor.depth + 1 });
      group.range = Math.max(group.range, span.startedAt - group.root.startedAt + (duration ?? 0));
      seen.set(span.id, { parent: group.root.id, depth: ancestor.depth + 1 });
    }
  }
  return [...groups.values()].reverse();
}
