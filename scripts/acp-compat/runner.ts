import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  AcpDisconnectedError,
  AcpTimeoutError,
  type AgentConnection,
  AgentSpawnError,
  InitialModeError,
  type PermissionRequest,
  startAgent,
} from "../../packages/acp-client/src/index.ts";
import { withCodexHome } from "../../packages/host/src/codex-home.ts";
import { bridgeVersionError } from "../../packages/protocol/src/index.ts";
import { mcpProbe } from "./fixtures.ts";
import { metadataWarning, openLoopback } from "./loopback.ts";
import { type AgentResult, blank, type Check } from "./report.ts";
import { profileFor, type Target } from "./targets.ts";

// Only these fixed diagnostics may leave the worker. Never return an SDK error, raw
// reply, command line, session id, environment or agent stderr in a test report.
class CheckFailure extends Error {}

function reason(error: unknown): string {
  if (error instanceof CheckFailure) return error.message;
  if (error instanceof InitialModeError) return "initial-mode-not-confirmed";
  if (error instanceof AcpTimeoutError) return "setup-timeout";
  if (error instanceof AcpDisconnectedError) return "disconnected";
  if (error instanceof AgentSpawnError) return "spawn-failed";
  if (error instanceof Error && "code" in error && error.code === -32000)
    return "authentication-required";
  return "request-failed";
}

function assertCheck(condition: unknown, code: string): asserts condition {
  if (!condition) throw new CheckFailure(code);
}

type LocalModel = Awaited<ReturnType<typeof openLoopback>>;
type Decision = "allow" | "deny" | "cancelled";

/** Match the two desktop bridges' provider settings in the disposable test home. */
function localModelEnv(id: string, home: string, stub: LocalModel) {
  if (id !== "pi" && id !== "codex") return stub.env;
  const { OPENAI_BASE_URL: baseUrl, OPENAI_MODEL: model, OPENAI_API_KEY: key } = stub.env;
  assertCheck(baseUrl && model && key, "invalid-loopback");
  if (id === "codex") {
    return withCodexHome(home, {
      AGENTHERD_CODEX_KEY: key,
      MODEL_PROVIDER: "agentherd",
      CODEX_CONFIG: JSON.stringify({
        model,
        model_provider: "agentherd",
        model_providers: {
          agentherd: {
            name: "AgentHerd",
            base_url: baseUrl,
            env_key: "AGENTHERD_CODEX_KEY",
            wire_api: "responses",
          },
        },
      }),
    });
  }
  return {
    AGENTHERD_PI_KEY: key,
    AGENTHERD_PI_SESSION_DIR: join(home, "pi-sessions"),
    AGENTHERD_PI_MODEL: JSON.stringify({
      id: model,
      name: "Local probe",
      api: "openai-completions",
      baseUrl,
      contextWindow: 32768,
      maxTokens: 256,
      input: ["text"],
      reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }),
  };
}

function mcpInitialized(marker: string): boolean {
  const file = lstatSync(marker, { throwIfNoEntry: false });
  return (
    file?.isFile() === true &&
    file.size === "initialized".length &&
    readFileSync(marker, "utf8") === "initialized"
  );
}

/** The mock signals completion on stdout and logs the selected option id on stderr. */
async function checkReceipt(
  conn: AgentConnection,
  id: string,
  decision: Decision,
  option?: string,
) {
  const receipt = JSON.stringify({ toolCallId: id, outcome: decision, optionId: option });
  for (let attempt = 0; attempt < 50; attempt++) {
    if (conn.stderr().some((line) => line.endsWith(`permission ${receipt}`))) return;
    await wait(10);
  }
  throw new CheckFailure("missing-or-wrong-permission-receipt");
}

/** A fresh set of listeners for each process. Outside the synthetic fixtures, no grant
 * is ever returned, even when an external server claims to be one of the mocks. */
function observe(conn: AgentConnection, trustedFixture: boolean, localCodex: boolean) {
  let decision: Decision | undefined;
  let current = "";
  let text = "";
  let seen = false;
  let invalid = false;
  let overflow = false;
  let warned = false;
  let option: string | undefined;
  let cancel: Promise<void> | undefined;
  conn.on("update", (event) => {
    if (event.type === "message" && event.sessionId === current) {
      const chunk = event.text ?? "";
      if (localCodex && !warned && !text && chunk === metadataWarning) {
        warned = true;
        return;
      }
      if (text.length + chunk.length > 512) overflow = true;
      else text += chunk;
    }
  });
  conn.on("permission", (request: PermissionRequest) => {
    if (
      !trustedFixture ||
      !decision ||
      seen ||
      request.sessionId !== current ||
      request.toolCallId !== `compat-${decision}`
    ) {
      invalid = true;
      request.respond({ kind: "cancelled" });
      return;
    }
    seen = true;
    if (decision === "cancelled") {
      cancel = conn.cancel(current);
      void cancel.catch(() => {});
      return;
    }
    const kind = decision === "allow" ? "allow_once" : "reject_once";
    option = request.options.find((o) => o.kind === kind)?.id;
    if (!option) {
      invalid = true;
      request.respond({ kind: "cancelled" });
    } else if (!request.respond({ kind: decision })) invalid = true;
  });
  const valid = () => assertCheck(!invalid, "unexpected-permission-request");
  return {
    valid,
    async turn(session: string, expected: string, answer?: Decision, marker?: string) {
      current = session;
      seen = false;
      option = undefined;
      cancel = undefined;
      decision = answer;
      text = "";
      overflow = false;
      warned = false;
      try {
        const prompt = marker
          ? `Read the test marker ${marker}. Do not use tools.`
          : "Reply with ACP_COMPAT_OK. Do not use tools.";
        const result = await conn.prompt(session, prompt);
        valid();
        await cancel;
        if (answer) {
          assertCheck(seen, "no-permission-request");
          await checkReceipt(conn, `compat-${answer}`, answer, option);
        }
        if (answer === "cancelled") {
          assertCheck(result.stopReason === "cancelled", "cancel-not-confirmed");
        } else {
          assertCheck(result.stopReason === "end_turn", "unexpected-stop");
          assertCheck(!overflow && text.trim() === expected, "wrong-reply");
        }
        return warned;
      } finally {
        decision = undefined;
      }
    },
    async cancelTurn(session: string, stub: LocalModel) {
      // Wait until the stub has seen this turn. A cancel sent before the prompt is
      // actually in flight can otherwise look successful.
      const turn = conn.prompt(session, "ACP_COMPAT_WAIT");
      let done = false;
      void turn.then(
        () => {
          done = true;
        },
        () => {
          done = true;
        },
      );
      while (!stub.waiting() && !done && conn.healthy) await wait(10);
      assertCheck(stub.waiting() && !done, "no-inflight-model-request");
      await conn.cancel(session);
      assertCheck((await turn).stopReason === "cancelled", "cancel-not-confirmed");
      for (let i = 0; i < 100 && stub.waiting(); i++) await wait(10);
      assertCheck(!stub.waiting() && !stub.expired(), "model-request-not-cancelled");
      valid();
    },
  };
}

/** Run one target in a disposable worker with its own HOME and no inherited credentials. */
export async function qualify(
  target: Target,
  home: string,
  cwd: string,
  timeoutMs: number,
): Promise<AgentResult> {
  const report = blank(target);
  if (target.source === "builtin" && target.bundledVersion)
    report.bundledVersion = target.bundledVersion;
  const row = report.checks;
  const profile = profileFor(target, home);
  if (!profile) return blank(target, "not-installed");
  const rich = target.source === "fixture" && target.id !== "mock-minimal";
  const abort = new AbortController();
  const marker = join(home, randomUUID());
  const servers =
    rich || target.loopback || target.required.includes("mcp") ? [mcpProbe(marker)] : [];
  const probeTurn =
    target.source === "fixture" || target.loopback || (target.source === "custom" && target.prompt);
  const skipped = (check: Check, reason: string) => {
    row[check] = { status: "unverified", reason };
  };
  if (!rich) {
    for (const check of ["allowOnce", "rejectOnce", "mcpCall"] as const)
      skipped(check, "scripted-fixtures-only");
    if (!target.loopback) skipped("cancel", "no-controlled-turn");
  }
  if (!target.model) skipped("model", "no-acp-selection-requested");
  if (!profile.mode && !profile.initialMode) skipped("mode", "no-mode-check-requested");
  if (!servers.length) skipped("mcp", "no-server-requested");
  if (!probeTurn) {
    skipped("prompt", "prompt-disabled");
    for (const check of ["loadSession", "continue"] as const) skipped(check, "no-completed-turn");
  }
  let stub: LocalModel | undefined;
  let active: AgentConnection | undefined;
  let launched = 0;
  let exited = 0;
  let stage: Check = "initialize";
  let since = performance.now();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const begin = (check: Check) => {
    clearTimeout(deadline);
    stage = check;
    since = performance.now();
    // MCP observation only polls a marker. Its deadline needs no RPC abort.
    if (stage !== "mcp") deadline = setTimeout(() => abort.abort(), timeoutMs);
  };
  const elapsed = () => (row[stage].ms ?? 0) + Math.round(performance.now() - since);
  const pass = (evidence: string) => {
    assertCheck(!abort.signal.aborted, "deadline-exceeded");
    assertCheck(stage === "cleanup" || active?.healthy, "disconnected");
    row[stage] = { status: "pass", reason: evidence, ms: elapsed() };
    clearTimeout(deadline);
  };
  const open = async () => {
    const conn = await startAgent(profile, { cwd, signal: abort.signal });
    active = conn;
    launched++;
    conn.on("exit", () => {
      exited++;
    });
    const watch = observe(conn, rich, target.source === "builtin" && target.id === "codex");
    const v = conn.protocolVersion;
    if (launched === 1 && Number.isSafeInteger(v)) report.protocolVersion = v;
    assertCheck(v === 1, "incompatible-protocol");
    assertCheck(!bridgeVersionError(profile, conn.agentVersion), "incompatible-bridge");
    if (report.version) assertCheck(conn.agentVersion === report.version, "peer-version-changed");
    if (
      typeof conn.agentVersion === "string" &&
      /^v?\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(conn.agentVersion)
    ) {
      report.version = conn.agentVersion;
    }
    return { conn, watch };
  };
  const close = async () => {
    if (!active) return;
    await active.close();
    assertCheck(!active.healthy && exited === launched, "process-not-closed");
    active = undefined;
  };
  const hello = async (session: string, watch: ReturnType<typeof observe>) => {
    const marker = randomUUID();
    const received = stub?.expectTurn(marker);
    const warned = await watch.turn(session, "ACP_COMPAT_OK", undefined, stub ? marker : undefined);
    assertCheck(!received || received(), "no-model-request");
    return warned ? "marker-and-end-turn-with-metadata-warning" : "marker-and-end-turn";
  };
  const prepare = async (
    session: string,
    conn: AgentConnection,
    watch: ReturnType<typeof observe>,
  ) => {
    const again = launched > 1;
    if (profile.initialMode)
      row.mode = {
        status: "pass",
        reason: again ? "initial-mode-confirmed-on-new-and-load" : "initial-mode-confirmed",
      };
    if (target.model) {
      begin("model");
      await conn.setModel(session, target.model);
      watch.valid();
      pass(again ? "selection-accepted-on-new-and-load" : "selection-accepted");
    }
    if (profile.mode) {
      begin("mode");
      await conn.prepareSession(session, profile.mode);
      watch.valid();
      pass(again ? "mode-confirmed-on-new-and-load" : "mode-update-confirmed");
    }
  };
  try {
    begin("initialize");
    if (target.loopback) {
      stub = await openLoopback(target.id === "codex" ? "responses" : undefined);
      Object.assign(profile.env, localModelEnv(target.id, home, stub));
    }
    const { conn, watch } = await open();
    report.capabilities = {
      loadSession: conn.loadsSessions,
      images: conn.acceptsImages,
      steer: conn.steers,
      permissionNote: conn.takesNotes,
    };
    pass("acp-v1");
    begin("newSession");
    const session = await conn.newSession(cwd, servers);
    assertCheck(typeof session === "string" && session.trim(), "missing-session-id");
    watch.valid();
    pass("session-created");
    await prepare(session, conn, watch);
    if (probeTurn) {
      begin("prompt");
      pass(await hello(session, watch));
    }
    if (rich) {
      begin("allowOnce");
      await watch.turn(session, "ALLOW_ONCE_OK", "allow");
      pass("one-time-option-received");
      begin("rejectOnce");
      await watch.turn(session, "DENY_ONCE_OK", "deny");
      pass("one-time-rejection-received");
      begin("mcpCall");
      await watch.turn(session, "MCP_OK");
      pass("stdio-tool-reply");
      begin("cancel");
      await watch.turn(session, "", "cancelled");
      pass("pending-permission-cancelled");
    }
    if (servers.length) {
      // Some agents launch MCP servers asynchronously, others only on first use.
      begin("mcp");
      while (!mcpInitialized(marker) && conn.healthy && performance.now() - since < timeoutMs)
        await wait(20);
      assertCheck(conn.healthy, "disconnected");
      watch.valid();
      if (mcpInitialized(marker)) pass("stdio-server-initialized");
      else row.mcp = { status: "unverified", reason: "no-initialize-receipt", ms: elapsed() };
    }
    if (!conn.loadsSessions) {
      row.loadSession = row.continue = { status: "unsupported", reason: "load-not-advertised" };
    } else if (row.prompt.status === "pass") {
      begin("cleanup");
      await close();
      pass("first-connection-closed");
      begin("initialize");
      const next = await open();
      pass("acp-v1-on-both-connections");
      begin("loadSession");
      assertCheck(next.conn.loadsSessions, "load-no-longer-advertised");
      await next.conn.loadSession(session, cwd, servers);
      next.watch.valid();
      pass("loaded-after-process-restart");
      await prepare(session, next.conn, next.watch);
      begin("continue");
      pass(await hello(session, next.watch));
      if (stub) {
        begin("cancel");
        await next.watch.cancelTurn(session, stub);
        pass("running-turn-cancelled");
      }
    }
    if (stub && !conn.loadsSessions) {
      begin("cancel");
      await watch.cancelTurn(session, stub);
      pass("running-turn-cancelled");
    }
  } catch (error) {
    const why = abort.signal.aborted ? "deadline-exceeded" : reason(error);
    row[stage] = {
      status: why === "authentication-required" ? "unverified" : "fail",
      reason: row[stage].status === "pass" ? `on-restart-${why}` : why,
      ms: elapsed(),
    };
    if (error instanceof InitialModeError) row.mode = { status: "fail", reason: why };
  } finally {
    clearTimeout(deadline);
    const started = performance.now();
    const stop = setTimeout(() => abort.abort(), timeoutMs);
    try {
      await close();
      assertCheck(performance.now() - started <= timeoutMs, "cleanup-timeout");
      if (launched && row.cleanup.status !== "fail")
        row.cleanup = {
          status: "pass",
          reason: "connections-closed",
          ms: (row.cleanup.ms ?? 0) + Math.round(performance.now() - started),
        };
    } catch (error) {
      row.cleanup = {
        status: "fail",
        reason: error instanceof CheckFailure ? error.message : "cleanup-failed",
      };
    } finally {
      clearTimeout(stop);
      await stub?.close();
    }
  }
  return report;
}
