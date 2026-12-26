import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { html } from "./html.ts";
import { readJSON, requireInput } from "./inputs.ts";
import type { Plan } from "./options.ts";
import { compare, type PairedResult, pairKey } from "./score.ts";
import type { Charge, EvalReport, Rate, Result, TurnGrade, Variant } from "./types.ts";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A prior report contributes only paired outcomes. Never copy its text into fresh artifacts. */
export function prior(plan: Plan): PairedResult[] | undefined {
  if (plan.baseline === undefined) return;
  const input = readJSON(plan.baseline, 32 * 1024 * 1024);
  const { cases, repeat, judge } = plan.runOptions;
  requireInput(
    record(input) &&
      input.schemaVersion === 1 &&
      input.dataset === plan.id &&
      input.datasetHash === plan.datasetHash &&
      input.repeat === repeat &&
      input.judge === (judge?.model ?? null),
    "Baseline needs the same cases, schema, trials and judge.",
  );
  requireInput(
    Array.isArray(input.variants) && input.variants.length === 1,
    "Choose a single-variant baseline report.",
  );
  const variant: unknown = input.variants[0];
  requireInput(record(variant) && Array.isArray(variant.results), "Invalid baseline.");
  const expected = new Set(
    cases.flatMap((c) =>
      Array.from({ length: repeat }, (_, i) =>
        pairKey({ caseId: c.id, trial: i + 1, status: "pass" }),
      ),
    ),
  );
  const before: PairedResult[] = [];
  for (const entry of variant.results as unknown[]) {
    requireInput(
      record(entry) &&
        typeof entry.caseId === "string" &&
        typeof entry.trial === "number" &&
        Number.isSafeInteger(entry.trial) &&
        (entry.status === "pass" || entry.status === "fail"),
      "Baseline contains an invalid or incomplete result.",
    );
    const row = { caseId: entry.caseId, trial: entry.trial, status: entry.status } as PairedResult;
    requireInput(expected.delete(pairKey(row)), "Unexpected or duplicate baseline result.");
    before.push(row);
  }
  requireInput(!expected.size, "Missing baseline results.");
  return before;
}

export function report(plan: Plan, variants: Variant[], baseline?: PairedResult[]): EvalReport {
  const first = variants[0];
  requireInput(first && variants.length === plan.candidates.length, "Missing evaluation results.");
  const comparisons = baseline
    ? variants.map((v) => compare("previous run", baseline, v.id, v.results))
    : variants.slice(1).map((v) => compare(first.id, first.results, v.id, v.results));
  return {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    dataset: plan.id,
    datasetHash: plan.datasetHash,
    judge: plan.runOptions.judge?.model ?? null,
    repeat: plan.runOptions.repeat,
    minPass: plan.minPass,
    ok:
      variants.every((v) => v.summary.errors === 0 && v.summary.successRate >= plan.minPass) &&
      (!baseline || comparisons.every((c) => c.regressed.length === 0)),
    variants,
    comparisons,
  };
}

const pct = (n: number) => `${Number((100 * n).toFixed(2))}%`;
const fraction = (m: Rate) => (m.rate === null ? "—" : `${pct(m.rate)} (${m.count}/${m.total})`);
const tokens = (c: Charge) =>
  c.input === null || c.output === null ? "—" : `${c.input} / ${c.output}`;
const usd = (n: number | null) => (n === null ? "—" : `$${Number(n.toPrecision(6))}`);
const ms = (n: number | null) => (n === null ? "—" : `${n} ms`);
function signals(t: TurnGrade) {
  return [
    !t.answer && "answer",
    !t.tools && `tools (${t.mismatch})`,
    t.instructions === false && "instructions",
    t.hallucination && "unsupported claim",
  ]
    .filter(Boolean)
    .join(", ");
}
function evidence(result: Result) {
  const notes = result.turns.flatMap((turn, i) => {
    const failures = signals(turn);
    return failures ? [`turn ${i + 1} · ${failures}`] : [];
  });
  if (result.judge) {
    if (!result.judge.taskSuccess) notes.push("judge · task");
    if (!result.judge.instructionFollowing) notes.push("judge · instructions");
    if (result.judge.hallucination) notes.push("judge · unsupported claim");
  }
  if (result.error) notes.push(result.error);
  return notes.join(" / ") || "checks passed";
}

export function markdown(data: EvalReport) {
  const lines = [
    "# Agent evaluations",
    "",
    `**${data.ok ? "PASS" : "FAIL"}** · ${data.dataset} · ${data.createdAt}`,
    "",
    `Minimum pass rate ${pct(data.minPass)} · Trials ${data.repeat} · Judge ${data.judge ?? "off"}`,
    "",
    "| Variant | Tasks passed | Errors | Tool accuracy | Instructions | Hallucination flags ↓ | Judge pass | P95 | USD/task |",
    "| --- | --- | ---: | --- | --- | --- | --- | ---: | ---: |",
  ];
  for (const { id, summary: s } of data.variants)
    lines.push(
      `| ${id} | ${s.passed}/${s.total} (${pct(s.successRate)}) | ${s.errors} | ${fraction(s.tools)} | ${fraction(s.instructions)} | ${fraction(s.hallucinations)} | ${fraction(s.judged)} | ${ms(s.latency.p95Ms)} | ${usd(s.costPerTaskUSD)} |`,
    );
  lines.push(
    "",
    "Tool accuracy covers turns with expected or actual tool calls. Instructions and unsupported claims cover labelled turns. The judge scores whole cases separately.",
    "",
    "Latency includes completed candidate attempts and excludes grading. Replay times include isolated ACP startup. Missing evidence is marked —.",
    "",
    "| Variant | Role | Metered requests | Input / output tokens | Estimated USD |",
    "| --- | --- | ---: | ---: | ---: |",
  );
  for (const v of data.variants) {
    for (const role of ["candidate", "grader"] as const) {
      const c = v.summary[role];
      if (role === "grader" && !data.judge) continue;
      lines.push(
        `| ${v.id} | ${role} | ${c.reported}/${c.requests} | ${tokens(c)} | ${usd(c.costUSD)} |`,
      );
    }
  }
  for (const comparison of data.comparisons) {
    lines.push(
      "",
      `## ${comparison.from} → ${comparison.to}`,
      "",
      `Pass rate change ${Number((100 * comparison.successDelta).toFixed(2))} percentage points`,
      "",
      `- Improved · ${comparison.improved.join(", ") || "none"}`,
      `- Regressed · ${comparison.regressed.join(", ") || "none"}`,
    );
  }
  for (const variant of data.variants) {
    lines.push(
      "",
      `## ${variant.id}`,
      "",
      `Source · ${variant.source === "model" ? "model service" : "scripted ACP replay"} · Fingerprint \`${variant.fingerprint.slice(0, 12)}\``,
      "",
      "| Task | Trial | Status | Time | Evidence |",
      "| --- | ---: | --- | ---: | --- |",
    );
    for (const r of variant.results)
      lines.push(
        `| ${r.caseId} | ${r.trial} | ${r.status} | ${ms(r.durationMs)} | ${evidence(r)} |`,
      );
  }
  return `${lines.join("\n")}\n`;
}

export function writeReports(dir: string, report: EvalReport) {
  mkdirSync(dir, { recursive: true });
  const documents = [
    ["report.json", `${JSON.stringify(report, null, 2)}\n`],
    ["report.md", markdown(report)],
    ["report.html", html(report)],
  ] as const;
  for (const [name, contents] of documents) {
    const temp = join(dir, `.${randomUUID()}.tmp`);
    writeFileSync(temp, contents, { mode: 0o600, flag: "wx" });
    try {
      renameSync(temp, join(dir, name));
    } finally {
      rmSync(temp, { force: true });
    }
  }
}
