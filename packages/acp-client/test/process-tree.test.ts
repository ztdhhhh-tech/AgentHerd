import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { CLOSE_GRACE_MS, startAgent } from "../src/index.ts";

// The agent, its child and its grandchild run the same executable as an unrelated sibling.
// Only the agent has ACP pipes. Neither descendant needs a living parent to keep running.
function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "acp tree-"));
  const script = join(cwd, "tree.cjs");
  const profile = {
    id: "tree",
    name: "Process tree",
    command: [process.execPath, script, "agent"],
    env: {},
    exporter: null,
  };
  const active = join(cwd, "active");
  writeFileSync(active, "");
  writeFileSync(
    script,
    `
    const fs = require("node:fs");
    const role = process.argv[2];
    // Test teardown releases every fixture, even when the assertion failed. Each process
    // also exits on its own if the test runner disappears.
    setTimeout(() => process.exit(97), 15000);
    setInterval(() => { if (!fs.existsSync("active")) process.exit(0); }, 50);
    const ready = () => fs.writeFileSync(role + ".pid", String(process.pid));
    // On Windows, ordinary Node children may already die with their parent. On POSIX
    // the descendants stay in the agent's process group.
    const launch = name => require("node:child_process").spawn(process.execPath, [__filename, name], {
      stdio: "ignore", windowsHide: true, detached: process.platform === "win32",
    }).unref();
    if (role === "host") {
      import(${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)}).then(async ({ startAgent }) => {
        const profile = ${JSON.stringify(profile)};
        profile.command.push("ignore-eof");
        const agent = await startAgent(profile, { cwd: process.cwd() });
        await agent.newSession(process.cwd());
        ready();
      });
    } else {
      if (role === "agent") {
        if (process.argv.includes("wrapped")) fs.writeFileSync("wrapper.pid", String(process.ppid));
        launch("child");
        const input = require("node:readline").createInterface({ input: process.stdin });
        if (!process.argv.includes("ignore-eof")) input.on("close", () => process.exit(0));
        input.on("line", line => {
          const { id, method } = JSON.parse(line);
          if (method === "session/prompt") process.exit(7);
          const result = method === "initialize" ? { protocolVersion: 1 } : { sessionId: "s" };
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
        });
      }
      if (role === "child") launch("grandchild");
      ready();
    }
    `,
  );
  function alive(role: string) {
    const file = join(cwd, `${role}.pid`);
    if (!existsSync(file)) return false;
    const pid = Number(readFileSync(file, "utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  }

  const running = ["agent", "child", "grandchild", "sibling"];
  const roles = [...running, "host", "wrapper"];
  onTestFinished(async () => {
    unlinkSync(active);
    await expect.poll(() => roles.filter(alive), { timeout: 3000 }).toEqual([]);
    await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
  });
  spawn(process.execPath, [script, "sibling"], { cwd, stdio: "ignore", windowsHide: true });
  return {
    cwd,
    script,
    profile,
    async ready(extra?: "host" | "wrapper") {
      const expected = extra ? [...running, extra] : running;
      await expect.poll(() => roles.filter(alive), { timeout: 5000 }).toEqual(expected);
    },
    async stopped() {
      await expect
        .poll(() => roles.filter(alive), { timeout: CLOSE_GRACE_MS + 1500 })
        .toEqual(["sibling"]);
    },
  };
}

it.each(["agent exit", "close", "supervisor exit"])(
  "reaps only the agent's tree after %s",
  async (event) => {
    const tree = fixture();
    if (event === "supervisor exit") tree.profile.command.push("ignore-eof");
    const conn = await startAgent(tree.profile, { cwd: tree.cwd });
    onTestFinished(() => conn.close());
    const session = await conn.newSession(tree.cwd);
    await tree.ready();
    if (event === "agent exit") {
      await expect(conn.prompt(session, "exit")).rejects.toThrow(/exited \(code 7/);
    } else if (event === "supervisor exit") {
      if (conn.pid === undefined || conn.pid <= 0) throw new Error("missing supervisor pid");
      process.kill(conn.pid, "SIGKILL");
    } else {
      await conn.close();
    }
    await tree.stopped();
  },
  12_000,
);

it.skipIf(process.platform !== "win32").each(["close", "abort"])(
  "reaps a Windows .cmd wrapper and its descendants on %s",
  async (event) => {
    const tree = fixture();
    const wrapper = join(tree.cwd, "启动 工具.cmd");
    // cmd.exe reads the batch file in the system code page. Pass paths outside the file.
    writeFileSync(wrapper, '@echo off\r\n"%ACP_TEST_NODE%" %*\r\n');
    const command = [wrapper, tree.script, "agent", "wrapped"];
    if (event === "abort") command.push("ignore-eof");
    const controller = new AbortController();
    const conn = await startAgent(
      { ...tree.profile, command, env: { ACP_TEST_NODE: process.execPath } },
      { cwd: tree.cwd, signal: controller.signal },
    );
    onTestFinished(() => conn.close());
    await conn.newSession(tree.cwd);
    await tree.ready("wrapper");
    if (event === "abort") controller.abort();
    else await conn.close();
    await tree.stopped();
  },
  12_000,
);

it("reaps only the agent's tree when its host is forcibly stopped", async () => {
  const tree = fixture();
  const host = spawn(process.execPath, [tree.script, "host"], {
    cwd: tree.cwd,
    stdio: "ignore",
    windowsHide: true,
  });
  await tree.ready("host");
  expect(host.kill("SIGKILL")).toBe(true);
  await tree.stopped();
}, 12_000);
