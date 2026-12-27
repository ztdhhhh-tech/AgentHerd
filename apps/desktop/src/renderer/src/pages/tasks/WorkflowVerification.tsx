import type { VerificationRecord, VerificationSpec, WorkflowNode } from "@agentherd/host/api";
import { Badge, Switch } from "../../components/ui";
import { manualOnly } from "../../workflows";

export function VerificationEditor({
  node,
  update,
  git,
}: {
  node: WorkflowNode;
  update: (n: WorkflowNode) => void;
  git: boolean;
}) {
  const rule = node.verify;
  const send = (change: Partial<VerificationSpec>) => {
    if (rule) update({ ...node, verify: { ...rule, ...change } });
  };
  if (!git && !rule)
    return <p className="text-ink-muted text-xs">选择 Git 项目后，可配置文件、提交和测试验收。</p>;
  return (
    <div className="space-y-3 border-line border-t pt-3 text-ink-2 text-sm">
      <div className="flex items-center gap-2 font-medium">
        <Switch
          label="结果验收"
          checked={!!rule}
          onChange={(on) => {
            const next = { ...node };
            if (on) next.verify = { files: [], commit: false, corrections: 0 };
            else delete next.verify;
            update(next);
          }}
        />
        结果验收
      </div>
      {rule && (
        <>
          <label className="block space-y-1">
            必须有改动的文件
            <textarea
              className="ah-input h-16! w-full resize-none py-2!"
              aria-label="验收文件"
              placeholder="相对项目路径，每行一个，最多 12 个"
              value={rule.files.join("\n")}
              onChange={(e) => send({ files: e.target.value ? e.target.value.split("\n") : [] })}
            />
          </label>
          <label className="flex items-center gap-2">
            <input
              className="accent-accent"
              type="checkbox"
              checked={rule.commit}
              onChange={(e) => send({ commit: e.target.checked })}
            />
            检查任务副本内的新 Git 提交
          </label>
          <label className="block space-y-1">
            独立运行 Node 测试（选填）
            <input
              className="ah-input w-full"
              aria-label="验收测试"
              placeholder="例如 test/refund.test.mjs"
              value={rule.test ?? ""}
              onChange={(e) => {
                const next = { ...rule };
                if (e.target.value) next.test = e.target.value;
                else delete next.test;
                update({ ...node, verify: next });
              }}
            />
          </label>
          <p className="text-ink-muted text-xs leading-relaxed">
            每次运行测试前会单独询问你。项目代码会以你的系统权限执行，请先核对任务副本。验收不会自动授权提交或推送。
          </p>
          <label className="flex items-center justify-between gap-2">
            验收失败后自动修正
            <select
              aria-label="自动修正次数"
              disabled={manualOnly(node.profileId)}
              className="ah-input w-auto!"
              value={rule.corrections}
              onChange={(e) => send({ corrections: Number(e.target.value) })}
            >
              <option value={0}>不修正</option>
              <option value={1}>最多 1 次</option>
              <option value={2}>最多 2 次</option>
            </select>
          </label>
          <p className="text-ink-muted text-xs">
            修正会继续使用当前会话和模型。拒绝、超时或证据不足时停止，由你决定后续操作。
          </p>
        </>
      )}
    </div>
  );
}
export function Criteria({ rule }: { rule: VerificationSpec }) {
  return (
    <div className="mt-2 space-y-1 break-words rounded-md bg-inset p-2.5 text-ink-2 text-xs">
      <strong>验收要求</strong> ·{" "}
      {rule.corrections ? `最多修正 ${rule.corrections} 次` : "不自动修正"}
      {!!rule.files.length && <p>检查改动　{rule.files.join("、")}</p>}
      {rule.commit && <p>需要任务副本中的新提交</p>}
      {rule.test && <p>独立测试　{rule.test}（每次需确认）</p>}
    </div>
  );
}
const state = {
  passed: "通过",
  failed: "未通过",
  unverified: "无法确认",
  timeout: "超时",
  cancelled: "已取消",
  refused: "未获准",
};
export function VerificationResults({ checks }: { checks: readonly VerificationRecord[] }) {
  return (
    <div className="space-y-2 text-sm">
      {[...checks].reverse().map((r) => (
        <section className="space-y-2 rounded-md border border-line bg-inset p-3" key={r.round}>
          <div className="flex flex-wrap items-center gap-2 font-medium text-ink">
            第 {r.round} 次验收{" "}
            <Badge tone={r.status === "passed" ? "green" : r.status === "failed" ? "red" : "amber"}>
              {state[r.status]}
            </Badge>
            {r.correcting && <span className="text-ink-muted text-xs">已请求修正</span>}
          </div>
          {r.files.map((file) => (
            <p key={file.path} className="selectable break-all text-ink-2">
              文件 · {file.path} · {state[file.status]}
            </p>
          ))}
          {r.commit !== undefined && <p>提交 · {r.commit?.slice(0, 12) ?? "未确认"}</p>}
          {r.test && (
            <p className="break-all tabular-nums">
              独立测试 · {r.test.path} · {state[r.test.status]} · 退出码 {r.test.exitCode ?? "—"} ·
              通过 {r.test.passed} · 失败 {r.test.failed}
            </p>
          )}
        </section>
      ))}
    </div>
  );
}
