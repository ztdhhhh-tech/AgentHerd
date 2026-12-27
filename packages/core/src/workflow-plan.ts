// The local owner may edit a proposal before starting it. Treat both inputs as untrusted.
import { realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isInside } from "@agentherd/rules";
import { dataHomes } from "./data-homes.ts";
import { requiresOwnerRequest } from "./owner-request.ts";
import { verificationSpec } from "./task-verification.ts";
import type { WorkflowDraft, WorkflowNode, WorkflowPlan } from "./workflow-types.ts";

type Redactor = (value: string) => string;
type ObjectValue = Record<string, unknown>;

function ensure(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

function fields(value: unknown, allowed: string[]): asserts value is ObjectValue {
  ensure(
    value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (Object.getPrototypeOf(value) === Object.prototype ||
        Object.getPrototypeOf(value) === null) &&
      Object.keys(value).every((k) => allowed.includes(k)),
    "Invalid workflow plan",
  );
}

function text(value: unknown, max: number, redact: Redactor, error: string): string {
  ensure(
    typeof value === "string" &&
      value.length <= max &&
      value.trim().length > 0 &&
      !value.includes("\0"),
    error,
  );
  ensure(redact(value) === value, "Workflow contains sensitive data");
  return value;
}

function absolute(project: string) {
  // A drive-relative or root-relative Windows path depends on process state.
  return (
    isAbsolute(project) &&
    (process.platform !== "win32" || /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(project)) &&
    !/[\r\n\0]/.test(project)
  );
}

/** Pin the directory the owner picked. Repeat before dispatch to catch redirected links. */
export function validateWorkflowProject(project: string, home: string): string {
  try {
    if (absolute(project)) {
      const canonical = realpathSync.native(project);
      const overlaps = dataHomes(home).some(
        (dir) => isInside(canonical, dir) || isInside(dir, canonical),
      );
      if (!overlaps && statSync(canonical).isDirectory()) return canonical;
    }
  } catch {
    // Filesystem errors may include a data directory or the supplied path.
  }
  throw new Error("Invalid workflow project");
}

function common(input: ObjectValue, redact: Redactor) {
  const goal = text(input.goal, 2000, redact, "Invalid workflow goal");
  const { concurrency } = input;
  ensure(
    typeof concurrency === "number" &&
      Number.isInteger(concurrency) &&
      concurrency >= 1 &&
      concurrency <= 4,
    "Invalid workflow concurrency",
  );
  if (input.project === undefined) return { goal, concurrency };
  const project = text(input.project, 4096, redact, "Invalid workflow project");
  ensure(absolute(project), "Invalid workflow project");
  return { goal, project, concurrency };
}

function profile(value: unknown, profiles: readonly string[], redact: Redactor) {
  const id = text(value, 128, redact, "Workflow agent is unavailable");
  ensure(profiles.includes(id) && !/[\r\n]/.test(id), "Workflow agent is unavailable");
  return id;
}

export function validateWorkflowDraft(
  input: unknown,
  profiles: readonly string[],
  redact: Redactor,
): WorkflowDraft {
  fields(input, ["goal", "concurrency", "project", "profiles"]);
  const selected = input.profiles;
  ensure(
    Array.isArray(selected) &&
      selected.length > 0 &&
      selected.length <= profiles.length &&
      new Set(selected).size === selected.length,
    "Workflow agent is unavailable",
  );
  const ids = Array.from(selected, (value: unknown) => {
    const id = profile(value, profiles, redact);
    ensure(!requiresOwnerRequest(id), "Workflow agent needs a direct owner request");
    return id;
  });
  return { ...common(input, redact), profiles: ids };
}

function node(input: unknown, profiles: readonly string[], redact: Redactor): WorkflowNode {
  fields(input, [
    "id",
    "title",
    "profileId",
    "model",
    "prompt",
    "needs",
    "approval",
    "retries",
    "verify",
  ]);
  const error = "Invalid workflow node";
  const id = text(input.id, 40, redact, error);
  ensure(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(id), error);
  const title = text(input.title, 100, redact, error);
  const prompt = text(input.prompt, 4000, redact, error);
  const profileId = profile(input.profileId, profiles, redact);
  const { needs, approval, retries } = input;
  ensure(
    typeof approval === "boolean" &&
      typeof retries === "number" &&
      Number.isInteger(retries) &&
      retries >= 0 &&
      retries <= 2,
    error,
  );
  ensure(
    Array.isArray(needs) &&
      needs.length < 16 &&
      new Set(needs).size === needs.length &&
      Array.from(needs).every((ref) => typeof ref === "string" && ref !== id),
    "Invalid workflow dependencies",
  );
  const verify = input.verify === undefined ? undefined : verificationSpec(input.verify, redact);
  if (requiresOwnerRequest(profileId)) {
    // These accounts need an exact, one-use owner prompt. Never append handoffs or retry.
    ensure(
      !needs.length && retries === 0 && !verify?.corrections,
      "Workflow agent needs a direct owner request",
    );
  }
  const model = input.model === undefined ? undefined : text(input.model, 200, redact, error);
  ensure(!/[\r\n]/.test(title) && !(model && /[\r\n]/.test(model)), error);
  return {
    id,
    title,
    profileId,
    prompt,
    needs: [...needs],
    approval,
    retries,
    ...(verify ? { verify } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

export function validateWorkflowPlan(
  input: unknown,
  profiles: readonly string[],
  redact: Redactor,
): WorkflowPlan {
  fields(input, ["goal", "concurrency", "project", "nodes"]);
  const header = common(input, redact);
  ensure(
    Array.isArray(input.nodes) && input.nodes.length >= 1 && input.nodes.length <= 16,
    "Invalid workflow plan",
  );
  const nodes = Array.from(input.nodes, (raw: unknown) => node(raw, profiles, redact));
  ensure(
    header.project !== undefined || !nodes.some((n) => n.verify),
    "Verification needs a Git project",
  );
  const graph = new Map(nodes.map((n) => [n.id, n.needs]));
  ensure(graph.size === nodes.length, "Invalid workflow node");
  const complete = new Set<string>();
  const visiting = new Set<string>();
  function visit(id: string) {
    if (complete.has(id)) return;
    const edges = graph.get(id);
    ensure(edges, "Invalid workflow dependencies");
    ensure(!visiting.has(id), "Workflow contains a cycle");
    visiting.add(id);
    for (const dependency of edges) visit(dependency);
    visiting.delete(id);
    complete.add(id);
  }
  for (const id of graph.keys()) visit(id);
  return { ...header, nodes };
}
