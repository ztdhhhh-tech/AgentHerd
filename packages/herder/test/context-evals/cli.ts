import { parseArgs } from "node:util";
import { isEntry } from "../../../../scripts/entry.ts";
import { evaluate } from "./benchmark.ts";

if (isEntry(process.argv[1], import.meta.url)) {
  const { values } = parseArgs({
    options: {
      window: { type: "string", default: "64000" },
      lookups: { type: "string", default: "125" },
      json: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(
      "pnpm context:eval [--window 64000|128000|256000] [--lookups 8..180] [--json]\nTwo synthetic conversations, local projection only. No provider or real tools.",
    );
  } else {
    const window = Number(values.window);
    const lookups = Number(values.lookups);
    if (
      ![64000, 128000, 256000].includes(window) ||
      !Number.isSafeInteger(lookups) ||
      lookups < 8 ||
      lookups > 180
    )
      throw new Error("Invalid window or lookup count. See --help.");
    const metrics = [];
    for (const language of ["en", "zh"] as const) {
      const run = await evaluate(language, window, lookups);
      metrics.push(run.metrics);
    }
    if (values.json) console.log(JSON.stringify(metrics, null, 2));
    else
      console.table(
        metrics.map((m) => ({
          language: m.locale,
          turns: m.rounds,
          raw: m.original,
          projected: m.projected,
          reduction: `${m.savedPercent}%`,
          levels: m.levels,
          tailOnly: m.baselineFacts,
          preserved: `${m.retainedFacts}/${m.expectedFacts}`,
          restart: m.restoredFacts,
          paired: m.paired,
          lookup: m.recovered,
          overBudget: m.breaches,
        })),
      );
    if (
      metrics.some(
        (m) =>
          m.breaches ||
          !m.paired ||
          !m.recovered ||
          m.retainedFacts !== m.expectedFacts ||
          m.restoredFacts !== m.expectedFacts,
      )
    )
      process.exitCode = 1;
  }
}
