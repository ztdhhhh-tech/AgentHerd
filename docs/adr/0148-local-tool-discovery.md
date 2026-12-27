# ADR 0148: Discover tool capabilities locally and validate each dispatch

- Status: Proposed
- Date: 2026-12-27
- Related: [tool catalog](0110-one-tool-catalog-and-three-entry-tools.md),
  [per-action choices](0114-the-owner-sets-each-connection-action.md)

## Context

A large plugin library can slow down the whole gateway. A server can change the
schema, owner or read hints behind a name. The owner's choice to reuse a lookup
must never grant access to its result across prompts or after revocation.

## Decision

Keep the three fixed entry tools. Read enabled sources concurrently, resolve
name collisions in source order and bind descriptions to the source, schema and
description. Refreshing discards the snapshot, pending generation and result
cache. Resolve permissions before dispatch even on a cache hit.

Use the existing local BGE cache and redacted capability descriptions. A missing
model or timeout leaves keyword search available. No model service is called.
Return short candidate descriptions first. Load the full schema for a named
tool only on demand and compile the provider's input schema with the existing
pi-schema dependency in core. Reject invalid values without suggesting or
coercing a replacement. Existing provider preflight and owner decisions still
apply. Direct Herder calls must pass a fresh read-only check.

Only a live, owner-delegated first prompt can reuse an explicitly configured
read. Store small text results for 15 seconds in a bounded in-process map keyed
by an opaque attempt object and a digest of the binding and arguments. Drop the
map on connection changes and around writes. Never persist results or approvals.

## Consequences

Retrieval can omit useful tools. An exact name remains available to authorized
callers. Counts describe local activity since startup. Discovery health measures
the ability to list tools, so it cannot establish that an action will succeed.
A read may be 15 seconds old and an external change may go unnoticed until a
refresh. The owner can leave reuse off or disable the tool entirely.
