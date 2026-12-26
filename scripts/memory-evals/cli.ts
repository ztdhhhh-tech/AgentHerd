import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { LocalEmbedder } from "../../packages/host/src/embedder.ts";
import { isEntry } from "../entry.ts";
import { benchmark, type RetrievalReport } from "./benchmark.ts";
import { readDataset } from "./dataset.ts";
import { html } from "./html.ts";

const help = `Usage: pnpm memory:eval [options]
  --holdout         Evaluate the separate holdout queries instead of the development set
  --dataset FILE    Evaluate a custom set of synthetic documents and queries
  --home DIR        Look only in DIR/models for the cached BGE model
  --lexical-only    Run the keyword-only comparison without a model
  --k N             Top results per query (1–20, default 3)
  --rounds N        Measured passes after one warmup (1–30, default 5)
  --out DIR         Report folder (default out/memory-evals/<split>)
  --json            Print JSON instead of Markdown
  --help            Show this help
No downloads, model service calls or reads from the owner's memory database.`;

const pct = (v: number) => `${(v * 100).toFixed(2)}%`;
export function markdown(report: RetrievalReport) {
  const { split, k, queries, documents, rounds, embedding, results } = report;
  const lines = [
    `# Memory retrieval · ${split}`,
    "",
    `${documents} documents · ${queries} queries · K = ${k} · ${rounds} measured passes · ${report.platform} · ${report.node}`,
    "",
    embedding
      ? `${embedding.model} · ${embedding.dimensions} dimensions · query encoding P95 ${embedding.query.p95Ms.toFixed(2)} ms`
      : "Lexical fallback only. No embeddings were used.",
    "",
    `| Strategy | Precision@${k} | Recall@${k} | MRR@${k} | Mean ms | P95 ms | Outside project |`,
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const r of results)
    lines.push(
      `| ${r.method} | ${pct(r.precision)} | ${pct(r.recall)} | ${r.mrr.toFixed(4)} | ${r.meanMs.toFixed(3)} | ${r.p95Ms.toFixed(3)} | ${r.outside} |`,
    );
  lines.push(
    "",
    "Previous uses the original weighted search. Scoped adds just the project filter. Timings exclude embedding generation.",
    "",
    `## Recall@${k} by category`,
    "",
    `| Category | ${results.map((r) => r.method).join(" | ")} |`,
    `| --- | ${results.map(() => "---:").join(" | ")} |`,
  );
  const first = results[0];
  const last = results.at(-1);
  if (first && last) {
    for (const { category } of first.categories)
      lines.push(
        `| ${category} | ${results.map((r) => pct(r.categories.find((c) => c.category === category)?.recall ?? 0)).join(" | ")} |`,
      );
    lines.push(
      "",
      "## Changes from previous to reranked",
      "",
      "| Query | Relevant | Previous | Reranked |",
      "| --- | --- | --- | --- |",
    );
    for (const [i, row] of last.rows.entries()) {
      const before = first.rows[i];
      if (
        before &&
        (before.recall !== row.recall || before.mrr !== row.mrr || before.outside !== row.outside)
      )
        lines.push(
          `| ${row.id} | ${row.relevant.join(", ")} | ${before.found.join(", ") || "—"} | ${row.found.join(", ") || "—"} |`,
        );
    }
  }
  lines.push("", `Dataset fingerprint · \`${report.datasetHash}\``, "");
  return lines.join("\n");
}

function positive(raw: string, max: number) {
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < 1 || n > max)
    throw new Error("Invalid limit");
  return n;
}

export async function main(args: string[]) {
  try {
    const { values: v } = parseArgs({
      args,
      options: {
        help: { type: "boolean", short: "h" },
        holdout: { type: "boolean" },
        dataset: { type: "string" },
        home: { type: "string" },
        "lexical-only": { type: "boolean" },
        k: { type: "string" },
        rounds: { type: "string" },
        json: { type: "boolean" },
        out: { type: "string" },
      },
    });
    if (v.help) {
      console.log(help);
      return 0;
    }
    if (v.holdout && v.dataset !== undefined) throw new Error("Select only one dataset");
    const split = v.holdout ? "holdout" : v.dataset === undefined ? "development" : "custom";
    const data = readDataset(v.dataset, v.holdout);
    const k = positive(v.k ?? "3", 20),
      rounds = positive(v.rounds ?? "5", 30);
    const dir = resolve(v.out ?? join("out", "memory-evals", split));
    const paths = ["report.json", "report.md", "report.html"].map((name) => join(dir, name));
    if (
      v.dataset &&
      paths.some((p) => existsSync(p) && realpathSync(p) === realpathSync(v.dataset as string))
    )
      throw new Error("Input collision");
    const home = v.home ?? process.env.AGENTHERD_HOME ?? join(homedir(), ".agentherd");
    const encoder = v["lexical-only"]
      ? undefined
      : new LocalEmbedder(home, undefined, { localOnly: true });
    const result = await benchmark(data, k, rounds, encoder, split);
    const md = markdown(result);
    const json = `${JSON.stringify(result, null, 2)}\n`;
    mkdirSync(dir, { recursive: true });
    const docs = [json, md, html(result)];
    for (const [i, path] of paths.entries()) {
      const tmp = join(dir, `.${randomUUID()}.tmp`);
      writeFileSync(tmp, docs[i] as string, { flag: "wx", mode: 0o600 });
      try {
        renameSync(tmp, path);
      } finally {
        rmSync(tmp, { force: true });
      }
    }
    process.stdout.write(v.json ? json : md);
    return result.ok ? 0 : 1;
  } catch (error) {
    if (error instanceof Error && ["Missing vectors.", "Invalid vector."].includes(error.message)) {
      console.error("Local BGE vectors unavailable. Check --home or use --lexical-only.");
    } else console.error("Invalid benchmark arguments, dataset or report output. See --help.");
    return 2;
  }
}

if (isEntry(process.argv[1], import.meta.url)) process.exitCode = await main(process.argv.slice(2));
