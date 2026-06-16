export type RuntimeSurfaceLane =
  | "transcript"
  | "activity"
  | "status"
  | "queue"
  | "control"
  | "executable"
  | "session-surface"
  | "component"
  | "scaffold"
  | "tool";

export type RuntimeSurfaceTranscriptPolicy =
  | "allowed"
  | "forbidden"
  | "derived-only";

export type RuntimeSurfaceOwner = "egregore" | "lens-projection";

export type RuntimeExecutableStatus =
  | "available"
  | "pending"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export type RuntimeExecutableScope =
  | "session"
  | "turn"
  | "workflow"
  | "auxiliary"
  | "workspace";

export type RuntimeExecutable = {
  id: string;
  kind: string;
  scope: RuntimeExecutableScope;
  authority: "egregore";
  status: RuntimeExecutableStatus;
  input: Record<string, unknown>;
  result?: Record<string, unknown>;
  emits: string[];
};

export type RuntimeSurfaceRoute = {
  kind: string;
  lanes: RuntimeSurfaceLane[];
  owner: RuntimeSurfaceOwner;
  transcript: RuntimeSurfaceTranscriptPolicy;
};

type RuntimeSurfaceRouteRule = {
  match(kind: string): boolean;
  route(kind: string): RuntimeSurfaceRoute;
};

const route = (
  kind: string,
  lanes: RuntimeSurfaceLane[],
  transcript: RuntimeSurfaceTranscriptPolicy,
  owner: RuntimeSurfaceOwner = "egregore",
): RuntimeSurfaceRoute => ({ kind, lanes, owner, transcript });

const exact = (
  expected: string,
  lanes: RuntimeSurfaceLane[],
  transcript: RuntimeSurfaceTranscriptPolicy,
  owner?: RuntimeSurfaceOwner,
): RuntimeSurfaceRouteRule => ({
  match: (kind) => kind === expected,
  route: (kind) => route(kind, lanes, transcript, owner),
});

const prefix = (
  expected: string,
  lanes: RuntimeSurfaceLane[],
  transcript: RuntimeSurfaceTranscriptPolicy,
  owner?: RuntimeSurfaceOwner,
): RuntimeSurfaceRouteRule => ({
  match: (kind) => kind.startsWith(expected),
  route: (kind) => route(kind, lanes, transcript, owner),
});

const RULES: RuntimeSurfaceRouteRule[] = [
  exact("lens.component", ["component", "transcript"], "derived-only"),
  exact("session.turn.queued", ["queue", "status"], "forbidden"),
  exact("session.pause.requested", ["queue", "status"], "forbidden"),
  exact("session.pause.boundary", ["status"], "forbidden"),
  exact("auxiliary.wake", ["executable", "session-surface", "status"], "forbidden"),
  exact("control.request", ["control"], "forbidden"),
  exact("control.resolved", ["control", "status"], "forbidden"),
  prefix("session.compaction.", ["activity", "status"], "forbidden"),
  prefix("session.shell.burst.", ["activity", "status"], "forbidden"),
  prefix("tool.task.", ["activity", "tool"], "derived-only"),
  prefix("tool.call.", ["transcript", "tool"], "derived-only"),
  prefix("scaffold.", ["scaffold", "activity"], "derived-only"),
  exact("session.turn.started", ["status", "activity"], "forbidden"),
  exact("session.turn.user", ["status", "activity"], "forbidden"),
  exact("session.turn.completed", ["status", "activity"], "forbidden"),
  exact("session.turn.errored", ["status", "activity"], "forbidden"),
  exact("session.turn.cancelled", ["status", "activity"], "forbidden"),
  exact("session.resumed", ["status"], "forbidden"),
];

export function routeRuntimeSurfaceEvent(kind: string): RuntimeSurfaceRoute {
  const normalized = normalizeRuntimeSurfaceKind(kind);
  const rule = RULES.find((candidate) => candidate.match(normalized));
  return rule
    ? rule.route(normalized)
    : route(normalized, ["activity"], "forbidden", "lens-projection");
}

function normalizeRuntimeSurfaceKind(kind: string): string {
  switch (kind) {
    case "PauseRequested":
      return "session.pause.requested";
    case "PauseBoundary":
      return "session.pause.boundary";
    case "AUXILIARY_WAKE":
    case "aux_lane.wake":
    case "session.auxiliary.wake":
      return "auxiliary.wake";
    case "CUSTOM:lens.component":
      return "lens.component";
    default:
      return kind;
  }
}
