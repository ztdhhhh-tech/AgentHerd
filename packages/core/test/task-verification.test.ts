import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { changedFile, runNodeTest, verificationSpec } from "../src/task-verification.ts";
import { validateWorkflowPlan } from "../src/workflow-plan.ts";
import type { TaskWorkspace } from "../src/workspace.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "acceptance test "));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const name = "sample.test.mjs";
  const ws: TaskWorkspace = { kind: "copy", cwd: root, root };
  return { root, ws, name, write: (body: string) => writeFileSync(join(root, name), body) };
}
describe("independent result checks", () => {
  it("accepts only relative regular file paths, fixed test syntax and bounded correction counts", () => {
    const good = {
      files: ["src/thing.ts", "文档/说明.md"],
      test: "test/order.test.cjs",
      commit: true,
      corrections: 2,
    };
    const parse = (input: unknown) =>
      verificationSpec(input, (s) => s.replaceAll("private-label", "hidden"));
    expect(parse(good)).toEqual(good);
    for (const path of [
      "../outside",
      "a/../b",
      ".git/config",
      "//host/share",
      "/var",
      "-bad",
      "a/*",
      "file; x",
      "C:/home",
      "a/./b",
      "private-label",
      "node_modules/index.js",
      "CON.txt",
    ]) {
      expect(() => parse({ ...good, files: [path] })).toThrow();
    }
    for (const bad of [
      { files: [], commit: false, corrections: 0 },
      { ...good, test: "a.js" },
      { ...good, command: "unknown" },
      { ...good, corrections: 3 },
      { ...good, files: ["a", "a"] },
    ]) {
      expect(() => parse(bad)).toThrow();
    }
    const node = {
      id: "check",
      title: "Check",
      profileId: "qwen",
      prompt: "Test",
      needs: [],
      approval: false,
      retries: 0,
      verify: good,
    };
    const plan = { goal: "Review", concurrency: 1, nodes: [node] };
    expect(() => validateWorkflowPlan(plan, ["qwen"], (s) => s)).toThrow(/owner/);
    expect(() =>
      validateWorkflowPlan({ ...plan, nodes: [{ ...node, profileId: "pi" }] }, ["pi"], (s) => s),
    ).toThrow(/project/);
  });
  it("uses process status and test counters, redacts output and removes inherited credentials", async () => {
    const { ws, name, write } = fixture();
    vi.stubEnv("EXAMPLE_API_TOKEN", "private-test-value");
    write(
      `import {test} from 'node:test';import assert from 'node:assert/strict';test("private-test-name",()=>{console.log('private-stderr');assert.equal(process.env.EXAMPLE_API_TOKEN,undefined)})`,
    );
    const result = await runNodeTest(ws, name, new AbortController().signal);
    expect(result).toEqual({ status: "passed", passed: 1, failed: 0, exitCode: 0 });
    expect(JSON.stringify(result)).not.toContain("private");
    write("import {test} from 'node:test';test('broken',()=>{throw Error('sensitive output')});");
    expect(await runNodeTest(ws, name, new AbortController().signal)).toMatchObject({
      status: "failed",
      failed: 1,
      exitCode: 1,
    });
  }, 12000);
  it("cannot claim a pass from an empty file or skipped test", async () => {
    const { ws, name, write } = fixture();
    for (const sample of [
      "",
      "import {test} from 'node:test';test.skip('ignored',()=>{})",
      "import {test} from 'node:test';test('first',()=>{});test.todo('remaining');",
    ]) {
      write(sample);
      expect((await runNodeTest(ws, name, new AbortController().signal)).status).toBe("unverified");
    }
  }, 12000);
  it("does not follow linked directories or read files beyond the selected task root", async () => {
    const { ws, root } = fixture();
    const path = join(root, "sub");
    mkdirSync(path);
    symlinkSync(root, join(path, "nested"), process.platform === "win32" ? "junction" : "dir");
    expect(await changedFile(ws, "sub/nested/src.ts", false)).toBe("unverified");
    await expect(
      runNodeTest(ws, "sub/nested/out.test.mjs", new AbortController().signal),
    ).rejects.toThrow();
  });
  it("expires hanging checks and treats cancellation as unknown evidence", async () => {
    const { ws, name, write } = fixture();
    write("setInterval(()=>{},1000);");
    expect(await runNodeTest(ws, name, new AbortController().signal, 180)).toMatchObject({
      status: "timeout",
      exitCode: null,
    });
    expect(await runNodeTest(ws, name, AbortSignal.abort())).toMatchObject({ status: "cancelled" });
  }, 10000);
});
