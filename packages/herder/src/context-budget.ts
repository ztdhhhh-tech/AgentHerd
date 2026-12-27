// Request-only compression. Keep the raw log and kernel IDs untouched so a shorter tool
// result is reversible by ref, including after the next restart.
import {
  type CompressionState,
  type CoreMessage,
  coveredMessageIds,
} from "@agentherd/context-kernel";
import { countTokens, type HerderContextBudget } from "@agentherd/core";
import { type CleanText, canRecall, historyFacts, verifyHistory } from "./context-history.ts";

export function tokensOf(view: readonly CoreMessage[]): number {
  let total = 0;
  for (const m of view) total += countTokens(m.text ?? "") + 4;
  return total;
}

/** A code point boundary at either end. Use the same CJK-aware counter as the request. */
function edge(text: string, tokens: number, tail = false): string {
  const take = (n: number) => (tail ? text.slice(text.length - n) : text.slice(0, n));
  let lo = 0;
  let hi = Math.min(text.length, Math.max(0, tokens) * 4);
  while (lo < hi) {
    const mid = Math.ceil((hi + lo) / 2);
    if (countTokens(take(mid)) <= tokens) lo = mid;
    else hi = mid - 1;
  }
  const value = take(lo);
  return tail ? value.replace(/^[\uDC00-\uDFFF]/, "") : value.replace(/[\uD800-\uDBFF]$/, "");
}

const priority =
  /(?:error|failed|failure|denied|refused|blocked|warning|exit(?: code)?\s*[=:]?\s*-?\d|tests? passed|summary|错误|失败|拒绝|警告|未通过|验证|通过|待办|完成)/i;
const tag = /^<acp\b[^>]*>[^<]*<\/acp>\n?/;
export const RESULT_MARK = "[Tool excerpt";

export function toolExcerpt(text: string, ref: string, max: number, clean: CleanText): string {
  if (countTokens(text) <= max) return text;
  const prefix = text.match(tag)?.[0] ?? "";
  const raw = clean(text.slice(prefix.length));
  const marker = `\n${RESULT_MARK} · ${ref} · omitted text. Read search_context(ref="${ref}", offset=0) for the original.]\n`;
  const available = max - countTokens(prefix + marker) - 6;
  if (available < 30) return text;
  const head = edge(raw, Math.floor(available * 0.4));
  const tail = edge(raw, Math.floor(available * 0.32), true);
  const middle = raw.slice(head.length, raw.length - tail.length);
  const highlights = new Set<string>();
  let left = available - countTokens(head) - countTokens(tail) - 4;
  for (const line of middle.split("\n")) {
    const at = line.search(priority);
    if (at < 0) continue;
    const excerpt = edge(line.slice(Math.max(0, at - 20)).trim(), Math.min(120, left));
    if (!excerpt || highlights.has(excerpt)) continue;
    highlights.add(excerpt);
    left -= countTokens(excerpt) + 1;
    if (left < 12 || highlights.size === 5) break;
  }
  const compact = prefix + head + marker + [...highlights, tail].join("\n… ");
  return countTokens(compact) <= max ? compact : prefix + head + marker + tail;
}

const ownerStart = (m: CoreMessage) => m.role === "user" && /^h\d+$/.test(m.id);

/** Keep the two newest rounds detailed. Under pressure, shorten older results first and
 * keep the newest result as long as the budget allows. No call, image or signature changes. */
export function toolWindow(
  view: readonly CoreMessage[],
  state: CompressionState,
  window: number,
  fixed: number,
  clean: CleanText,
  tight = false,
) {
  const recent = view.flatMap((m, i) => (ownerStart(m) ? [i] : [])).slice(-2);
  const boundary = recent[0] ?? 0;
  const lastResult = view.findLastIndex((m) => m.contentType === "tool-result");
  const underPressure = tight || fixed + tokensOf(view) >= window * 0.8;
  const saved = new Map<string, number>();
  const messages = view.map((m, index) => {
    if (
      m.contentType !== "tool-result" ||
      !canRecall(m) ||
      !m.text ||
      !state.messageRefs.byRaw[m.id]
    )
      return m;
    if (!underPressure && index >= boundary) return m;
    const latest = index === lastResult && index >= boundary;
    const cap = latest
      ? Math.min(5000, Math.max(320, Math.floor(window * (tight ? 0.07 : 0.16))))
      : Math.min(tight ? 280 : 960, Math.max(160, Math.floor(window * (tight ? 0.007 : 0.02))));
    const text = toolExcerpt(m.text, state.messageRefs.byRaw[m.id] as string, cap, clean);
    if (text === m.text) return m;
    saved.set(m.id, countTokens(m.text) - countTokens(text));
    return { ...m, text };
  });
  return { messages, saved };
}

function levelCount(state: CompressionState) {
  const depth = new Map<string, number>();
  let levels = 0;
  for (const block of state.blocks) {
    const level =
      1 + block.directBlockIds.reduce((max, id) => Math.max(max, depth.get(id) ?? 0), 0);
    depth.set(block.blockId, level);
    if (block.active) levels = Math.max(levels, level);
  }
  return levels;
}

interface Projection {
  originals: readonly CoreMessage[];
  view: readonly CoreMessage[];
  preview?: ReturnType<typeof toolWindow>;
  state: CompressionState;
  window: number;
  target: number;
  fixed: number;
  clean: CleanText;
}

/** Last-resort sliding window when persistent folding cannot consume enough.
 * Only complete earlier turns leave this request. Their original refs remain readable. */
export function fitHistory({
  originals,
  view,
  preview,
  state,
  window,
  target,
  fixed,
  clean,
}: Projection) {
  let compact = preview ?? toolWindow(view, state, window, fixed, clean);
  if (fixed + tokensOf(compact.messages) > target)
    compact = toolWindow(view, state, window, fixed, clean, true);
  const covered = new Set(coveredMessageIds(state));
  const historyCap = Math.min(2600, Math.floor(window * 0.055));
  const starts = originals.flatMap((m, i) => (ownerStart(m) ? [i] : []));
  const costs = new Map(compact.messages.map((m) => [m.id, countTokens(m.text ?? "") + 4]));
  let projected = fixed + tokensOf(compact.messages);
  const hidden = new Set<string>();
  let deferredTurns = 0;
  for (
    let i = 0;
    i < starts.length - 1 && projected + (covered.size ? historyCap : 0) > target;
    i++
  ) {
    const turn = originals.slice(starts[i], starts[i + 1]);
    if (!turn.some((m) => costs.has(m.id))) continue;
    // A visible compress call carries the summary of older blocks. Keep open
    // objectives in that summary even when the request is under pressure.
    if (
      turn.some(
        (m) => m.toolName === "compress" && m.contentType === "tool-call" && costs.has(m.id),
      )
    )
      continue;
    for (const message of turn) {
      covered.add(message.id);
      hidden.add(message.id);
      projected -= costs.get(message.id) ?? 0;
    }
    deferredTurns++;
  }
  let messages = compact.messages.filter((m) => !hidden.has(m.id));
  // The owner's active turn and fixed instructions win over long inherited summaries.
  if (projected + historyCap > target) {
    messages = messages.map((m) => {
      if (!m.id.startsWith("acp_summary_") || !m.text || projected + historyCap <= target) return m;
      const id = m.id.slice("acp_summary_".length);
      if (state.blocks.some((b) => b.blockId === id && b.compressCallId !== undefined)) return m;
      const text = `[Compressed conversation section]\n${id} · read with decompress.\n${edge(m.text, 120)}…`;
      const delta = countTokens(m.text) - countTokens(text);
      if (delta <= 0) return m;
      projected -= delta;
      return { ...m, text };
    });
  }
  const summary = messages
    .filter((m) => m.id.startsWith("acp_summary_") || m.toolName === "compress")
    .map((m) => m.text)
    .join("\n");
  const facts = covered.size ? historyFacts(originals, state, covered, clean) : [];
  const history = verifyHistory(
    facts,
    summary,
    Math.min(historyCap, Math.max(0, target - projected - 5)),
  );
  if (history.note) projected += countTokens(history.note) + 4;
  const savings = [...compact.saved].filter(([id]) => !hidden.has(id));
  const budget: HerderContextBudget = {
    original: fixed + tokensOf(originals),
    projected,
    target,
    levels: levelCount(state),
    shortenedResults: savings.length,
    savedResultTokens: savings.reduce((n, [, delta]) => n + delta, 0),
    identified: history.identified,
    carried: history.carried,
    restored: history.restored,
    deferredTurns,
  };
  return { messages, history: history.note, budget };
}

export function budgetLine(stats: HerderContextBudget): string {
  const remaining = stats.identified - stats.carried;
  return (
    `Input target ${stats.target}, estimated ${stats.projected} tokens. ${stats.shortenedResults} tool excerpts, ${stats.levels} fold level(s), ${stats.carried}/${stats.identified} historical excerpts present.` +
    (remaining || stats.deferredTurns
      ? " Check original history with search_context before relying on a summary."
      : "")
  );
}
