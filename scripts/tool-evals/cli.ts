import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { LocalEmbedder } from "../../packages/host/src/embedder.ts";
import { isEntry } from "../entry.ts";
import { benchmark } from "./benchmark.ts";

if (isEntry(process.argv[1], import.meta.url)) {
  const { values } = parseArgs({
    options: {
      home: { type: "string" },
      holdout: { type: "boolean" },
      "lexical-only": { type: "boolean" },
      "require-vectors": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(
      "pnpm tools:eval [--lexical-only | --require-vectors] [--holdout] [--home DIR] [--json]\n200 synthetic tools. Uses only the cached local model. No network or real actions.",
    );
  } else {
    if (values["lexical-only"] && values["require-vectors"])
      throw new Error("Choose one retrieval mode.");
    const embedder = values["lexical-only"]
      ? undefined
      : new LocalEmbedder(values.home ?? join(homedir(), ".agentherd"), undefined, {
          localOnly: true,
        });
    const report = await benchmark(embedder, values.holdout ? "holdout" : "main");
    const { rows, ...summary } = report;
    console.log(JSON.stringify(values.json ? report : summary, null, 2));
    if (values["require-vectors"] && report.indexed !== report.tools) {
      console.error("No complete local vector index. Check --home and its models folder.");
      process.exitCode = 1;
    }
  }
}
