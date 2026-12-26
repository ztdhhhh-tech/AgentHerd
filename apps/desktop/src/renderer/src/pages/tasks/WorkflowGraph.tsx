import type {
  WorkflowNode,
  WorkflowStatus,
  WorkflowStep,
  WorkflowStepStatus,
} from "@agentherd/host/api";
import {
  Ban,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CirclePause,
  Clock3,
  FileWarning,
  GitBranch,
  Hand,
  LockKeyhole,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { useEffect, useId, useRef } from "react";
import { Badge, type Tone } from "../../components/ui";
import { graphLayout, stepNames, workflowNames } from "../../workflows";

const tones: Record<WorkflowStatus | WorkflowStepStatus, Tone> = {
  pending: "gray",
  waiting: "amber",
  running: "blue",
  paused: "gray",
  succeeded: "green",
  failed: "red",
  blocked: "gray",
  conflict: "red",
  interrupted: "amber",
  cancelled: "gray",
};
const icons = {
  pending: CircleDashed,
  waiting: Hand,
  running: Clock3,
  paused: CirclePause,
  succeeded: CircleCheck,
  failed: XCircle,
  blocked: LockKeyhole,
  conflict: FileWarning,
  interrupted: CircleAlert,
  cancelled: Ban,
};

export function RunBadge({ status }: { status: WorkflowStatus }) {
  const Icon = icons[status];
  return (
    <Badge tone={tones[status]}>
      <Icon size={12} />
      {workflowNames[status]}
    </Badge>
  );
}

export function StepBadge({ status }: { status: WorkflowStepStatus }) {
  const Icon = icons[status];
  return (
    <Badge tone={tones[status]}>
      <Icon size={12} />
      {stepNames[status]}
    </Badge>
  );
}

export function WorkflowGraph({
  nodes,
  steps,
  selected,
  onPick,
  names,
}: {
  nodes: WorkflowNode[];
  steps?: WorkflowStep[];
  selected?: string | undefined;
  onPick: (id: string) => void;
  names: Map<string, string>;
}) {
  const marker = useId();
  const active = useRef<HTMLButtonElement>(null);
  const layout = graphLayout(nodes);
  const next = new Set(
    nodes.filter((n) => selected && n.needs.includes(selected)).map((n) => n.id),
  );
  const related = new Set(nodes.find((n) => n.id === selected)?.needs ?? []);
  const statuses = new Map(steps?.map((s) => [s.id, s.status]));
  useEffect(() => {
    if (selected) active.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selected]);
  return (
    <div
      className="relative min-h-0 overflow-auto rounded-card border border-line bg-inset"
      style={{
        backgroundImage: "radial-gradient(var(--ah-border-strong) 0.7px, transparent 0.7px)",
        backgroundSize: "16px 16px",
      }}
    >
      <div
        className="grid min-h-full min-w-full place-items-center"
        style={{ width: layout.canvasWidth }}
      >
        <div
          className="relative"
          style={{ width: layout.canvasWidth, height: layout.canvasHeight }}
        >
          <svg
            width={layout.canvasWidth}
            height={layout.canvasHeight}
            className="pointer-events-none absolute inset-0"
            aria-hidden="true"
          >
            <defs>
              <marker
                id={marker}
                markerWidth="6"
                markerHeight="8"
                refX="5"
                refY="4"
                orient="auto"
                markerUnits="userSpaceOnUse"
              >
                <path d="M0 0 6 4 0 8Z" fill="context-stroke" />
              </marker>
            </defs>
            {layout.edges.map((edge) => {
              const active = edge.src === selected || edge.dst === selected;
              const done = statuses.get(edge.src) === "succeeded";
              return (
                <path
                  key={`${edge.src}:${edge.dst}`}
                  d={edge.d}
                  fill="none"
                  stroke={
                    active ? "var(--ah-accent)" : done ? "var(--ah-success)" : "var(--ah-text-dim)"
                  }
                  opacity={active ? 1 : 0.65}
                  strokeWidth={active ? 2 : 1.5}
                  markerEnd={`url(#${marker})`}
                />
              );
            })}
          </svg>
          {layout.positions.map((pos) => {
            const n = nodes.find((row) => row.id === pos.id);
            if (!n) return null;
            const status = statuses.get(n.id);
            const focus = n.id === selected;
            const nearby = next.has(n.id) || related.has(n.id);
            const number = nodes.indexOf(n) + 1;
            const name = names.get(n.profileId) ?? n.profileId;
            return (
              <button
                key={n.id}
                ref={focus ? active : undefined}
                type="button"
                aria-pressed={focus}
                aria-label={`${n.title} · ${name}${status ? ` · ${stepNames[status]}` : ""}`}
                title={`${n.title} · ${name}`}
                className={`absolute flex flex-col justify-center gap-2 rounded-lg border px-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2 ${focus ? "border-accent bg-surface-raised ring-2 ring-accent/20" : nearby ? "border-accent/55 bg-surface hover:border-accent" : "border-line-strong bg-surface hover:border-accent"}`}
                style={{ left: pos.x, top: pos.y, width: layout.width, height: layout.height }}
                onClick={() => onPick(n.id)}
              >
                <span className="flex w-full min-w-0 items-center gap-1.5">
                  <span className="font-mono text-ink-dim text-xs tabular-nums">
                    {String(number).padStart(2, "0")}
                  </span>
                  <span className="truncate font-semibold text-ink text-md">{n.title}</span>
                </span>
                <span className="flex w-full min-w-0 items-center justify-between gap-1">
                  <span className="inline-flex min-w-0 items-center gap-1 text-ink-muted text-xs">
                    {n.approval ? (
                      <ShieldCheck size={12} className="shrink-0" />
                    ) : (
                      <GitBranch size={12} className="shrink-0" />
                    )}
                    <span className="truncate">{name}</span>
                  </span>
                  {status ? (
                    <StepBadge status={status} />
                  ) : n.approval ? (
                    <Badge tone="amber">需确认</Badge>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
