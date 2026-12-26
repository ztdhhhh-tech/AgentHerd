import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { replay } from "../agent-evals/replay.ts";
import type { Observation, ToolCall } from "../agent-evals/types.ts";

const lookup: ToolCall = { name: "lookup", args: { key: "杭州" } };
const add: ToolCall = { name: "add", args: { a: 41, b: -2 } };
const answer: Observation = { text: "39", tools: [add] };

function temporaryRoot() {
  const root = mkdtempSync(join(tmpdir(), "eval replay "));
  for (const name of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(name, root);
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  return root;
}

describe("offline task replay", () => {
  it("recovers ordered ACP calls and the actual multi-turn transcript through the task trace", async () => {
    const home = temporaryRoot();
    const json = JSON.stringify({ city: "杭州", total: 39 });
    const turns: Observation[] = [
      { text: `  ${json}\n`, tools: [lookup, add, lookup] },
      { text: "记录已更新。".repeat(120), tools: [] },
      answer,
    ];
    const observed = await replay(
      turns,
      ["城市？", "请继续。", "Calculate again."],
      AbortSignal.timeout(20000),
    );
    expect(observed).toEqual([{ text: json, tools: [lookup, add, lookup] }, turns[1], answer]);
    expect(readdirSync(home)).toEqual([]);
  }, 25000);

  it("tracks every tool at the maximum turn and call counts", async () => {
    const home = temporaryRoot();
    const turns = Array.from({ length: 8 }, (_, index) => ({
      text: String(index),
      tools: Array<ToolCall>(8).fill(lookup),
    }));
    const prompts = turns.map((_, i) => `Follow-up ${i}`);
    expect(await replay(turns, prompts, AbortSignal.timeout(20000))).toEqual(turns);
    expect(readdirSync(home)).toEqual([]);
  }, 25000);

  it("rejects missing or oversized evidence before creating the task", async () => {
    const home = temporaryRoot();
    const signal = new AbortController().signal;
    for (const sample of [
      [],
      [answer, answer],
      [{ text: " ", tools: [] }],
      [{ text: "x".repeat(2001), tools: [] }],
      [{ text: "ok", tools: Array<ToolCall>(9).fill(add) }],
    ]) {
      await expect(replay(sample, ["prompt"], signal)).rejects.toMatchObject({
        code: "replay-mismatch",
      });
    }
    expect(readdirSync(home)).toEqual([]);
  });

  it("keeps credentials out of prompts, reply fixtures, tools and errors", async () => {
    const home = temporaryRoot();
    const secret = randomUUID();
    vi.stubEnv("EVAL_FIXTURE_TOKEN", secret);
    const signal = new AbortController().signal;
    const sample: Observation = { text: "ok", tools: [{ name: "lookup", args: { key: secret } }] };
    for (const job of [
      replay([answer], [secret], signal),
      replay([{ text: secret, tools: [] }], ["prompt"], signal),
      replay([sample], ["prompt"], signal),
    ]) {
      await expect(job).rejects.toMatchObject({
        code: "sensitive-data",
        message: "sensitive-data",
      });
    }
    expect(readdirSync(home)).toEqual([]);
  });

  it("removes the worker's home on cancellation, including before launch", async () => {
    const home = temporaryRoot();
    const controller = new AbortController();
    const pending = replay([answer], ["prompt"], controller.signal);
    controller.abort(new Error("private cause"));
    await expect(pending).rejects.toMatchObject({ code: "timeout", message: "timeout" });
    await expect(replay([answer], ["prompt"], controller.signal)).rejects.toMatchObject({
      code: "timeout",
    });
    expect(readdirSync(home)).toEqual([]);
  }, 10000);
});
