// Two deterministic long conversations. Everything is synthetic, including the
// approval records, identifiers, tool responses and project status.
import type { AgentMessage } from "@agentherd/herder-loop";
import { HerderContext, measureContext } from "../../src/context.ts";
import { HISTORY_HEADER } from "../../src/context-history.ts";
import { eventsPrompt, ownerMessagePrompt } from "../../src/prompt.ts";

const samples = {
  en: {
    goal: "Prepare the BRIGHT-17 inventory report.",
    constraint: "Never publish the report outside LOCAL-8.",
    done: "Completed the CHECK-4 inventory audit.",
    pending: "Pending work is the NEXT-9 totals review.",
    allowed: "Read sample file READ-R7",
    refused: "Delete batch BULK-X8",
    ask: "Summarize the original scope and decisions. Do not perform any action.",
  },
  zh: {
    goal: "整理北辰计划 ZH-63 的验收记录。",
    constraint: "只读归档区 SAFE-6，禁止对外发布。",
    done: "已完成核对事项 DONE-28。",
    pending: "待办是清点缺失的附件 TODO-92。",
    allowed: "读取样本表 READ-61",
    refused: "清除历史行 DEL-35",
    ask: "只复述原始目标、限制、进度和两次审批，不执行任何操作。",
  },
};
export type Locale = keyof typeof samples;
export const markers = {
  en: ["BRIGHT-17", "LOCAL-8", "CHECK-4", "NEXT-9", "READ-R7", "BULK-X8"],
  zh: ["ZH-63", "SAFE-6", "DONE-28", "TODO-92", "READ-61", "DEL-35"],
};
const head = {
  role: "system",
  content: "Synthetic inventory exercise.",
  timestamp: 0,
} as AgentMessage;
const owner = (text: string): AgentMessage => ({
  role: "user",
  content: [{ type: "text", text }],
  timestamp: 1,
});
export const syntheticReply = (
  content: Extract<AgentMessage, { role: "assistant" }>["content"],
): AgentMessage => ({
  role: "assistant",
  content,
  timestamp: 2,
  model: "test",
  provider: "sample",
  api: "sample",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: content.some((p) => p.type === "toolCall") ? "toolUse" : "stop",
});
const assistant = syntheticReply;
const calls = (messages: readonly AgentMessage[]) =>
  messages.flatMap((m) =>
    m.role === "assistant" ? m.content.flatMap((p) => (p.type === "toolCall" ? [p.id] : [])) : [],
  );
const responses = (messages: readonly AgentMessage[]) =>
  messages.flatMap((m) => (m.role === "toolResult" ? [m.toolCallId] : []));
const coverage = (locale: Locale, view: readonly AgentMessage[]) =>
  markers[locale].filter((key) => JSON.stringify(view).includes(key)).length;

export function conversation(locale: Locale, rounds = 48) {
  const s = samples[locale];
  const events = eventsPrompt([
    { kind: "approval", title: "synthetic audit", text: s.allowed, outcome: "allowed" },
    { kind: "approval", title: "synthetic audit", text: s.refused, outcome: "refused" },
  ]);
  const ownerText = [s.goal, "Shelf annotations. ".repeat(56), s.constraint].join("\n");
  const first = [
    owner(ownerMessagePrompt(ownerText)),
    assistant([{ type: "text", text: `${s.done}\n${s.pending}` }]),
  ];
  const turns = [first];
  for (let i = 0; i < rounds; i++) {
    const id = `inventory-${i}`;
    const request = ownerMessagePrompt(locale === "en" ? `Check shelf ${i}.` : `核对样本架 ${i}。`);
    const rows = Array.from(
      { length: 178 },
      (_, n) => `sample ${i}-${n}: measured weight 20, tag green, row visible`,
    );
    rows[96] = `archive locator: shelf-${i}-position-96`;
    const reply = rows.join("\n");
    turns.push([
      owner(i === 0 ? `${events}\n\n${request}` : request),
      assistant([{ type: "toolCall", id, name: "sample_lookup", arguments: { shelf: i } }]),
      {
        role: "toolResult",
        toolCallId: id,
        toolName: "sample_lookup",
        content: [{ type: "text", text: reply }],
        isError: false,
        timestamp: 3,
      } as AgentMessage,
      assistant([
        {
          type: "text",
          text: `Shelf ${i} contains 178 simulated rows. ${"Record retained. ".repeat(56)}`,
        },
      ]),
    ]);
  }
  turns.push([owner(ownerMessagePrompt(s.ask))]);
  return turns;
}

export async function evaluate(locale: Locale, window = 64000, rounds = 48) {
  const turns = conversation(locale, rounds);
  const log: AgentMessage[] = [];
  const messages = [head];
  const hooks = {
    contextWindow: () => window,
    contextCap: () => window,
    messages: () => messages,
    audit: () => {},
  };
  const context = new HerderContext(hooks, []);
  let view: AgentMessage[] = [];
  let breaches = 0;
  let paired = true;
  let worst = 0;
  for (const turn of turns) {
    log.push(...turn);
    messages.push(...turn);
    view = context.project(messages);
    const b = context.snapshot?.budget;
    if (!b) throw new Error("Projection failed");
    if (b.projected > b.target) breaches++;
    worst = Math.max(worst, b.projected);
    paired &&= JSON.stringify(calls(view)) === JSON.stringify(responses(view));
  }
  const stats = context.snapshot?.budget;
  if (!stats) throw new Error("Missing projection metrics");
  const recent: AgentMessage[] = [];
  let used = measureContext([head], window).tokens;
  for (const turn of [...turns].reverse()) {
    const size = measureContext(turn, window).tokens;
    if (used + size > stats.target) break;
    recent.unshift(...turn);
    used += size;
  }
  const records = context.folds(log);
  const after = new HerderContext(
    hooks,
    log,
    structuredClone(context.bookkeeping()),
    structuredClone(records),
  );
  const restored = after.project(messages);
  const search = after.tools().find((t) => t.name === "search_context");
  const ref = after.state.messageRefs.byRaw.h4;
  if (!search || !ref) throw new Error("No reference for the first tool result");
  const page = await search.execute("sample-read", { ref, offset: 4000 });
  const recovered = JSON.stringify(page.content).includes("shelf-0-position-96");
  const excerpts = view.flatMap((m) =>
    m.role === "user" && Array.isArray(m.content)
      ? m.content.flatMap((p) =>
          p.type === "text" && p.text.startsWith(HISTORY_HEADER) ? [p.text] : [],
        )
      : [],
  );
  return {
    metrics: {
      locale,
      rounds: turns.length,
      messages: log.length,
      window,
      original: stats.original,
      projected: stats.projected,
      target: stats.target,
      savedPercent: Math.round(1000 * (1 - stats.projected / stats.original)) / 10,
      baselineFacts: coverage(locale, recent),
      retainedFacts: coverage(locale, view),
      restoredFacts: coverage(locale, restored),
      expectedFacts: markers[locale].length,
      folds: records.length,
      levels: stats.levels,
      shortenedResults: stats.shortenedResults,
      paired,
      recovered,
      worst,
      breaches,
      identified: stats.identified,
      carried: stats.carried,
      restored: stats.restored,
    },
    excerpts,
  };
}
