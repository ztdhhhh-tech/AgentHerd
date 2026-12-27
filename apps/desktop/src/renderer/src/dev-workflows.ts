// In-memory simulations for the browser preview. No agent or model calls.
import type {
  RemoteHost,
  WorkflowDraft,
  WorkflowNode,
  WorkflowPlan,
  WorkflowRun,
  WorkflowStep,
} from "@agentherd/host/api";
import { reworkSteps } from "./workflows";

function proposal(input: WorkflowDraft): WorkflowPlan {
  const [a = "pi", b = a] = input.profiles;
  const node = (
    id: string,
    title: string,
    profileId: string,
    needs: string[],
    prompt: string,
    approval = false,
  ): WorkflowNode => ({ id, title, profileId, needs, prompt, approval, retries: 0 });
  return {
    goal: input.goal,
    concurrency: input.concurrency,
    ...(input.project ? { project: input.project } : {}),
    nodes: [
      node("scope", "梳理验收标准", a, [], `根据“${input.goal}”列出范围、异常路径和验收条件。`),
      node(
        "implementation",
        "完成代码修改",
        b,
        ["scope"],
        "按照验收条件完成实现并列出改动的文件。",
      ),
      node("tests", "编写回归测试", a, ["scope"], "根据验收条件编写独立测试，覆盖正常和异常路径。"),
      node(
        "verify",
        "集成验证",
        b,
        ["implementation", "tests"],
        "检查两条分支的交付结果，运行测试并报告失败原因。",
        true,
      ),
      node("review", "审查并汇总", a, ["verify"], "审查变更和测试证据，列出最终结果与剩余风险。"),
    ],
  };
}

function draft(plan: WorkflowPlan): WorkflowRun {
  const now = new Date().toISOString();
  return {
    ...plan,
    id: crypto.randomUUID(),
    revision: 1,
    status: "running",
    summary: "",
    createdAt: now,
    updatedAt: now,
    nodes: plan.nodes.map((n) => ({ ...n, status: "pending", attempts: 0 })),
  };
}

function example(conflict: boolean) {
  const plan = proposal({
    goal: conflict ? "合并订单页文案与表单校验" : "为订单服务补齐退款流程与回归测试",
    concurrency: 2,
    project: "/Users/me/code/order-service",
    profiles: ["pi", "codex"],
  });
  const run = draft(plan);
  run.status = "waiting";
  const outputs = [
    "确认 3 条验收条件，涵盖全额退款、部分退款与重复提交。",
    "已补齐退款参数校验和重复请求保护。",
    "已新增 12 个测试用例，覆盖 4 类边界条件。",
  ];
  const rows = run.nodes;
  for (const [i, node] of rows.entries()) {
    if (i < 3)
      Object.assign(node, {
        status: "succeeded",
        output: outputs[i],
        attempts: 1,
        startedAt: run.createdAt,
        endedAt: run.createdAt,
      });
  }
  if (rows[2]) rows[2].taskId = "s2";
  if (conflict && rows[1]) {
    rows[1].status = "conflict";
    rows[1].conflicts = ["src/orders/form.tsx"];
  } else if (rows[3]) rows[3].status = "waiting";
  run.summary = conflict
    ? "请确认 src/orders/form.tsx 中保留的修改。"
    : "已完成验收标准、退款逻辑与回归用例。等待你确认集成验证。";
  return run;
}

function advance(run: WorkflowRun) {
  if (run.status === "cancelled") return;
  const status = (id: string) => run.nodes.find((n) => n.id === id)?.status;
  let count = run.nodes.filter((n) => n.status === "running").length;
  for (const node of run.nodes) {
    if (node.status !== "pending" && node.status !== "blocked") continue;
    if (node.needs.some((id) => status(id) === "failed" || status(id) === "blocked")) {
      node.status = "blocked";
      continue;
    }
    node.status = "pending";
    if (run.status === "paused" || !node.needs.every((id) => status(id) === "succeeded")) continue;
    if (node.approval && !node.approved) {
      node.status = "waiting";
      continue;
    }
    if (count >= run.concurrency) continue;
    node.status = "running";
    node.attempts++;
    node.startedAt = new Date().toISOString();
    count++;
  }
  if (run.status !== "paused") {
    run.status = count
      ? "running"
      : run.nodes.every((n) => n.status === "succeeded")
        ? "succeeded"
        : run.nodes.some((n) => n.status === "failed")
          ? "failed"
          : "waiting";
  }
  run.summary = run.nodes
    .filter((n) => n.output)
    .map((n) => `${n.title} · ${n.output}`)
    .join("\n");
  run.updatedAt = new Date().toISOString();
}

export function devWorkflows(
  empty: boolean,
  delay: <T>(value: T, ms?: number) => Promise<T>,
): Pick<RemoteHost, "planWorkflow" | "startWorkflow" | "workflows" | "workflowAction"> {
  const runs: WorkflowRun[] = empty ? [] : [example(false), example(true)];
  const complete = (n: WorkflowStep) => {
    if (n.status !== "running" || !n.startedAt || Date.now() - Date.parse(n.startedAt) < 3000)
      return false;
    n.status = "succeeded";
    n.output = "预览节点已完成。";
    if (n.verify)
      n.checks = [
        {
          turnId: "preview",
          at: new Date().toISOString(),
          round: 1,
          status: "passed",
          correcting: false,
          files: n.verify.files.map((path) => ({ path, status: "passed" })),
          ...(n.verify.commit ? { commit: "preview" } : {}),
          ...(n.verify.test
            ? {
                test: {
                  path: n.verify.test,
                  status: "passed" as const,
                  passed: 1,
                  failed: 0,
                  exitCode: 0,
                },
              }
            : {}),
        },
      ];
    n.endedAt = new Date().toISOString();
    return true;
  };
  return {
    workflows: () => {
      for (const r of runs)
        if (r.nodes.filter(complete).length) {
          r.revision++;
          advance(r);
        }
      return delay(runs);
    },
    planWorkflow: (input) => delay(proposal(input), 420),
    startWorkflow: (plan) => {
      const run = draft(plan);
      advance(run);
      runs.unshift(run);
      return delay(run);
    },
    workflowAction: async (id, revision, action) => {
      const run = runs.find((r) => r.id === id);
      if (!run || run.revision !== revision) throw new Error("Workflow changed");
      if (action.type === "pause") run.status = "paused";
      else if (action.type === "resume") run.status = "running";
      else if (action.type === "cancel") {
        run.status = "cancelled";
        for (const n of run.nodes)
          if (n.status !== "succeeded" && n.status !== "failed") n.status = "cancelled";
      } else if ("nodeId" in action) {
        const n = run.nodes.find((n) => n.id === action.nodeId);
        if (!n) throw new Error("Invalid workflow node");
        if (action.type === "rework") {
          const steps = reworkSteps(run, n.id);
          if (!steps.length || !action.prompt.trim()) throw new Error("Invalid workflow action");
          for (const step of steps) {
            delete step.error;
            delete step.approved;
            delete step.taskId;
            delete step.output;
            delete step.checks;
            delete step.conflicts;
            delete step.conflictCount;
            delete step.startedAt;
            delete step.endedAt;
            step.status = "pending";
          }
          n.prompt = action.prompt;
        }
        if (action.type === "reject") {
          n.status = "failed";
          n.error = "已拒绝执行此节点。";
        }
        if (action.type === "approve") {
          n.status = "pending";
          n.approved = true;
        }
        if (action.type === "retry") {
          delete n.checks;
          if (action.prompt) n.prompt = action.prompt;
          n.status = "pending";
          delete n.error;
          delete n.approved;
          delete n.endedAt;
          delete n.startedAt;
        }
        if (action.type === "resolve") {
          n.status = "succeeded";
          delete n.conflicts;
        }
      }
      run.revision++;
      advance(run);
      return delay(run);
    },
  };
}
