# ADR 0149: Preserve original evidence while bounding the Herder's input

- Status: Proposed
- Date: 2026-12-27
- Related: [conversation storage](0095-the-herders-conversation-in-tables-and-folds-that-nest.md),
  [working window](0097-the-owner-picks-the-herders-working-window.md),
  [ephemeral tail](0113-turn-memory-rides-after-the-conversation.md)

## Context

One long result can displace many earlier decisions. The beginning of a message
may describe the task while the last sentence restricts it. A generated
summary can leave out either. Sending a separate summarization request for each
tool adds latency and gives another model access to the conversation.

## Decision

Project a smaller request locally. Keep the conversation, tool arguments,
signatures and fold records intact. Estimate the fixed prompt, recalled memory,
nudges and messages against the owner's working window. Prefer recent whole
turns and the active request. Shorten older tool results to marked head,
diagnostic and tail excerpts. Under pressure reduce tool output first, then
fold older rounds and, if needed, defer whole earlier rounds for this request.
Never trim a live owner message to meet an estimate.

Three adjacent host folds of equal depth can become a shorter parent up to
level three. Accept a merge only if the child IDs and the union of the source
messages match exactly. A model-authored summary can contain an open objective,
so automatic grouping leaves it alone. Use the existing fold tree and database.

Check folded or deferred history for source-linked facts. Carry a bounded,
chronological note after the conversation, with priority for the original goal,
restrictions, refusals, reported progress and outstanding work. Only a past
host approval event supplies an approval label. A past decision, excerpt or
reported result cannot authorize another action. Report uncovered facts and
support paged reads by original message reference. The evidence note and
per-turn memory remain outside the durable conversation and prompt-cache
breakpoint.

## Consequences

The numbers are local text estimates. Fixed instructions or an unusually large
active turn can still exceed the input target. Detection of important clauses
uses English and Chinese patterns. Literal coverage is measurable and does not
prove semantic completeness. Store the full source and re-read it when precision
matters. No new provider, service key, background job or schema is needed.
