# Evaluate memory retrieval

Use this benchmark to check whether a memory search brings back the right entries,
in what order and at what cost in time. It runs on synthetic data in a fresh in-memory
SQLite database. It never opens the owner's `herd.db`, makes model service requests
or downloads model weights.

## Run it

From the repository root, after installing dependencies, run the following commands.

```sh
pnpm memory:eval
pnpm memory:eval --holdout
pnpm memory:eval --lexical-only --out out/memory-evals/keywords
```

Open `out/memory-evals/development/report.html` or
`out/memory-evals/holdout/report.html`. Expand each strategy to see gains and losses
relative to the previous method. The same directories contain a Markdown summary
and JSON results with document IDs for each query. Reusing a directory replaces the
three reports.

The full comparison uses the existing local `Xenova/bge-small-zh-v1.5` q8 model.
The default cache is under `$AGENTHERD_HOME/models` or `~/.agentherd/models`.
Use `--home DIR` to select a different home containing that cache. A missing or
incomplete model stops a full comparison. Use `--lexical-only` for the fallback path.
That run omits vector-only and fusion-only results and measures the local reranker
on lexical hits alone.

| Option | Meaning |
| --- | --- |
| `--k N` | Number of results per query, 1–20. Default 3. |
| `--rounds N` | Timed passes after one warmup, 1–30. Default 5. |
| `--holdout` | Use the separate query set against the same documents. |
| `--dataset FILE` | Replace the development set with another version 1 JSON file. Use separately from `--holdout`. |
| `--out DIR` | Choose a separate location for an experiment. |
| `--json` | Print the machine-readable report. Use `node scripts/memory-evals/cli.ts --json` to avoid package-manager output. |

Exit 0 means the run completed and all methods except the original respected project
boundaries. Exit 1 flags a scope violation. Exit 2 indicates an invalid run, a missing
model or an output error. The runner does not impose a fixed quality threshold.

## What the comparison measures

The [development set](../evals/memory.json) contains 62 synthetic memories and 40
labelled queries. The [holdout](../evals/memory-holdout.json) supplies 20 more
queries on those same documents. It was authored separately from the development
queries. Ranking choices were checked on the development set before seeing holdout
results. Both sets include lexical, semantic, mixed-language, project and freshness
queries. The synthetic clock is fixed at 2026-01-01 UTC. Each entry has an optional age
and access count. Documents and examples are embedded without the relevance labels.

| Method | Evidence used |
| --- | --- |
| `previous` | Reproduction of the earlier search at `b45b8bb`. It combines 70% entry cosine similarity and 30% normalized keyword score. It has no project filter. |
| `scoped` | Same weighted formula, restricted before ranking to global and matching project entries when a project is specified. |
| `bm25` | Local query normalization and FTS5 trigram BM25, with an additional two-character match. |
| `vector` | The strongest similarity to an entry or its example requests. Each entry qualifies once at cosine 0.5 or above. |
| `rrf` | Reciprocal rank fusion of lexical and vector results. Each list contributes by position with a rank constant of 20. |
| `reranked` | The default deliberate search. Local reranking also considers term and identifier matches, similarity, freshness, importance and project scope. |

The comparison covers deliberate retrieval. The automatic memory note still uses a
semantic threshold of 0.65. The optional final model call that selects task lessons
runs outside the benchmark. See [the memory specification](spec/08-herder-interaction.md#using)
for those separate paths and [ADR 0144](adr/0144-rank-memory-and-scope-task-lessons.md)
for the scope and conflict rules.

Each query contributes equally to the mean. Precision@K divides the number of distinct
relevant hits by K, even when fewer results were returned. Recall@K divides by the
number of relevant documents. MRR@K uses the reciprocal rank of the first relevant hit,
or zero for no hit in the first K. Outside scope counts results belonging to another
project on queries with a selected project.

The benchmark computes each distinct query vector once and shares it across methods.
It reports query encoding separately. Retrieval times include the database reads and
ranking work. The order of methods rotates between queries and passes. P95 uses the
nearest rank. These small-corpus timings exclude the model's initial load, document
indexing and network inference.

## Recorded comparison

Windows x64, Node.js 22.23.5, cached BGE q8, 512 dimensions, K = 3 and five measured
passes on 2026-12-26. The development results were as follows.

| Method | Precision@3 | Recall@3 | MRR@3 | Mean ms | P95 ms | Outside scope |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Previous | 35.00% | 88.75% | 0.8625 | 1.853 | 3.190 | 7 |
| Scoped | 35.00% | 88.75% | 0.9000 | 1.879 | 3.329 | 0 |
| BM25 + short terms | 33.33% | 85.00% | 0.8500 | 1.345 | 2.604 | 0 |
| Vector | 33.33% | 83.75% | 0.7958 | 1.137 | 1.569 | 0 |
| RRF | 37.50% | 95.00% | 0.9042 | 2.329 | 3.681 | 0 |
| Reranked | 37.50% | 95.00% | 0.9458 | 2.476 | 4.189 | 0 |

The separate holdout results were as follows.

| Method | Precision@3 | Recall@3 | MRR@3 | Mean ms | P95 ms | Outside scope |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Previous | 35.00% | 95.00% | 0.8750 | 2.521 | 3.195 | 3 |
| Scoped | 35.00% | 95.00% | 0.9000 | 2.518 | 3.091 | 0 |
| BM25 + short terms | 36.67% | 100% | 0.9417 | 1.911 | 2.547 | 0 |
| Vector | 35.00% | 95.00% | 0.8417 | 1.431 | 1.564 | 0 |
| RRF | 36.67% | 100% | 0.9417 | 3.126 | 3.919 | 0 |
| Reranked | 36.67% | 100% | 0.9500 | 3.161 | 3.902 | 0 |

The project filter removed all observed cross-project hits. On the holdout, BM25 and
RRF also found every labelled document in the first three results. Reranking improved
first-hit rank slightly and cost more time. The holdout has just 22 relevant labels
over 20 queries, so 36.67% is the maximum possible mean Precision@3. Full recall here
does not imply perfect precision or reliable recall on another person's memory.
The development query `log-retention` still ranked an older entry ahead of its replacement.
Both appeared in the top three. No owner data was used to adjust the ranking.

## Extend the evaluation

Copy the development JSON, keep the same structure and provide synthetic document IDs,
abstracts, optional bodies and example requests. Scope a document with
`"scope": "project:/repo/alpha"` and a query with `"project": "/repo/alpha"`.
A query without a project can search the whole corpus. Supply at least one relevant
document ID for each query. Labels must respect its project and optional kind filters.
Use `--dataset` and a fresh `--out` directory. Treat the published holdout as a
regression set for future changes and reserve fresh queries for the next independent test.
