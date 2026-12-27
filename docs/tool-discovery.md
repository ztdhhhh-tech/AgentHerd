# Finding and managing MCP tools

Open **应用连接 → 工具目录**. Type a name or a goal. A precise name wins.
A search such as `calendar event history` returns brief descriptions. The
Herder or a task can use `tool_show` to read one schema and `tool_call` to
submit an argument object. A schema error asks the caller to check the tool
without echoing the values. A failed call is never retried automatically.

The catalog discovers tools from enabled connections and installed plugins.
**重新发现** lists them again, including the MCP servers of enabled plugins.
It can start those servers. It never runs their tools or installs new ones.
**连接健康** shows discovery time, the number of distinct registered names and
whether the source timed out, failed or served only some tools. A successful
list does not test the action. The directory counts actual provider attempts,
failures, cached answers and argument errors since startup.

## Per-tool controls

- **按原规则** keeps the existing approval rules. Choose when to ask in the
  connection's action drawer. A name that is off cannot be called through the
  catalog, including by a direct task name or inside a batch. Choose **停用**
  to block it. Search the owner directory for the same name to restore it.
- **只读缓存 15 秒** is optional. Only eligible reads from the first prompt of
  a task delegated by a live owner can reuse results. Every call repeats the
  approval checks. An intervening write or refresh clears the cache. Prompts,
  tasks, connection changes and different arguments cannot share a saved
  result. Reads by the Herder always run live. Leave caching off when an
  external change must be seen immediately.
- The controls apply to the catalog and its gateway. They do not disable
  separate channel, mailbox, CLI or scheduled operations. Disabling a tool
  cannot withdraw a request that has already reached the service.

## Reproduce the comparison

```sh
pnpm tools:eval --lexical-only
pnpm tools:eval --require-vectors
pnpm tools:eval --holdout --require-vectors --json
```

The default uses the cached local BGE model under `~/.agentherd/models`.
Use `--home DIR` to read a different model cache. Missing vectors fall back to
keywords unless `--require-vectors` requests a nonzero exit. No model service,
real account, task history, installation or download is involved.

The fixture crosses 20 resource types with 10 operations. The main 40
queries and 20 held-out queries use disjoint resource/operation pairs.
The full catalog baseline selects by simple word overlap. The on-demand
selector takes the first result of the production search. Each passes one
synthetic reference to an inert provider through the gateway. A successful
response for the wrong tool counts as a miss. Recall@5 measures whether the
expected name was among the first five. `--json` includes query-level ranks
and elapsed time so a missed action can be inspected.

### Local run on Windows, 2026-12-27

| Dataset | Selector | First choice correct | Recall@5 | Intended tool ran | Estimated input tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| Main | All schemas, word overlap | 27/40 | all available | 27/40 | 673,112 |
| Main | Keyword search | 28/40 | 32/40 | 28/40 | 28,304 |
| Main | Local BGE + keywords | 36/40 | 38/40 | 36/40 | 26,061 |
| Holdout | All schemas, word overlap | 9/20 | all available | 9/20 | 336,608 |
| Holdout | Keyword search | 13/20 | 14/20 | 13/20 | 14,837 |
| Holdout | Local BGE + keywords | 18/20 | 18/20 | 18/20 | 13,216 |

The estimates use the repository token counter on independent queries. The
full input includes all 200 synthetic schemas every time. The on-demand cost
includes the three fixed entry tools, the query, search results and one schema
when a candidate exists. These totals exclude chat framing, later rounds and
output. They measure the cost of supplying tool information. The project
already used three entry tools before this change.

### Separate live selection check

GLM-5.3-Flash at Zhipu received two synthetic batches of the same 20 holdout
goals. One request shared the complete 200-tool list. The other supplied up
to eight retrieved names and descriptions for each goal. The model picked
20 of 20 correct names in each. The API reported 14,662 and 3,526 input
tokens respectively, about 76% fewer for these batches. No selected action
was executed. Two requests cannot establish general model accuracy or
production savings. The offline benchmark uses a different input layout
and a deterministic selector.

See [ADR 0148](adr/0148-local-tool-discovery.md) for the permission and
cache boundaries.
