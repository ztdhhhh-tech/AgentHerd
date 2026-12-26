# ADR 0144: Rank memory and scope task lessons

- Status: Proposed
- Date: 2026-12-26
- Changes: [Long-term memory](0038-herder-memory.md) (deliberate retrieval)
- Related: [Per-turn memory](0101-memory-comes-with-each-turn.md),
  [the memory note](0113-turn-memory-rides-after-the-conversation.md),
  [example requests](0117-memory-comes-back-by-example-requests.md)

## Context

The Herder can search across the owner's projects. A task needs lessons that apply to
its own project. Two projects can share the same commands while using different release
procedures. Filtering after ranking can leave no room for a relevant local lesson.

The previous search blended cosine similarity with a keyword score scaled against the
best match. The scale changes with each query. Exact identifiers and paraphrases also
need different kinds of evidence.

## Decision

Keep the existing tables, worker and local embedding model. Separate three ways of
reading the same entries.

1. **Automatic recall** keeps the semantic threshold from ADR 0117. The short-lived
   list of recent matches carries only entries actually shown. A keyword match alone
   cannot place a fact in the next turn.
2. **Deliberate search** combines bounded lexical and semantic result lists with
   reciprocal rank fusion. Each entry gets one semantic rank from its best matching
   vector, including its example requests. A local reranker considers similarity,
   term coverage, freshness, importance and the project when one was selected.
3. **Task lessons** use the same retrieval path with a filter on `experience`.
   Apply the selected project and global scopes before either list is limited. A task
   without a project receives only global experience. Recheck the selection after the
   optional ranking model answers.

The background lesson job can still compare experience across projects to consolidate
repeated lessons. Only an unambiguous, unchanged target may be replaced. A promotion to
global scope belongs to the same revision as the replacement.

Deduplicate equivalent results at read time. Mark conflicting explicit facts in
deliberate search and withhold them from automatic recall. Leave the original entries
and the owner's decisions intact. Retrieval has no authority to change permissions.

## Alternatives

- A keyword fallback in automatic recall would reintroduce the false matches that
  prompted ADR 0117.
- Asking a model to rank every lookup adds latency and another dependency to each turn.
  The existing optional model pass remains limited to task lessons.

## Consequences

Missing vectors leave lexical search available. An invalid or late task ranking
leaves the local order in place. Conservative conflict detection covers labelled facts
only. A project filter relies on the selected directory and the scope stored with each
entry. It does not limit the owner's own searches.

The [retrieval evaluation](../memory-retrieval.md) compares strategies on a fixed
synthetic corpus. Results describe that corpus and the model used in the run.
