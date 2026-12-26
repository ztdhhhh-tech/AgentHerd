import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { options } from "../acp-compat/cli.ts";
import { blank, checks, report } from "../acp-compat/report.ts";
import { namedTarget, readTarget } from "../acp-compat/targets.ts";
import { runTarget } from "../acp-compat/worker.ts";

const cli = fileURLToPath(new URL("../acp-compat/cli.ts", import.meta.url));
function temp() {
  const dir = mkdtempSync(join(tmpdir(), "acp compatibility "));
  onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

// This peer deliberately includes private-looking diagnostics. Only the fixed report
// vocabulary may leave the worker, including for a protocol or launch failure.
function peer(dir: string, id: string, scenario: string, extra: Record<string, unknown> = {}) {
  const path = join(dir, `${id}.json`);
  const program = `
    const fs = require("node:fs");
    const scenario = ${JSON.stringify(scenario)};
    const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\\n");
    const input = require("node:readline").createInterface({input:process.stdin});
    let promptId;
    let loaded = false;
    process.stderr.write("diagnostic-must-stay-private\\n");
    input.on("line", line => {
      const {id,method,params,result}=JSON.parse(line);
      if (process.env.ACP_PARENT_CANARY) process.exit(8);
      if (method==="initialize") {
        if(scenario==="hang") return;
        return send({id,result:{
          protocolVersion:scenario==="bad-version"?99:1,
          agentCapabilities:{loadSession:true},
          agentInfo:{name:"diagnostic-must-stay-private",version:"1.2.3"}
        }});
      }
      if(method==="session/new") return send({id,result:{sessionId:"private-session"}});
      if(method==="session/load") {
        loaded=true;
        return send({id,result:{}});
      }
      if(method==="session/set_config_option"){
        if(loaded && scenario==="model-rejected") return send({id,error:{code:-32602,message:"model refused"}});
        return send({id,result:{configOptions:[]}});
      }
      if(id===800) {
        fs.writeFileSync(${JSON.stringify(join(dir, "decision"))},result.outcome.outcome);
        return send({id:promptId,result:{stopReason:"cancelled"}});
      }
      if(method==="session/prompt") {
        if(scenario==="ask"){
          promptId=id;
          send({id:800,method:"session/request_permission",params:{sessionId:params.sessionId,
            toolCall:{toolCallId:"compat-allow",title:"Untrusted",kind:"read"},
            options:[{optionId:"yes",kind:"allow_once",name:"Allow once"}]}});
          return;
        }
        const text=scenario==="oversize"?"ACP_COMPAT_OK"+" ".repeat(600)+"extra":"ACP_COMPAT_OK";
        send({method:"session/update",params:{sessionId:params.sessionId,
          update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
        send({id,result:{stopReason:"end_turn"}});
      }
    });
  `;
  const script = join(dir, `${id}.cjs`);
  writeFileSync(script, program);
  writeFileSync(path, JSON.stringify({ id, command: [process.execPath, script], ...extra }));
  return path;
}

function invoke(dir: string, args: string[]) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      [cli, "--json", "--out", dir, ...args],
      {
        windowsHide: true,
        timeout: 45000,
        env: { ...process.env, ACP_PARENT_CANARY: "private-host-data" },
      },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }),
    );
  });
}

describe("ACP compatibility", () => {
  it("runs all four local fixtures and writes a matrix without private launch data", async () => {
    const dir = temp();
    const { code, stdout } = await invoke(dir, []);
    const data: ReturnType<typeof report> = JSON.parse(stdout);
    expect(data.blockers).toEqual([]);
    expect(code).toBe(0);
    expect(data.agents.map((a) => a.id)).toEqual([
      "mock",
      "mock-minimal",
      "mock-qwen",
      "mock-zcode",
    ]);
    for (const agent of data.agents) {
      expect(agent.protocolVersion).toBe(1);
      expect(agent.source).toBe("fixture");
      expect(agent.checks.cleanup.status).toBe("pass");
      if (agent.id === "mock-minimal") {
        expect(agent.checks.loadSession.status).toBe("unsupported");
        expect(agent.checks.mode.status).toBe("unverified");
      } else {
        expect(agent.required).toEqual(checks);
        expect(checks.filter((id) => agent.checks[id].status !== "pass")).toEqual([]);
      }
    }
    expect(JSON.parse(readFileSync(join(dir, "report.json"), "utf8"))).toEqual(data);
    const md = readFileSync(join(dir, "report.md"), "utf8");
    expect(md).toContain("mock-minimal");
    expect(md).toContain("one-time-rejection-received");
    expect(md).not.toContain(dir);
  }, 50000);

  it("isolates targets, fails an incompatible protocol and still tests the next peer", async () => {
    const dir = temp();
    const bad = peer(dir, "bad", "bad-version");
    const good = peer(dir, "good", "ok", { prompt: true, required: ["loadSession", "continue"] });
    const { code, stdout, stderr } = await invoke(dir, ["--profile", bad, "--profile", good]);
    expect(code).toBe(1);
    const data: ReturnType<typeof report> = JSON.parse(stdout);
    expect(data.agents[0]?.checks.initialize).toMatchObject({
      status: "fail",
      reason: "incompatible-protocol",
    });
    expect(data.agents[1]?.checks.continue.status).toBe("pass");
    expect(data.agents[1]?.version).toBe("1.2.3");
    const output = stdout + stderr + readFileSync(join(dir, "report.md"), "utf8");
    for (const text of [
      "diagnostic-must-stay-private",
      "private-session",
      "private-host-data",
      dir,
    ]) {
      expect(output).not.toContain(text);
    }
  }, 20000);

  it("does not grant a permission requested by a custom peer posing as a fixture", async () => {
    const dir = temp();
    const target = readTarget(peer(dir, "outside", "ask", { prompt: true }));
    const data = await runTarget(target, 3000);
    expect(data.checks.prompt.status).toBe("fail");
    expect(readFileSync(join(dir, "decision"), "utf8")).toBe("cancelled");
  }, 12000);

  it("attributes a model rejection after a successful reload to model selection", async () => {
    const file = peer(temp(), "reject-model", "model-rejected", { model: "sample", prompt: true });
    const data = await runTarget(readTarget(file), 3000);
    expect(data.checks.loadSession.status).toBe("pass");
    expect(data.checks.model).toMatchObject({
      status: "fail",
      reason: "on-restart-request-failed",
    });
    expect(data.checks.continue.status).toBe("unverified");
    expect(report([data], []).ok).toBe(false);
  }, 15000);

  it("rejects a loopback peer that returns the expected reply without calling the model", async () => {
    const file = peer(temp(), "echo", "ok", { loopback: true });
    const data = await runTarget(readTarget(file), 3000);
    expect(data.checks.prompt).toMatchObject({ status: "fail", reason: "no-model-request" });
    expect(data.checks.cleanup.status).toBe("pass");
  }, 10000);

  it("times out a silent peer and rejects overlong replies with a correct prefix", async () => {
    const dir = temp();
    const silent = await runTarget(readTarget(peer(dir, "silent", "hang")), 500);
    expect(silent.checks.initialize).toMatchObject({ status: "fail", reason: "deadline-exceeded" });
    const over = await runTarget(readTarget(peer(dir, "over", "oversize", { prompt: true })), 3000);
    expect(over.checks.prompt.status).toBe("fail");
  }, 15000);

  it("distinguishes missing binaries, unverified requirements and unsupported capabilities", async () => {
    const dir = temp();
    const absent = await runTarget(
      { ...namedTarget("qwen"), source: "builtin", bin: join(dir, "absent") },
      2000,
    );
    expect(absent.checks.initialize).toMatchObject({
      status: "unverified",
      reason: "not-installed",
    });
    expect(report([absent], []).ok).toBe(false);
    const target = readTarget(
      peer(dir, "unused", "ok", { required: ["loadSession", "rejectOnce"] }),
    );
    const data = blank(target);
    for (const id of ["initialize", "newSession", "cleanup"] as const)
      data.checks[id] = { status: "pass", reason: "test" };
    data.checks.loadSession = { status: "unsupported", reason: "load-not-advertised" };
    expect(report([data], []).blockers).toEqual(["unused/rejectOnce", "unused/loadSession"]);
  });

  it("rejects unsafe or ambiguous inputs before launching any agent", async () => {
    const dir = temp();
    for (const extra of [
      { id: "mock" },
      { env: {} },
      { command: "node" },
      { required: ["unknown"] },
      { mode: 5 },
      { loopback: "true" },
    ]) {
      expect(() => readTarget(peer(dir, "example", "ok", extra))).toThrow();
    }
    expect(() => options(["--agent", "mock", "--agent", "mock"])).toThrow();
    expect(() => options(["--timeout-ms", "0"])).toThrow();
    expect(() => options(["--agent", "unknown"])).toThrow();
    const result = await invoke(dir, ["--unexpected=private-argument"]);
    expect(result.code).toBe(2);
    expect(result.stderr).not.toContain("private-argument");
  });
});
