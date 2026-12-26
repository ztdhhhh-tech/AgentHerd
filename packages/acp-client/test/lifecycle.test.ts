import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { type ExitEvent, type PermissionRequest, startAgent } from "../src/index.ts";

/** A pipe can close before the process exits, even while no request is in flight. */
async function fixture(scenario: "idle" | "approval" | "crash" | "quiet", signal?: AbortSignal) {
  const dir = mkdtempSync(join(tmpdir(), "agentherd-disconnect-"));
  const marker = join(dir, "disconnect");
  const koffi =
    process.platform === "win32" ? createRequire(import.meta.url).resolve("koffi") : null;
  const script = `
    const fs = require("node:fs");
    const scenario = ${JSON.stringify(scenario)};
    // Avoid creating a second stdio handle through process.stdout on Windows.
    const send = body => fs.writeSync(1, JSON.stringify({ jsonrpc: "2.0", ...body }) + "\\n");
    const disconnect = () => {
      if (process.platform === "win32") {
        const kernel = require(${JSON.stringify(koffi)}).load("kernel32.dll");
        const get = kernel.func("void * __stdcall GetStdHandle(int)");
        const close = kernel.func("int __stdcall CloseHandle(void *)");
        if (!close(get(-11))) process.exit(98);
      } else {
        fs.closeSync(1);
      }
      fs.writeSync(2, "pipe closed\\n");
    };
    // A last resort if neither test teardown nor the client stops the process.
    setTimeout(() => process.exit(97), 10000);
    const watch = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(marker)})) return;
      clearInterval(watch);
      disconnect();
    }, 10);
    const input = require("node:readline").createInterface({ input: process.stdin });
    input.on("close", () => process.exit(0));
    input.on("line", line => {
      const { id, method } = JSON.parse(line);
      if (method === "initialize") return send({ id, result: { protocolVersion: 1 } });
      if (method === "session/new") return send({ id, result: { sessionId: "s" } });
      if (method !== "session/prompt") return;
      if (scenario === "approval") {
        send({ id: 42, method: "session/request_permission", params: {
          sessionId: "s",
          toolCall: { toolCallId: "edit", title: "Edit a file", kind: "edit" },
          options: [{ optionId: "once", kind: "allow_once", name: "Once" }],
        } });
      } else if (scenario === "crash") {
        disconnect();
        setTimeout(() => process.exit(7), 30);
      } else {
        setTimeout(() => send({ id, result: { stopReason: "end_turn" } }), 1200);
      }
    });
  `;
  const conn = await startAgent(
    {
      id: "lifecycle",
      name: "Lifecycle fixture",
      command: [process.execPath, "-e", script],
      env: {},
      exporter: null,
    },
    { cwd: dir, ...(signal ? { signal } : {}) },
  );
  onTestFinished(async () => {
    await conn.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const disconnect = () => writeFileSync(marker, "");
  const exits: ExitEvent[] = [];
  conn.on("exit", (event) => exits.push(event));
  const session = await conn.newSession(tmpdir());
  return { conn, session, exits, disconnect };
}

it("reaps a live agent whose stdout closes while idle", async () => {
  const { exits, disconnect, conn } = await fixture("idle");
  expect(conn.healthy).toBe(true);
  disconnect();
  await expect.poll(() => conn.healthy).toBe(false);
  await expect.poll(() => exits.length, { timeout: 4000 }).toBe(1);
  expect(exits[0]?.stderr).toContain("pipe closed");
  expect(exits[0]?.code).not.toBe(97);
});

it("revokes approval synchronously when the caller aborts", async () => {
  const controller = new AbortController();
  const { conn, session } = await fixture("approval", controller.signal);
  const asked = new Promise<PermissionRequest>((resolve) => conn.on("permission", resolve));
  const turn = conn.prompt(session, "go").catch((error: unknown) => error);
  const pending = await asked;
  controller.abort();
  expect(conn.healthy).toBe(false);
  expect(pending.respond({ kind: "allow" })).toBe(false);
  expect(pending.answered).toBe(true);
  expect(await turn).toBeInstanceOf(Error);
});

it("cancels open approvals on EOF and rejects a late allow", async () => {
  const { conn, session, exits, disconnect } = await fixture("approval");
  const asked = new Promise<PermissionRequest>((resolve) => conn.on("permission", resolve));
  const turn = conn.prompt(session, "go").catch((error: unknown) => error);
  const request = await asked;
  disconnect();
  await expect.poll(() => request.answered, { timeout: 2000 }).toBe(true);
  expect(request.respond({ kind: "allow" })).toBe(false);
  expect(await turn).toMatchObject({ name: "AcpDisconnectedError" });
  await conn.close();
  expect(exits).toHaveLength(1);
});

it("keeps the real exit code when stdout closes just before a crash", async () => {
  const { conn, session, exits } = await fixture("crash");
  await expect(conn.prompt(session, "go")).rejects.toThrow(/exited \(code 7/);
  expect(exits).toMatchObject([{ code: 7, signal: null }]);
});

it("leaves a quiet turn running and emits one exit for concurrent closes", async () => {
  const { conn, session, exits } = await fixture("quiet");
  await expect(conn.prompt(session, "go")).resolves.toMatchObject({ stopReason: "end_turn" });
  expect(exits).toEqual([]);
  await Promise.all([conn.close(), conn.close()]);
  await conn.close();
  expect(exits).toHaveLength(1);
  expect(exits[0]?.code).not.toBe(97);
});
