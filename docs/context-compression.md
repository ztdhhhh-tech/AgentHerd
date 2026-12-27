# Context budgets and historical evidence

Open **主管 → 上下文 → 压缩详情**. The window selector still offers 64K, 128K,
256K or the model's full window. The smaller of the choice and the model's
window applies on the next request. The panel rebuilds an estimate from local
history. A live turn may also have memory or a nudge. Provider usage remains
available in **用量与缓存**.

## What travels with a request

- The system prompt, tool definitions, current turn, memory for this turn and
  fold nudges all contribute to the estimated input. The target is 90% of the
  working window. The remaining 10% leaves room for output.
- The newest two rounds normally keep their results in detail. Older long
  results get an excerpt with a stable reference. It includes the beginning,
  diagnostic lines and the end. At high pressure the newest results can also
  be shortened. Tool calls remain paired with their results. Argument objects,
  signatures and non-text parts are preserved.
- Older complete rounds fold when needed. Three adjacent automatic folds can
  form a smaller parent with the same original messages. AgentHerd verifies
  that coverage before accepting the parent. If folds cannot release enough
  room, earlier complete rounds can leave a single request. The original log
  and the current owner message remain intact.
- A separate note quotes the first goal, constraints, recent owner updates,
  reported progress, pending work and decisions from past approval cards.
  An unanswered or expired approval stays distinct from a refusal. A report
  about work is a claim. Read current task state before reporting success.
  No excerpt, including an earlier approval, grants permission to act.

The detail panel shows the estimate before and after projection, the input
target, fold depth, savings on tool output and temporarily deferred rounds.
The excerpt count tracks detected, source-linked quotes carried in the note.
The restored count covers quotes missing from the summary with their original
reference. English and Chinese patterns can miss or misclassify a clause.
If a note cannot fit everything, the panel reports the gap. An oversized
current turn can exceed the target. Shorten that input or choose a larger
window if the model supports one.

## Finding the original

The Herder can use the following tools. History reads do not reopen a fold.

| Need | Tool arguments |
| --- | --- |
| Locate a term in the log or fold summaries | `search_context({"query":"inventory","limit":5})` |
| Read up to 4,000 characters by reference | `search_context({"ref":"m00042","offset":0})` |
| Read one level inside a parent | `decompress({"blockId":"b5"})` |
| Read the originals from a specific offset | `decompress({"blockId":"b5","full":true,"offset":4000})` |
| See estimated usage and foldable ranges | `acp_status({})` |

Use the next offset printed by the previous page. Reference reads skip hidden
reasoning, call arguments, retrieval replies and transient memory. A stale or
unknown reference returns an error. The owner can inspect the original
conversation and individual fold contents on the context tab.

## Reproduce the local measurements

```sh
pnpm context:eval --json
pnpm context:eval --window 128000 --lookups 48
```

The benchmark creates two synthetic conversations. Each default run has 125
lookup rounds, one initial request and one final question, 503 messages in
total. It projects each round, reconstructs state from the fold records,
checks tool pairs and retrieves an omitted passage by reference after restart.
It reads no owner conversation, runs no real tools and calls no service.

| Windows run, 2026-12-27 | English | Chinese |
| --- | ---: | ---: |
| Estimated final input without compression | 354,245 | 354,523 |
| Estimated final input after projection | 49,054 | 49,429 |
| Reduction | 86.2% | 86.1% |
| Highest estimated request, target 57,600 | 57,254 | 57,373 |
| Rounds over target | 0 | 0 |
| Markers present with recent turns alone | 0/6 | 0/6 |
| Markers present after projection and after restart | 6/6 | 6/6 |
| Active fold depth | 2 | 2 |

Six markers identify the goal, constraint, reported completion, pending work,
allowed operation and refused operation. They are
deliberately in the earliest turns. The baseline is a whole-turn sliding
window at the same input target. The uncompressed size is a counterfactual
estimate and exceeds the window. These results describe the final request
of a tool-heavy fixture. They do not measure cumulative billing.

In a separate live check, Zhipu GLM-5.3-Flash read just the two synthetic
evidence notes in a single batch. It returned all 12 markers under the correct
categories, including the two refusals. The service counted 4,141 input and 83
output tokens. This checks reading the evidence. It does not test a full
production session or establish general recall accuracy.

See [ADR 0149](adr/0149-reversible-context-budgets.md).
