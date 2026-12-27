import type { CatalogHealth, ToolDirectory, ToolMode } from "@agentherd/host/api";
import { Activity, CheckCircle2, CircleAlert, CircleDashed, RefreshCw, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Modal } from "../../components/Modal";
import { Badge, Button } from "../../components/ui";
import { host } from "../../store";

const health: Record<CatalogHealth["state"], string> = {
  ready: "正常",
  off: "未开启",
  partial: "部分可用",
  failed: "连接失败",
  timeout: "超时",
};
const strategy = { hybrid: "语义 + 关键词", lexical: "关键词", exact: "精确匹配" };

export function ToolDirectoryDialog({ close }: { close: () => void }) {
  const [view, show] = useState<ToolDirectory>();
  const [query, search] = useState("");
  const [refresh, reload] = useState(0);
  const [busy, setBusy] = useState(true);
  const [saving, save] = useState(false);
  const [error, warn] = useState("");
  const [tab, select] = useState<"tools" | "sources">("tools");
  const checked = useRef(0);
  useEffect(() => {
    let current = true;
    setBusy(true);
    const timer = setTimeout(
      () => {
        const force = checked.current !== refresh;
        checked.current = refresh;
        void host()
          .toolDirectory(query.trim(), force)
          .then((data) => {
            if (current) {
              show(data);
              warn("");
            }
          })
          .catch(() => {
            if (current) {
              show(undefined);
              warn("读取工具目录失败，请检查应用连接后重试。");
            }
          })
          .finally(() => {
            if (current) setBusy(false);
          });
      },
      query.trim() ? 250 : 0,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, refresh]);

  const change = async (name: string, mode: ToolMode) => {
    save(true);
    warn("");
    try {
      await host().setToolMode(name, mode);
      show(
        (previous) =>
          previous && {
            ...previous,
            rows: previous.rows.map((t) => (t.name === name ? { ...t, mode } : t)),
          },
      );
    } catch {
      warn("设置未保存，请刷新目录后重试。");
    } finally {
      save(false);
    }
  };
  const issues = view?.sources.filter((s) => s.state !== "ready" && s.state !== "off").length ?? 0;
  const total = view?.sources.reduce((sum, s) => sum + s.count, 0) ?? 0;
  return (
    <Modal
      title="工具目录"
      size="large"
      onClose={close}
      description={
        view
          ? `${total} 个工具 · ${view.sources.filter((s) => s.state !== "off").length} 个来源已开启`
          : "读取已开启的来源"
      }
    >
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant={tab === "tools" ? "primary" : "secondary"}
          aria-pressed={tab === "tools"}
          onClick={() => select("tools")}
        >
          工具管理
        </Button>
        <Button
          size="sm"
          variant={tab === "sources" ? "primary" : "secondary"}
          aria-pressed={tab === "sources"}
          onClick={() => select("sources")}
        >
          <Activity size={14} />
          连接健康{issues > 0 && ` · ${issues} 项异常`}
        </Button>
        <Button
          size="sm"
          className="ml-auto"
          disabled={busy || saving}
          onClick={() => reload((v) => v + 1)}
        >
          <RefreshCw size={13} className={busy ? "animate-spin" : ""} />
          重新发现
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-danger text-sm">
          {error}
        </p>
      )}
      {tab === "tools" ? (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex min-w-48 flex-1 items-center gap-2 rounded-lg border border-line bg-inset px-3 py-2 text-ink-muted focus-within:border-ink-muted">
              <Search size={15} />
              <input
                className="min-w-0 flex-1 bg-transparent text-ink text-sm outline-none"
                type="search"
                value={query}
                maxLength={512}
                disabled={saving}
                onChange={(e) => search(e.target.value)}
                aria-label="搜索工具"
                placeholder="按工具名或用途搜索，例如查找日历事件"
              />
            </label>
            <span aria-live="polite" className="text-ink-muted text-xs tabular-nums">
              {busy
                ? "正在检索…"
                : view &&
                  `${query.trim() ? `${strategy[view.strategy]} · ` : ""}显示 ${view.rows.length} / ${view.total}`}
            </span>
          </div>
          <div
            className="min-h-0 flex-1 overflow-auto rounded-lg border border-line"
            aria-busy={busy}
          >
            {view?.rows.map((row) => (
              <div
                className="flex flex-wrap items-center gap-x-5 gap-y-2 border-line border-b px-4 py-3 last:border-b-0 hover:bg-inset"
                key={row.name}
              >
                <div className="min-w-48 flex-1 space-y-1">
                  <div className="flex items-center gap-2">
                    <div className="truncate font-medium text-ink text-sm" title={row.title}>
                      {row.title}
                    </div>
                    <Badge tone={row.readOnly ? "green" : "gray"}>
                      {row.readOnly ? "只读" : row.known ? "可写" : "权限未知"}
                    </Badge>
                  </div>
                  <div className="truncate font-mono text-ink-muted text-xs" title={row.name}>
                    {row.toolkit} · {row.name}
                  </div>
                  {row.description && (
                    <p
                      className="line-clamp-2 break-words text-ink-2 text-xs leading-relaxed"
                      title={row.description}
                    >
                      {row.description}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-4">
                  <div className="text-right text-ink-muted text-xs leading-5 tabular-nums">
                    <div>
                      {row.calls} 次调用 · {row.hits} 次缓存
                    </div>
                    <div>
                      {row.failures} 次失败 · {row.rejected} 次参数错误
                    </div>
                  </div>
                  <select
                    className="w-32 rounded-md border border-line bg-control px-2 py-1.5 text-ink text-sm"
                    disabled={busy || saving}
                    value={row.mode}
                    aria-label={`${row.name} 使用方式`}
                    onChange={(e) => void change(row.name, e.target.value as ToolMode)}
                  >
                    <option value="standard">按原规则</option>
                    {(row.cacheable || row.mode === "cache") && (
                      <option value="cache" disabled={!row.cacheable}>
                        {row.cacheable ? "只读缓存 15 秒" : "缓存已暂停"}
                      </option>
                    )}
                    <option value="off">停用</option>
                  </select>
                </div>
              </div>
            ))}
            {!busy && view?.rows.length === 0 && (
              <div className="p-12 text-center text-ink-muted text-sm">
                {query.trim() ? "没有匹配的工具，请换个关键词。" : "还没有可用工具，请先添加连接。"}
              </div>
            )}
          </div>
          <p className="text-ink-muted text-xs leading-5">
            停用后，管家和任务都无法通过工具目录调用它。只读缓存仅在同一次用户发起的任务请求内复用结果，每次仍按原规则审批。统计从本次启动开始。
          </p>
        </>
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-line">
            {view?.sources.map((source) => {
              const off = source.state === "off";
              const ready = source.state === "ready";
              const Icon = ready ? CheckCircle2 : off ? CircleDashed : CircleAlert;
              return (
                <div
                  key={source.connection}
                  className="grid grid-cols-[minmax(0,1fr)_100px_90px_80px] items-center gap-3 border-line border-b px-4 py-3 text-sm last:border-b-0"
                >
                  <span className="truncate text-ink">
                    {source.connection === "always on" ? "内置文档" : source.connection}
                  </span>
                  <span
                    className={`flex items-center gap-2 ${ready ? "text-success" : off ? "text-ink-muted" : "text-warning"}`}
                  >
                    <Icon size={14} />
                    {health[source.state]}
                  </span>
                  <span className="text-right text-ink-2 tabular-nums">
                    {off ? "—" : `${source.count} 个工具`}
                  </span>
                  <span className="text-right text-ink-muted tabular-nums">
                    {off ? "—" : `${source.elapsedMs} ms`}
                  </span>
                </div>
              );
            })}
          </div>
          <p className="text-ink-muted text-xs leading-5">
            重新发现会读取已开启来源的工具清单，刷新插件并清空缓存。此检查不执行工具。
          </p>
        </>
      )}
    </Modal>
  );
}
