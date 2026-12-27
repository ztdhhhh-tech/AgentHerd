import type { RoutingOverride, RoutingPolicy, RoutingView } from "@agentherd/host/api";

export interface DraftRate {
  input: string;
  output: string;
  window: string;
  tools: boolean;
  evaluation?: NonNullable<RoutingOverride["evaluation"]>;
}

export function draftRates(view: RoutingView) {
  const rates = new Map<string, DraftRate>();
  for (const model of view.models) {
    const m = view.policy.models.find((r) => r.ref === model.ref);
    rates.set(model.ref, {
      input: m?.rate?.input.toString() ?? "",
      output: m?.rate?.output.toString() ?? "",
      window: m?.window?.toString() ?? "",
      tools: m?.tools ?? true,
      ...(m?.evaluation ? { evaluation: m.evaluation } : {}),
    });
  }
  return rates;
}
export function routingPolicy(
  enabled: boolean,
  goal: RoutingPolicy["goal"],
  tokens: string,
  usd: string,
  rows: Map<string, DraftRate>,
): RoutingPolicy {
  const parse = (s: string, min: number, max: number, whole = false) => {
    const n = Number(s);
    if (!/^\d+(?:\.\d+)?$/.test(s) || n < min || n > max || (whole && !Number.isSafeInteger(n)))
      throw new Error("请检查数字范围。窗口和每日额度需为正整数，价格不能为负。");
    return n;
  };
  const models: RoutingOverride[] = [];
  for (const [ref, row] of rows) {
    if (!!row.input !== !!row.output)
      throw new Error("同一模型的输入和输出单价需要一起填写，或一起留空。");
    if (!row.input && !row.window && row.tools && !row.evaluation) continue;
    models.push({
      ref,
      ...(row.input
        ? { rate: { input: parse(row.input, 0, 1e6), output: parse(row.output, 0, 1e6) } }
        : {}),
      ...(row.window ? { window: parse(row.window, 256, 1e7, true) } : {}),
      ...(!row.tools ? { tools: false } : {}),
      ...(row.evaluation ? { evaluation: row.evaluation } : {}),
    });
  }
  return {
    enabled,
    goal,
    models,
    ...(tokens ? { dailyTokens: parse(tokens, 1, 1e9, true) } : {}),
    ...(usd ? { taskUsd: parse(usd, 0, 1e6) } : {}),
  };
}

/** Only retain the selected model's complete, successful/failed trial counts. Never store its report. */
export function evalScores(raw: unknown, ref: string) {
  if (
    !raw ||
    typeof raw !== "object" ||
    !("schemaVersion" in raw) ||
    raw.schemaVersion !== 1 ||
    !("variants" in raw) ||
    !Array.isArray(raw.variants)
  )
    return [];
  const name = ref.slice(ref.indexOf("/") + 1);
  return raw.variants.flatMap((v: unknown) => {
    if (
      !v ||
      typeof v !== "object" ||
      !("source" in v) ||
      v.source !== "model" ||
      !("model" in v) ||
      v.model !== name ||
      !("prompt" in v) ||
      typeof v.prompt !== "string" ||
      !/^[a-z][a-z0-9-]{0,47}$/.test(v.prompt) ||
      !("results" in v) ||
      !Array.isArray(v.results) ||
      !v.results.length ||
      v.results.length > 1000
    )
      return [];
    let passed = 0;
    for (const result of v.results) {
      if (!result || !["pass", "fail"].includes(result.status)) return [];
      if (result.status === "pass") passed++;
    }
    return [{ label: v.prompt, passed, total: v.results.length }];
  });
}
