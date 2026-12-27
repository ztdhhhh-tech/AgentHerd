// Synthetic descriptions, fixed intent labels, inert calls. No real connection or owner data.
import { performance } from "node:perf_hooks";
import { countTokens } from "../../packages/core/src/herder-log.ts";
import { type AppTools, McpGateway, type McpTool } from "../../packages/core/src/mcp-gateway.ts";
import type { Embedder } from "../../packages/core/src/memory-store.ts";
import {
  searchAnswer,
  showAnswer,
  TOOL_CALL_TOOL,
  TOOL_SEARCH_TOOL,
  TOOL_SHOW_TOOL,
  ToolCatalog,
} from "../../packages/core/src/tool-catalog.ts";

const resources = [
  ["CALENDAR", "calendar event", "日历事件"],
  ["CONTACT", "contact", "联系人"],
  ["INVOICE", "invoice", "发票"],
  ["NOTE", "notebook page", "笔记"],
  ["TICKET", "support ticket", "工单"],
  ["PROJECT", "project", "项目"],
  ["PARCEL", "parcel", "包裹"],
  ["BOOKING", "room booking", "会议室预订"],
  ["MAIL", "email", "邮件"],
  ["ORDER", "order", "订单"],
  ["FILE", "file", "文件"],
  ["RECIPE", "recipe", "菜谱"],
  ["CONTRACT", "contract", "合同"],
  ["REPORT", "report", "报告"],
  ["MEMBER", "member", "成员"],
  ["PRODUCT", "product", "商品"],
  ["TASK", "task", "任务"],
  ["REVIEW", "review", "评论"],
  ["PHOTO", "photo", "照片"],
  ["EXPENSE", "expense", "报销单"],
] as const;
const operations = [
  ["FIND", "Search", "搜索", "by keyword"],
  ["GET", "Read", "查看详情", "by identifier"],
  ["LIST", "List", "列出", "in a folder"],
  ["EXPORT", "Export", "导出", "as CSV"],
  ["COUNT", "Count", "统计数量", "without listing items"],
  ["HISTORY", "Show history of", "查看变更历史", "with previous versions"],
  ["CREATE", "Create", "新增", "from a draft"],
  ["UPDATE", "Update", "修改", "with new values"],
  ["ARCHIVE", "Archive", "归档", "without deleting it"],
  ["DELETE", "Delete", "删除", "permanently"],
] as const;

export const tools: McpTool[] = resources.flatMap(([prefix, en, zh]) =>
  operations.map(([action, verb, label, how]) => ({
    name: `${prefix}_${action}`,
    description: `${verb} ${en} ${how}. ${label}${zh}。`,
    inputSchema: {
      type: "object",
      properties: {
        reference: { type: "string", description: `Synthetic ${en} reference`, minLength: 1 },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
      required: ["reference"],
      additionalProperties: false,
    },
  })),
);

export const tasks = [
  ["calendar event history", "CALENDAR_HISTORY"],
  ["contact search keyword", "CONTACT_FIND"],
  ["invoice export CSV", "INVOICE_EXPORT"],
  ["notebook page update", "NOTE_UPDATE"],
  ["support ticket count", "TICKET_COUNT"],
  ["project archive", "PROJECT_ARCHIVE"],
  ["parcel read identifier", "PARCEL_GET"],
  ["room booking create", "BOOKING_CREATE"],
  ["email list folder", "MAIL_LIST"],
  ["order delete permanently", "ORDER_DELETE"],
  ["导出文件", "FILE_EXPORT"],
  ["搜索菜谱", "RECIPE_FIND"],
  ["新增合同", "CONTRACT_CREATE"],
  ["修改报告", "REPORT_UPDATE"],
  ["删除成员", "MEMBER_DELETE"],
  ["列出商品", "PRODUCT_LIST"],
  ["任务 变更历史", "TASK_HISTORY"],
  ["评论 数量", "REVIEW_COUNT"],
  ["归档照片", "PHOTO_ARCHIVE"],
  ["报销单 详情", "EXPENSE_GET"],
  ["把我的日程安排保存成表格", "CALENDAR_EXPORT"],
  ["新增一位通讯录联系人", "CONTACT_CREATE"],
  ["这张发票之前改过什么", "INVOICE_HISTORY"],
  ["找出符合关键词的笔记", "NOTE_FIND"],
  ["列出当前目录内所有工单", "TICKET_LIST"],
  ["项目总共有多少个", "PROJECT_COUNT"],
  ["查一下这件包裹的详细信息", "PARCEL_GET"],
  ["调整这次会议室预订", "BOOKING_UPDATE"],
  ["把邮件放进存档", "MAIL_ARCHIVE"],
  ["彻底移除这条订单", "ORDER_DELETE"],
  ["find file matching words", "FILE_FIND"],
  ["how many recipes are there", "RECIPE_COUNT"],
  ["restore no data, just show previous contract versions", "CONTRACT_HISTORY"],
  ["save the report as a spreadsheet", "REPORT_EXPORT"],
  ["get one member by id", "MEMBER_GET"],
  ["add a new product from draft", "PRODUCT_CREATE"],
  ["mark this task as archived", "TASK_ARCHIVE"],
  ["remove a review forever", "REVIEW_DELETE"],
  ["show all photos in this folder", "PHOTO_LIST"],
  ["change the values of an expense", "EXPENSE_UPDATE"],
] as const;

// Separate queries kept out of ranking development. Each uses a new resource/operation pair.
export const holdout = [
  ["移除指定的日历事件", "CALENDAR_DELETE"],
  ["I need all the contacts in CSV format", "CONTACT_EXPORT"],
  ["列出发票文件夹里的每一项", "INVOICE_LIST"],
  ["how many notebook pages do I have", "NOTE_COUNT"],
  ["更新工单中的信息", "TICKET_UPDATE"],
  ["look up a single project by identifier", "PROJECT_GET"],
  ["归档已签收的包裹", "PARCEL_ARCHIVE"],
  ["find a room booking using a keyword", "BOOKING_FIND"],
  ["这封邮件以前的版本是什么", "MAIL_HISTORY"],
  ["create an order using the draft", "ORDER_CREATE"],
  ["展示文件的修改历史记录", "FILE_HISTORY"],
  ["move a recipe into the archive", "RECIPE_ARCHIVE"],
  ["按标识查看某份合同详情", "CONTRACT_GET"],
  ["erase a report permanently", "REPORT_DELETE"],
  ["把当前所有成员都列出来", "MEMBER_LIST"],
  ["export product data to csv", "PRODUCT_EXPORT"],
  ["用草稿创建一个新任务", "TASK_CREATE"],
  ["change a review to reflect new values", "REVIEW_UPDATE"],
  ["搜索标题里有关键词的照片", "PHOTO_FIND"],
  ["how many expenses exist", "EXPENSE_COUNT"],
] as const;

export function simulation(embedder?: Embedder) {
  const apps: AppTools = {
    list: async () => tools,
    describe: async (names) =>
      new Map(
        names.map((name) => {
          const readOnly = /_(FIND|GET|LIST|EXPORT|COUNT|HISTORY)$/.test(name);
          return [
            name,
            {
              title: name,
              toolkit: "simulation",
              hints: { readOnly, create: !readOnly, update: false, destructive: false },
            },
          ];
        }),
      ),
    call: async (name) => ({ content: [{ type: "text", text: name }] }),
  };
  const catalog = new ToolCatalog([{ connection: "synthetic", tools: () => apps }], {
    ...(embedder ? { embedder } : {}),
    retrievalMs: 30000,
  });
  const gateway = new McpGateway(() => {}, {
    catalog: () => catalog,
    apps: () => apps,
    approve: async () => true,
  });
  return { catalog, gateway, token: gateway.register("synthetic") };
}

/** Compare a name/description overlap selector over all tools to actual catalog ordering.
 * Success means that the intended mock ran, not just that a call returned some output. */
function overlap(query: string): string | undefined {
  const words = query.toLowerCase().match(/[a-z0-9]+|[\p{Script=Han}]{1,2}/gu) ?? [];
  let score = 0;
  let best: string | undefined;
  for (const t of tools) {
    const text = `${t.name} ${t.description}`.toLowerCase();
    const matches = words.filter((w) => text.includes(w)).length;
    if (matches > score) {
      score = matches;
      best = t.name;
    }
  }
  return best;
}

export async function benchmark(embedder?: Embedder, split: "main" | "holdout" = "main") {
  const { catalog, gateway, token } = simulation(embedder);
  const cold = performance.now();
  const initial = await catalog.directory("sample lookup");
  const warmupMs = Math.round(performance.now() - cold);
  const fixed = countTokens(JSON.stringify([TOOL_SEARCH_TOOL, TOOL_SHOW_TOOL, TOOL_CALL_TOOL]));
  const injected = countTokens(JSON.stringify(tools));
  const rows = [];
  let request = 0;
  const dispatch = async (name?: string) => {
    if (!name) return;
    const response = await gateway.handle(token, {
      id: ++request,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "tool_call", arguments: { name, args: { reference: "example" } } },
    });
    const result = response?.result as { isError?: boolean; content?: { text: string }[] };
    return result.isError ? undefined : result.content?.[0]?.text;
  };
  for (const [query, expected] of split === "main" ? tasks : holdout) {
    const start = performance.now();
    const found = await catalog.search(query);
    const elapsed = performance.now() - start;
    const first = found.rows[0]?.name;
    const shown = first ? await catalog.show(first) : undefined;
    const top5 = found.rows.slice(0, 5).map((t) => t.name);
    const fullChoice = overlap(query);
    const full = await dispatch(fullChoice);
    const dynamic = await dispatch(first);
    rows.push({
      query,
      expected,
      fullChoice,
      first,
      top5,
      full,
      dynamic,
      ms: Math.round(elapsed * 100) / 100,
      fullTokens: injected + countTokens(query),
      demandTokens:
        fixed +
        countTokens(query) +
        countTokens(searchAnswer(query, found, [], undefined)) +
        (shown ? countTokens(showAnswer(shown)) : 0),
    });
  }
  const n = rows.length;
  const fullTokens = rows.reduce((sum, r) => sum + r.fullTokens, 0);
  const demandTokens = rows.reduce((sum, r) => sum + r.demandTokens, 0);
  const times = rows.map((r) => r.ms).sort((a, b) => a - b);
  return {
    split,
    tools: tools.length,
    queries: n,
    model: initial.indexed ? embedder?.model : "lexical",
    indexed: initial.indexed,
    full: {
      top1: rows.filter((r) => r.fullChoice === r.expected).length,
      available: n,
      correctCalls: rows.filter((r) => r.full === r.expected).length,
      estimatedTokens: fullTokens,
    },
    demand: {
      top1: rows.filter((r) => r.first === r.expected).length,
      recall5: rows.filter((r) => r.top5.includes(r.expected)).length,
      attempts: rows.filter((r) => r.first).length,
      successfulResponses: rows.filter((r) => r.dynamic !== undefined).length,
      correctCalls: rows.filter((r) => r.dynamic === r.expected).length,
      estimatedTokens: demandTokens,
    },
    savedPercent: Math.round((1 - demandTokens / fullTokens) * 1000) / 10,
    warmupMs,
    p95Ms: times[Math.ceil(n * 0.95) - 1],
    rows,
  };
}
