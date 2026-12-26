import { existsSync, realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  dataset,
  distinct,
  fingerprint,
  label,
  modelName,
  promptSet,
  readJSON,
  recording,
  requireInput,
} from "./inputs.ts";
import { validateEndpoint } from "./model.ts";
import type { Candidate, RunOptions } from "./runner.ts";
import type { Endpoint, Usage } from "./types.ts";

const builtin = (file: string) =>
  fileURLToPath(new URL(`../../evals/${file}.json`, import.meta.url));

function integer(value: string | undefined, fallback: number, max: number) {
  if (value === undefined) return fallback;
  const number = Number(value);
  requireInput(
    /^\d+$/.test(value) && Number.isSafeInteger(number) && number >= 1 && number <= max,
    "Invalid positive integer option. See --help for limits.",
  );
  return number;
}

function endpoint(model: string): Endpoint {
  const service = {
    model,
    baseUrl: process.env.AGENTHERD_EVAL_BASE_URL ?? "",
    apiKey: process.env.AGENTHERD_EVAL_API_KEY ?? "",
  };
  validateEndpoint(service);
  return service;
}

function prices(values: string[], selected: string[]) {
  const prices = new Map<string, Usage>();
  for (const value of values) {
    const match = /^([^=]+)=(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/.exec(value);
    requireInput(
      match?.[1] && selected.includes(match[1]) && !prices.has(match[1]),
      "Set one price per selected model, as MODEL=INPUT,OUTPUT.",
    );
    const input = Number(match[2]),
      output = Number(match[3]);
    requireInput(input <= 1e9 && output <= 1e9, "Invalid USD price per million tokens.");
    prices.set(match[1], { input, output });
  }
  return prices;
}

export function options(args: string[]) {
  const many = { type: "string", multiple: true } as const;
  const str = { type: "string" } as const;
  const flag = { type: "boolean" } as const;
  const { values: v } = parseArgs({
    args,
    options: {
      dataset: str,
      case: many,
      replay: many,
      model: many,
      live: flag,
      judge: str,
      prompt: many,
      prompts: str,
      price: many,
      repeat: str,
      concurrency: str,
      "timeout-ms": str,
      "max-requests": str,
      "min-pass": str,
      baseline: str,
      out: str,
      json: flag,
      list: flag,
      help: { ...flag, short: "h" },
    },
  });
  if (v.help) return { action: "help" as const };
  const data = dataset(readJSON(v.dataset ?? builtin("tasks")));
  const wanted = (v.case ?? []).map(label);
  distinct(wanted);
  const cases = wanted.length ? data.cases.filter((row) => wanted.includes(row.id)) : data.cases;
  requireInput(!wanted.length || cases.length === wanted.length, "Unknown case id. Use --list.");
  if (v.list) return { action: "list" as const, id: data.id, cases };
  const out = resolve(v.out ?? "out/agent-evals");
  // Validate before any requests. In particular, a failed run must not replace its baseline.
  if (existsSync(out)) {
    requireInput(statSync(out).isDirectory(), "The report destination must be a directory.");
    const files = [v.dataset, v.prompts, v.baseline, ...(v.replay ?? [])].flatMap((p) =>
      p && existsSync(p) ? [realpathSync(p)] : [],
    );
    for (const name of ["report.json", "report.md", "report.html"]) {
      const file = join(out, name);
      if (!existsSync(file)) continue;
      requireInput(
        statSync(file).isFile() && !files.includes(realpathSync(file)),
        "Choose a report directory separate from all inputs.",
      );
    }
  }
  const models = (v.model ?? []).map(modelName);
  distinct(models);
  const live = models.length > 0 || v.judge !== undefined;
  requireInput(
    !!v.live === live,
    "Use --live together with an explicit --model or --judge. Replay alone is offline.",
  );
  requireInput(models.length > 0 || (!v.prompt && !v.prompts), "Prompt variants need a model.");
  const judge = v.judge === undefined ? null : endpoint(modelName(v.judge));
  const candidates: Candidate[] = [];
  for (const file of v.replay ?? (models.length ? [] : [builtin("reference")])) {
    const record = recording(readJSON(file), data);
    candidates.push({
      id: `replay/${record.id}`,
      source: "replay",
      recording: record,
      fingerprint: fingerprint(record),
    });
  }
  if (models.length) {
    const prompts = promptSet(readJSON(v.prompts ?? builtin("prompts")));
    const names = (v.prompt ?? [prompts[0]?.id]).map(label);
    distinct(names);
    for (const model of models) {
      const service = endpoint(model);
      for (const name of names) {
        const prompt = prompts.find((p) => p.id === name);
        requireInput(prompt, "Unknown prompt id.");
        candidates.push({
          id: `${model}@${prompt.id}`,
          source: "model",
          endpoint: service,
          prompt,
          fingerprint: fingerprint({ model, prompt }),
        });
      }
    }
  }
  distinct(candidates.map((c) => c.id));
  const repeat = integer(v.repeat, 1, 10);
  requireInput(
    candidates.length <= 16 && candidates.length * cases.length * repeat <= 1000,
    "Limit the run to 16 variants and 1000 task attempts.",
  );
  const minPass = Number(v["min-pass"] ?? 1);
  requireInput(
    /^(?:0(?:\.\d+)?|1(?:\.0+)?)$/.test(v["min-pass"] ?? "1") && minPass <= 1,
    "--min-pass must be a fraction between 0 and 1.",
  );
  const runOptions: RunOptions = {
    cases,
    judge,
    repeat,
    prices: prices(v.price ?? [], judge ? [...models, judge.model] : models),
    concurrency: integer(v.concurrency, live ? 1 : 2, 8),
    timeoutMs: integer(v["timeout-ms"], live ? 90000 : 30000, 600000),
    maxRequests: integer(v["max-requests"], 100, 10000),
  };
  return {
    action: "run" as const,
    runOptions,
    candidates,
    minPass,
    id: data.id,
    datasetHash: fingerprint({ id: data.id, version: data.version, cases }),
    baseline: v.baseline,
    out,
    json: v.json === true,
  };
}

export type Plan = Extract<ReturnType<typeof options>, { action: "run" }>;
