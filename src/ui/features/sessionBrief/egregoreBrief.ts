import { useEffect, useState } from "react";
import type { SessionDetailsResult } from "@/ports";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import type { ScaffoldStateRecord } from "@/stores/ai/scaffolds";
import type { SessionToolInfo } from "@/runtime";
import type {
  SessionArtifactGroup,
  SessionArtifactInfo,
} from "@/runtime/implementations/tauriCommands";
import type { AgentLaneEntry } from "@/stores/session/agentLanes";
import type {
  SessionBriefArtifact,
  SessionBriefContract,
  SessionBriefDetailCard,
  SessionBriefScaffold,
  SessionBriefSection,
  SessionBriefTaskRow,
} from "./contract";

/** The Drill down feed: turn-grouped artifact groups from
 * sessions.list_session_artifacts plus the surface's open/search callbacks.
 * `null` = feed not loaded — the drilldown stays honestly empty. */
export type EgregoreBriefArtifacts = {
  groups: readonly SessionArtifactGroup[];
  total: number;
  search: (query: string) => Promise<readonly SessionBriefArtifact[]>;
  open: (path: string) => void;
};

/** The live SystemControlScaffold surface via sessions.list_session_tools.
 * `null` = no live scaffold — the fold hides (presence is contract data). */
export type EgregoreBriefSystemControl = {
  ops: readonly string[];
  granted: readonly string[];
};

/** The session's pending control request (controlRequests store), if any. */
export type EgregoreBriefControlRequest = {
  purpose: string;
  instructions: string;
};

// Kernel (egregore) lane filler for the shared session brief — REAL fields
// from get_session_details only. Context numbers render solely when the meta
// reports them; the old requests×1600 estimate was invented telemetry and is
// gone (wire rule: unreported beats plausible).

export function useEgregoreSessionDetails(
  sessionId: string | null | undefined,
): {
  details: SessionDetailsResult | null;
  directory: string | null;
  meta: Record<string, unknown> | null;
} {
  const { activeSessionMeta, getSessionDetails } = useSessionChromePort();
  const sessionDirectory = sessionId
    ? `~/.local/share/egregore-lens/sessions/${sessionId}`
    : null;
  const fallbackMeta = activeSessionMeta
    ? ({ ...activeSessionMeta } as Record<string, unknown>)
    : null;
  const fallback: SessionDetailsResult | null = fallbackMeta
    ? {
        session_id: sessionId ?? null,
        directory: sessionDirectory,
        exists: false,
        meta: fallbackMeta,
      }
    : null;

  const [details, setDetails] = useState<SessionDetailsResult | null>(fallback);

  useEffect(() => {
    let cancelled = false;
    setDetails(fallback);
    getSessionDetails(sessionId)
      .then((loaded) => {
        if (cancelled) return;
        setDetails({
          ...loaded,
          meta:
            loaded.meta && Object.keys(loaded.meta).length > 0
              ? loaded.meta
              : fallbackMeta,
        });
      })
      .catch(() => {
        if (!cancelled) setDetails(fallback);
      });
    return () => {
      cancelled = true;
    };
    // Fallback meta refreshes with the session id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  const meta =
    details?.meta && Object.keys(details.meta).length > 0
      ? details.meta
      : fallbackMeta;
  return {
    details,
    directory: details?.directory ?? sessionDirectory,
    meta,
  };
}

export function buildEgregoreBriefContract({
  directory,
  meta,
  rawRequestCount,
  scaffolds = [],
  sessionId,
  tools = null,
  lanes = [],
  artifacts = null,
  systemControl = null,
  controlRequest = null,
}: {
  directory: string | null;
  meta: Record<string, unknown> | null;
  rawRequestCount: number | null | undefined;
  /** Live scaffold-state records for THIS session (real data, never stubs). */
  scaffolds?: readonly ScaffoldStateRecord[];
  sessionId: string | null | undefined;
  /** Live tool registry via sessions.list_session_tools; null = not loaded. */
  tools?: readonly SessionToolInfo[] | null;
  /** Live agent lanes (main + auxiliaries) from the session.agent.lane facts. */
  lanes?: readonly AgentLaneEntry[];
  /** Artifact feed via sessions.list_session_artifacts; null = not loaded. */
  artifacts?: EgregoreBriefArtifacts | null;
  /** Live system_control surface; null = none (fold hidden). */
  systemControl?: EgregoreBriefSystemControl | null;
  /** Pending control request for THIS session; null = none. */
  controlRequest?: EgregoreBriefControlRequest | null;
}): SessionBriefContract {
  const currentCycle = numberFromMeta(meta, "current_cycle", "cycle");
  // Every hero field is REAL or ABSENT — never a plausible literal. The old
  // `?? "default"` / `?? "Lens"` / `?? "current"` fallbacks rendered fiction
  // for fresh sessions (Owner caught it live).
  // Session meta records the provider as "<runtime>:<model>" (e.g.
  // "opencode-go:deepseek-v4-flash"); the model segment is the hero value and
  // the runtime prefix lands in the Details Profile card.
  const provider = stringFromSessionMeta(meta, "provider");
  const providerRuntime =
    provider && provider.includes(":") ? provider.split(":", 1)[0]! : null;
  const model =
    stringFromSessionMeta(meta, "model") ??
    stringFromSessionMeta(meta, "provider_model") ??
    (provider
      ? provider.includes(":")
        ? provider.slice(provider.indexOf(":") + 1)
        : provider
      : "—");
  // last_total_tokens is the most recent provider call's total — the closest
  // real measure of the live context window occupancy the meta records.
  const used = numberFromMeta(
    meta,
    "context_tokens",
    "current_context_tokens",
    "last_total_tokens",
  );
  const max = numberFromMeta(meta, "context_window", "max_context_tokens");
  const total = numberFromMeta(meta, "total_tokens", "cumulative_tokens");
  const requests = numberFromMeta(
    meta,
    "outbound_ai_request_count",
    "provider_request_count",
  );
  const sessionTitle =
    stringFromSessionMeta(meta, "title") ??
    stringFromSessionMeta(meta, "name") ??
    "Egregore session";
  const visibleMetaRows = meta
    ? Object.entries(meta)
        .filter(([key]) => !isHiddenSessionDetailMetaKey(key))
        .sort(([left], [right]) => left.localeCompare(right))
        .slice(0, 18)
    : [];
  const scaffoldItems: SessionBriefScaffold[] = scaffolds.map((record) => ({
    key: record.scaffoldKey,
    tag: [record.scaffoldKey, record.status, record.appspace]
      .filter(Boolean)
      .join(" · "),
    on: record.status !== "error",
    config: [
      { label: "Status", value: record.status },
      ...(record.appspace
        ? [{ label: "Appspace", value: record.appspace, mono: true }]
        : []),
      ...(record.revision != null
        ? [{ label: "Revision", value: record.revision }]
        : []),
      ...(record.error ? [{ label: "Error", value: record.error }] : []),
    ],
    // Per-scaffold tool attribution rides list_session_tools (source = the
    // scaffold key); token_usage() isn't surfaced to the frontend yet.
    tools: (tools ?? [])
      .filter((tool) => tool.source === record.scaffoldKey)
      .map((tool) => ({ name: tool.name, description: tool.description })),
    ...(record.updatedAt != null
      ? {
          liveState: [
            {
              label: "Updated",
              value: new Date(record.updatedAt).toLocaleTimeString(),
            },
          ],
        }
      : {}),
  }));
  // The session meta records the mounted scaffold KEYS even when no live
  // state row has arrived yet — surface those as quiet (config-only) entries.
  const liveScaffoldKeys = new Set(scaffoldItems.map((item) => item.key));
  for (const key of stringListFromMeta(meta, "scaffolds")) {
    if (liveScaffoldKeys.has(key)) continue;
    scaffoldItems.push({
      key,
      tag: `${key} · mounted`,
      config: [{ label: "Status", value: "mounted" }],
      tools: (tools ?? [])
        .filter((tool) => tool.source === key)
        .map((tool) => ({ name: tool.name, description: tool.description })),
    });
  }
  const createdAt = numberFromMeta(meta, "created_at");
  const details: SessionBriefDetailCard[] = [
    {
      id: "profile",
      title: "Profile",
      tag: sessionId ? "egregore session" : "no session",
      rows: [
        {
          label: "Session",
          value: sessionId ?? "No active session",
          mono: true,
        },
        ...(providerRuntime
          ? [{ label: "Provider", value: providerRuntime, mono: true }]
          : []),
        { label: "Model", value: model, mono: true },
        { label: "Cycle", value: currentCycle ?? "—" },
        ...(createdAt != null
          ? [{ label: "Started", value: new Date(createdAt).toLocaleString() }]
          : []),
        { label: "Stored at", value: directory ?? "—", mono: true },
      ],
      actions: sessionId
        ? [
            {
              label: "Copy session id",
              run: () => void copyTextToClipboard(sessionId),
            },
          ]
        : undefined,
    },
  ];

  // Parameters — the agent_settings the session was minted with (the CURRENT
  // effective AgentProfile knobs aren't surfaced by the backend yet; render
  // only what the meta really records, nothing invented).
  const agentSettings = recordFromMeta(meta, "agent_settings");
  const parameterRows = Object.entries(agentSettings ?? {})
    .filter(([key]) => key !== "auxiliaries")
    .map(([key, value]) => ({
      label: key,
      value: formatSessionMetaValue(value),
      mono: true,
    }));
  if (parameterRows.length > 0) {
    details.push({
      id: "parameters",
      title: "Parameters",
      tag: "agent settings",
      rows: parameterRows,
    });
  }

  // Auxiliaries — declared map from agent_settings.auxiliaries plus the LIVE
  // lane rows the session.agent.lane facts reported (main lane excluded).
  const declaredAuxiliaries = recordFromMeta(agentSettings, "auxiliaries");
  const auxLanes = lanes.filter((lane) => !lane.isMain);
  if (declaredAuxiliaries && Object.keys(declaredAuxiliaries).length > 0) {
    const laneByAgent = new Map(auxLanes.map((lane) => [lane.agentId, lane]));
    details.push({
      id: "auxiliaries",
      title: "Auxiliaries",
      tag: auxLanes.length > 0 ? `${auxLanes.length} lane(s) live` : "declared",
      rows: [
        ...Object.entries(declaredAuxiliaries).map(([kind, ref]) => ({
          label: kind,
          value: formatSessionMetaValue(ref),
          mono: true,
        })),
        ...auxLanes.map((lane) => ({
          label: laneByAgent.get(lane.agentId)?.role || "lane",
          value: `${lane.agentId} · ${lane.status}`,
          mono: true,
        })),
      ],
    });
  }

  details.push({
    id: "runtime",
    title: "Runtime",
    tag: "live",
    rows: [
      { label: "Provider calls", value: requests ?? 0 },
      { label: "Raw rows", value: rawRequestCount ?? "—" },
      {
        label: "Raw log",
        value:
          stringFromSessionMeta(meta, "raw_requests_path") ??
          stringFromSessionMeta(meta, "provider_requests_path") ??
          "—",
        mono: true,
      },
    ],
  });

  if (visibleMetaRows.length > 0) {
    details.push({
      id: "meta",
      title: "Metadata",
      tag: "session meta",
      rows: visibleMetaRows.map(([key, value]) => ({
        label: key,
        value: formatSessionMetaValue(value),
        mono: typeof value === "string" && value.includes("/"),
      })),
    });
  }

  // "running" comes ONLY from a reported running flag — a session that once
  // recorded a cycle is not "running" forever (cycle count lives in Details).
  const running =
    booleanFromMeta(meta, "is_running", "running", "in_flight") === true;
  return {
    hero: {
      name: sessionTitle,
      avatar: { kind: "profile-glyph", seed: sessionTitle },
      status: {
        state: running ? "running" : "idle",
        label: running ? "running" : "idle",
      },
      model: { id: model },
      project: stringFromSessionMeta(meta, "project") ?? undefined,
      worktree:
        stringFromSessionMeta(meta, "worktree") ??
        stringFromSessionMeta(meta, "cwd") ??
        undefined,
      provenance: {
        id: "egregore",
        logo: { kind: "image", src: "/white-sigil.svg", alt: "egregore" },
        title: "Egregore",
      },
    },
    // Honest strip: numbers only when the session meta reports them. `used`
    // stands alone when the window max is unknown (the meter stays empty and
    // the strip shows the raw figure).
    context: {
      ...(used != null ? { used } : {}),
      ...(max != null ? { max } : {}),
      ...(total != null ? { total } : {}),
    },
    drilldown: buildDrilldown(artifacts),
    tasks: {
      // Auxiliary lanes ARE the session's other agents — the lane facts feed
      // is the real subagent registry projection available today.
      subagents: auxLanes.map(laneTaskRow),
      background: [],
    },
    session: buildSessionSections({
      tools,
      scaffoldItems,
      systemControl,
      controlRequest,
    }),
    details,
  };
}

function briefArtifact(
  artifact: SessionArtifactInfo,
  open: (path: string) => void,
  recency: SessionBriefArtifact["recency"],
): SessionBriefArtifact {
  return {
    id: artifact.id,
    name: artifact.name,
    kind: artifact.kind,
    recency,
    ...(artifact.created_at_ms != null
      ? { createdAt: artifact.created_at_ms }
      : {}),
    ...(artifact.turn != null ? { turn: artifact.turn } : {}),
    ...(artifact.sub ? { sub: artifact.sub } : {}),
    actions: {
      primary: "open",
      revealPath: artifact.path,
      open: () => open(artifact.path),
    },
  };
}

export function buildDrilldown(
  artifacts: EgregoreBriefArtifacts | null,
): SessionBriefContract["drilldown"] {
  // HMR and plugin IPC can briefly retain an older payload shape. Artifact
  // projection failure must empty this optional tray, never crash its region.
  const groups: readonly SessionArtifactGroup[] = Array.isArray(
    artifacts?.groups,
  )
    ? artifacts.groups
    : [];
  if (!artifacts || groups.length === 0) {
    return {
      latest: [],
      history: { initial: [], total: 0 },
      search:
        artifacts && typeof artifacts.search === "function"
          ? artifacts.search
          : async () => [],
    };
  }
  const [head, ...rest] = groups;
  const latest = head!.artifacts.map((artifact) =>
    briefArtifact(artifact, artifacts.open, "latest"),
  );
  const latestAt = head!.artifacts
    .map((artifact) => artifact.created_at_ms)
    .filter((value): value is number => typeof value === "number")
    .reduce<number | undefined>(
      (max, value) => (max == null || value > max ? value : max),
      undefined,
    );
  return {
    ...(latestAt != null ? { latestAt } : {}),
    latest,
    history: {
      initial: rest.map((group) => ({
        id: group.id,
        label: group.label,
        artifacts: group.artifacts.map((artifact) =>
          briefArtifact(artifact, artifacts.open, "earlier"),
        ),
      })),
      total: artifacts.total,
    },
    search: artifacts.search,
  };
}

function laneTaskRow(lane: AgentLaneEntry): SessionBriefTaskRow {
  return {
    id: lane.agentId,
    label: lane.agentId,
    detail: lane.role,
    live: lane.status === "running",
    startedAt: lane.updatedAt,
    open: () => {
      // The rail owns lane navigation; the brief row is informational until a
      // dedicated open-lane gesture lands.
    },
  };
}

function buildSessionSections({
  tools,
  scaffoldItems,
  systemControl,
  controlRequest,
}: {
  tools: readonly SessionToolInfo[] | null;
  scaffoldItems: readonly SessionBriefScaffold[];
  systemControl: EgregoreBriefSystemControl | null;
  controlRequest: EgregoreBriefControlRequest | null;
}): SessionBriefSection[] {
  return [
    {
      kind: "chips",
      id: "tools",
      label: "Tools available",
      // Every tool the live registry reports is callable right now → on.
      items: (tools ?? []).map((tool) => ({ name: tool.name, on: true })),
    },
    // System control renders only when a live scaffold reports its surface —
    // presence is contract data, never lane hardcoding.
    ...(systemControl
      ? [
          {
            kind: "system-control" as const,
            id: "system-control",
            label: "System control",
            ops: systemControl.ops,
            granted: systemControl.granted,
            ...(controlRequest
              ? {
                  activeRequest: {
                    label: controlRequest.purpose,
                    detail: controlRequest.instructions,
                  },
                }
              : {}),
          },
        ]
      : []),
    ...(scaffoldItems.length > 0
      ? [
          {
            kind: "scaffolds" as const,
            id: "scaffolds",
            label: "Scaffolds",
            items: scaffoldItems,
          },
        ]
      : []),
  ];
}

function booleanFromMeta(
  meta: Record<string, unknown> | null,
  ...keys: string[]
): boolean | null {
  for (const key of keys) {
    const value = meta?.[key];
    if (typeof value === "boolean") return value;
  }
  return null;
}

function numberFromMeta(
  meta: Record<string, unknown> | null,
  ...keys: string[]
): number | null {
  for (const key of keys) {
    const value = meta?.[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function recordFromMeta(
  meta: Record<string, unknown> | null,
  key: string,
): Record<string, unknown> | null {
  const value = meta?.[key];
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringListFromMeta(
  meta: Record<string, unknown> | null,
  key: string,
): string[] {
  const value = meta?.[key];
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
}

function formatSessionMetaValue(value: unknown): string {
  if (value == null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  document.execCommand("copy");
  textarea.remove();
}

function stringFromSessionMeta(
  meta: Record<string, unknown> | null,
  key: string,
): string | null {
  const value = meta?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function isHiddenSessionDetailMetaKey(key: string): boolean {
  const normalized = key.toLowerCase();
  return (
    normalized === "instructions" ||
    normalized.endsWith("_instructions") ||
    normalized === "profile_snapshot" ||
    normalized === "profiles_snapshot"
  );
}
