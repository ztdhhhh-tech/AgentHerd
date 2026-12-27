import type { RemoteHost, RouteOption, RoutingPolicy, RoutingView } from "@agentherd/host/api";
import { Activity, ArrowRight, Route, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { type DraftRate, draftRates, evalScores, routingPolicy } from "../routing";
import { host, useApp } from "../store";
import { Modal } from "./Modal";
import { Badge, Button } from "./ui";

const tiers = { fast: "轻量", balanced: "均衡", strong: "高难度" };
const reasons: Record<NonNullable<RouteOption["blocked"]>, string> = {
  agent: "Agent 不匹配",
  pinned: "指定其他模型",
  context: "窗口不足",
  images: "不支持图片",
  tools: "工具不可用",
  cooldown: "冷却中",
  "unknown-price": "价格未知",
  "task-limit": "超出任务预算",
  "daily-limit": "超出每日额度",
  tried: "已尝试",
};
const from = {
  automatic: "自动",
  assigned: "指定",
  continuation: "继续",
  fallback: "切换",
  summary: "汇报",
};
const money = (value: number | null) =>
  value === null ? "未定价" : `$${Number(value.toPrecision(5))}`;
const muted = "text-xs text-ink-muted leading-relaxed";
const box = "rounded-card border border-line bg-surface p-4 space-y-3";
const field = "ah-input min-w-0 w-full tabular-nums";
type Preview = Awaited<ReturnType<RemoteHost["previewRouting"]>>;

function Editor({
  view,
  save,
  close,
}: {
  view: RoutingView;
  save: (v: RoutingView) => void;
  close: () => void;
}) {
  const [enabled, toggle] = useState(view.policy.enabled);
  const [goal, choose] = useState<RoutingPolicy["goal"]>(view.policy.goal);
  const [tokens, setTokens] = useState(view.policy.dailyTokens?.toString() ?? "");
  const [usd, setUsd] = useState(view.policy.taskUsd?.toString() ?? "");
  const [rows, setRows] = useState(() => draftRates(view));
  const [error, showError] = useState("");
  const [busy, setBusy] = useState(false);
  const [tab, select] = useState<"policy" | "test" | "history">("policy");
  const [sample, edit] = useState("跨模块重构订单服务，补齐并发测试");
  const [preview, setPreview] = useState<Preview>();
  const file = useRef<HTMLInputElement>(null);
  const [target, setTarget] = useState(view.models[0]?.ref ?? "");
  const [scores, setScores] = useState<ReturnType<typeof evalScores>>([]);
  const [index, setIndex] = useState(0);
  function patch(ref: string, change: Partial<DraftRate>) {
    const row = rows.get(ref);
    if (row) setRows(new Map(rows).set(ref, { ...row, ...change }));
  }
  async function persist() {
    showError("");
    let policy: RoutingPolicy;
    try {
      policy = routingPolicy(enabled, goal, tokens, usd, rows);
    } catch (e) {
      showError((e as Error).message);
      return;
    }
    setBusy(true);
    try {
      save(await host().setRouting(policy));
      setPreview(undefined);
      select("test");
    } catch {
      showError("保存失败，请确认模型仍然可用后重试。");
    } finally {
      setBusy(false);
    }
  }
  async function run() {
    showError("");
    setBusy(true);
    try {
      setPreview(await host().previewRouting(sample));
    } catch {
      showError("暂时无法计算候选模型。");
    } finally {
      setBusy(false);
    }
  }
  async function imported(f: File | undefined) {
    if (!f) return;
    showError("");
    setScores([]);
    setIndex(0);
    try {
      if (f.size > 16 * 1024 * 1024) throw new Error();
      const scores = evalScores(JSON.parse(await f.text()), target);
      if (!scores.length) throw new Error();
      setScores(scores);
    } catch {
      showError("请选择包含该模型完整实测结果的 Agent Evals report.json（不超过 16 MB）。");
    }
  }
  return (
    <Modal
      title="智能路由"
      description="仅限 AgentHerd 管理的任务模型"
      size="large"
      onClose={close}
    >
      <div className="flex flex-wrap items-center gap-2">
        {(["policy", "test", "history"] as const).map((t, i) => (
          <Button
            key={t}
            size="sm"
            variant={tab === t ? "primary" : "secondary"}
            aria-pressed={tab === t}
            onClick={() => {
              select(t);
              showError("");
            }}
          >
            {["路由策略", "试算", "最近分配"][i]}
          </Button>
        ))}
        <span className="ml-auto text-ink-2 text-sm tabular-nums">
          今日已预留 {view.tokens.toLocaleString()} tokens · UTC
        </span>
        <Badge tone={view.policy.enabled ? "green" : "gray"}>
          {view.policy.enabled ? "已开启" : "未开启"}
        </Badge>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-auto p-1 text-ink-2 text-sm">
        {tab === "policy" && (
          <>
            <section className={box}>
              <div className="flex items-center justify-between gap-3">
                <label className="flex items-center gap-2 font-semibold text-ink text-md">
                  <input
                    className="accent-accent"
                    type="checkbox"
                    checked={enabled}
                    onChange={(e) => toggle(e.target.checked)}
                  />
                  启用智能路由
                </label>
                <span className={muted}>优先保留指定模型和 Agent，自带账号的 Agent 不参与。</span>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <label className="space-y-1">
                  优先考虑
                  <select
                    className={field}
                    value={goal}
                    onChange={(e) => choose(e.target.value as RoutingPolicy["goal"])}
                  >
                    <option value="balanced">按任务难度</option>
                    <option value="cost">节省费用</option>
                    <option value="quality">模型能力</option>
                  </select>
                </label>
                <label className="space-y-1">
                  每日预估 Token 上限
                  <input
                    type="text"
                    inputMode="numeric"
                    className={field}
                    placeholder="不限"
                    value={tokens}
                    onChange={(e) => setTokens(e.target.value)}
                  />
                </label>
                <label className="space-y-1">
                  单任务预估费用上限（USD）
                  <input
                    type="text"
                    inputMode="decimal"
                    className={field}
                    placeholder="不限"
                    value={usd}
                    onChange={(e) => setUsd(e.target.value)}
                  />
                </label>
              </div>
              <p className={muted}>
                按发给 Agent 的输入和预留输出估算，超过上限会阻止本次发送。Agent
                内部调用和服务商计费可能不同。设置费用上限后，未定价的模型将不可用。
              </p>
            </section>
            <section className={box}>
              <h4 className="font-semibold text-ink text-md">模型能力与单价</h4>
              <p className={muted}>
                输入和输出按每百万 Token 的美元价格填写。留空使用已知目录值。历史来自最近 100
                个任务的执行追踪。
              </p>
              <div className="overflow-auto">
                <table className="w-full min-w-[720px] text-left text-sm">
                  <thead>
                    <tr className="text-ink-muted text-xs">
                      {[
                        "模型 / 服务",
                        "历史成功率",
                        "P95",
                        "输入",
                        "输出",
                        "上下文窗口",
                        "支持工具",
                        "评测",
                      ].map((h) => (
                        <th key={h} className="px-1 py-2 font-normal">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {view.models.map((m) => {
                      const draft = rows.get(m.ref);
                      if (!draft) return null;
                      const ev = draft.evaluation;
                      return (
                        <tr key={m.ref} className="border-line border-t">
                          <td className="max-w-52 py-2 pr-2">
                            <div title={m.ref} className="truncate font-medium text-ink">
                              {m.ref}
                            </div>
                            <span className={muted}>
                              {tiers[m.tier]} · {m.agents.join(" / ")}{" "}
                              {m.retryAt ? " · 冷却中" : ""}
                            </span>
                          </td>
                          <td className="tabular-nums">
                            {m.successRate === null
                              ? "—"
                              : `${Math.round(m.successRate * 100)}% (${m.samples})`}
                          </td>
                          <td>{m.p95Ms === null ? "—" : `${(m.p95Ms / 1000).toFixed(1)} s`}</td>
                          {(["input", "output", "window"] as const).map((prop) => (
                            <td key={prop} className="w-[11%] px-1">
                              <input
                                className={field}
                                aria-label={`${m.ref} ${prop}`}
                                placeholder={String(
                                  (prop === "window" ? m.window : m.rate?.[prop]) ?? "未知",
                                )}
                                value={draft[prop]}
                                onChange={(e) => patch(m.ref, { [prop]: e.target.value })}
                              />
                            </td>
                          ))}
                          <td className="text-center">
                            <input
                              type="checkbox"
                              className="accent-accent"
                              aria-label={`${m.ref} 支持工具`}
                              checked={draft.tools}
                              onChange={(e) => patch(m.ref, { tools: e.target.checked })}
                            />
                          </td>
                          <td>
                            {ev ? (
                              <button
                                type="button"
                                title="清除评测记录"
                                className="text-accent-text text-xs"
                                onClick={() => {
                                  const next = { ...draft };
                                  delete next.evaluation;
                                  setRows(new Map(rows).set(m.ref, next));
                                }}
                              >
                                {ev.passed}/{ev.total} ×
                              </button>
                            ) : (
                              "—"
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {!view.models.length && (
                <p className={muted}>尚无可路由的模型，请先添加模型服务并安装兼容的 Agent。</p>
              )}
              {!!view.models.length && (
                <>
                  <div className="flex flex-wrap items-center gap-2 border-line border-t pt-3">
                    <select
                      aria-label="导入评测的目标模型"
                      value={target}
                      className="ah-input max-w-[44%]"
                      onChange={(e) => {
                        setTarget(e.target.value);
                        setScores([]);
                      }}
                    >
                      {view.models.map((m) => (
                        <option key={m.ref}>{m.ref}</option>
                      ))}
                    </select>
                    <input
                      hidden
                      ref={file}
                      type="file"
                      accept=".json"
                      onChange={(e) => {
                        void imported(e.target.files?.[0]);
                        e.target.value = "";
                      }}
                    />
                    <Button size="sm" onClick={() => file.current?.click()}>
                      <Upload size={13} />
                      导入评测
                    </Button>
                    {!!scores.length && (
                      <>
                        <select
                          className="ah-input"
                          aria-label="评测版本"
                          value={index}
                          onChange={(e) => setIndex(Number(e.target.value))}
                        >
                          {scores.map((s, i) => (
                            <option value={i} key={s.label}>
                              {s.label} · {s.passed}/{s.total}
                            </option>
                          ))}
                        </select>
                        <Button
                          size="sm"
                          onClick={() => {
                            const row = scores[index];
                            if (row)
                              patch(target, {
                                evaluation: { passed: row.passed, total: row.total },
                              });
                            setScores([]);
                          }}
                        >
                          采用结果
                        </Button>
                      </>
                    )}
                  </div>
                  <p className={muted}>
                    仅导入所选模型的实测通过数和总数。请确认服务、评测集和提示词版本适用。点击表中评测分数可清除。
                  </p>
                </>
              )}
            </section>
          </>
        )}
        {tab === "test" && (
          <section className={box}>
            <h4 className="font-semibold text-ink text-md">按已保存策略试算</h4>
            <p className={muted}>
              只在本机计算，不请求模型，不消耗额度。实际选择还会检查服务可用性和完整提示词。
            </p>
            <textarea
              aria-label="试算任务"
              className="ah-input h-20! w-full resize-none py-2!"
              value={sample}
              maxLength={12000}
              onChange={(e) => {
                edit(e.target.value);
                setPreview(undefined);
              }}
            />
            <Button variant="primary" disabled={busy || !sample.trim()} onClick={() => void run()}>
              查看排序 <ArrowRight size={12} />
            </Button>
            {preview && (
              <>
                <p className="font-medium text-ink">
                  {tiers[preview.estimate.tier]} · 输入约 {preview.estimate.input}，预留输出{" "}
                  {preview.estimate.output} tokens
                </p>
                {preview.ranked.length === 0 && <p>暂无可用模型</p>}
                {preview.ranked.map((r, i) => (
                  <div key={r.ref} className="flex items-center gap-3 border-line border-t py-2">
                    <Badge tone={r.blocked ? "gray" : i === 0 ? "green" : "blue"}>
                      {r.blocked ? reasons[r.blocked] : i === 0 ? "优先" : "候选"}
                    </Badge>
                    <span className="min-w-0 flex-1 truncate">{r.ref}</span>
                    <span>{money(r.usd)}</span>
                    {!r.blocked && (
                      <span className="text-ink-muted tabular-nums">得分 {r.score.toFixed(1)}</span>
                    )}
                  </div>
                ))}
              </>
            )}
          </section>
        )}
        {tab === "history" && (
          <section className={box}>
            <h4 className="font-semibold text-ink text-md">最近 30 次任务请求</h4>
            {!view.recent.length && (
              <p className={muted}>开启后，任务使用的模型和预留用量会显示在这里。</p>
            )}
            {view.recent.map((row) => (
              <div
                key={`${row.taskId}-${row.at}`}
                className="flex items-center gap-3 border-line border-t pt-3 tabular-nums"
              >
                <span className={muted}>{new Date(row.at).toLocaleString()}</span>
                <Badge>{from[row.via]}</Badge>
                <span className="flex-1 truncate">{row.ref}</span>
                <span>{tiers[row.tier]}</span>
                <span>{(row.input + row.output).toLocaleString()} tokens</span>
                <span>{money(row.usd)}</span>
              </div>
            ))}
          </section>
        )}
      </div>
      <div className="flex min-h-8 items-center justify-end gap-2">
        {error && (
          <p role="alert" className="mr-auto text-danger-text text-sm">
            {error}
          </p>
        )}
        <Button onClick={close}>关闭</Button>
        {tab === "policy" && (
          <Button disabled={busy} variant="primary" onClick={() => void persist()}>
            保存并试算
          </Button>
        )}
      </div>
    </Modal>
  );
}

export function ModelRouting() {
  const [view, set] = useState<RoutingView>();
  const [open, show] = useState(false);
  const services = useApp((s) => s.models?.services);
  useEffect(() => {
    if (!services) return;
    let alive = true;
    void host()
      .routing()
      .then((v) => {
        if (alive) set(v);
      })
      .catch(() => {
        if (alive) set(undefined);
      });
    return () => {
      alive = false;
    };
  }, [services]);
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-card border border-line bg-surface px-4 py-3">
      <Route size={18} className="text-accent-text" />
      <div className="min-w-0 flex-1">
        <h3 className="font-semibold text-ink text-md">智能路由</h3>
        <p className={muted}>
          {view?.policy.enabled
            ? `今日已预留 ${view.tokens.toLocaleString()} tokens · 按已保存策略分配任务`
            : "按任务难度、模型表现和费用选择模型，可设置使用上限。"}
        </p>
      </div>
      <Badge tone={view?.policy.enabled ? "green" : "gray"}>
        {view?.policy.enabled ? "已开启" : "未开启"}
      </Badge>
      <Button
        size="sm"
        onClick={() =>
          void host()
            .routing()
            .then((v) => {
              set(v);
              show(true);
            })
            .catch(() => useApp.getState().toast("请先启动主管后再设置路由。"))
        }
      >
        <Activity size={13} />
        路由设置
      </Button>
      {open && view && <Editor view={view} save={set} close={() => show(false)} />}
    </div>
  );
}
