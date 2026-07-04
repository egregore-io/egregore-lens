import type { AuxLaneState } from "@/ports/chat/ChatPort";
import type { ContextSnapshot } from "@/lib/types";
import type { ChatContract } from "./types";

export type FooterStatusPlacement = "below-composer" | "status-dock" | "hidden";

export type FooterLifecycleTone = "danger" | "warn" | "busy" | "ready" | "idle";

export type FooterStatusOrderItem =
  | "lifecycle"
  | "overseer"
  | "pager"
  | "workspace-summary"
  | "token-meter";

export type FooterStatusContract = {
  branch: "chat";
  placement: FooterStatusPlacement;
  order: FooterStatusOrderItem[];
  lifecycle: {
    label: "Error" | "Stalled" | "Processing" | "Ready" | "Booting…";
    tone: FooterLifecycleTone;
    indicator: "spinner" | "dot";
    title: string;
  };
  overseer: null | {
    state: "error" | "active" | "idle";
    label: string;
    title: string;
  };
  pager: null | {
    state: "active" | "idle";
    label: "Pager";
    count: number | null;
    title: string;
    action: { kind: "activate-pane"; paneId: "aux_lane"; slot: "right" };
  };
  workspaceSummary: {
    text: string;
    title: string;
    profileName: string;
    provider: string;
    scaffoldNames: string[];
  };
  tokenMeter: {
    mode: "current" | "total";
    label: string;
    currentTokens: number | null;
    lifetimeTokens: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    scaffoldTokens: number;
    fallback: "none" | "current-uses-lifetime" | "unknown";
    title: string;
    nextMode: "current" | "total";
  };
};

export type BuildFooterStatusContractInput = {
  chat: ChatContract;
  emptyDraft: boolean;
  stalled: boolean;
  tokenMode: "current" | "total";
};

const FOOTER_STATUS_ORDER: FooterStatusOrderItem[] = [
  "lifecycle",
  "overseer",
  "pager",
  "workspace-summary",
  "token-meter",
];

export function buildFooterStatusContract({
  chat,
  emptyDraft,
  stalled,
  tokenMode,
}: BuildFooterStatusContractInput): FooterStatusContract {
  const lifecycle = chat.core.lifecycle;
  const profile = chat.addOns.profile.available
    ? chat.addOns.profile.activeProfile
    : null;
  const activeModel = chat.addOns.profile.available
    ? chat.addOns.profile.activeModel
    : null;
  const contextSnapshot = chat.addOns.context.available
    ? chat.addOns.context.snapshot
    : chat.core.transcript.snapshot;
  const auxLaneState = chat.addOns.auxiliaries.available
    ? chat.addOns.auxiliaries.auxLaneState
    : {};
  const overseerStatus = chat.addOns.auxiliaries.available
    ? chat.addOns.auxiliaries.overseerStatus
    : null;

  const activeSessionMeta = lifecycle.activeSessionMeta;
  const sessionInputTokens = activeSessionMeta?.total_input_tokens ?? null;
  const sessionOutputTokens = activeSessionMeta?.total_output_tokens ?? null;
  const sessionTotalTokens =
    activeSessionMeta?.total_tokens ??
    sumIfKnown(sessionInputTokens, sessionOutputTokens);
  const snapshotCurrentTokens = contextSnapshot?.usage?.loaded ?? null;
  const lifetimeTokens = sessionTotalTokens ?? contextSnapshot?.usage?.total ?? null;
  const currentTokens = snapshotCurrentTokens ?? lifetimeTokens;
  const scaffoldTokens = sumScaffoldTokens(contextSnapshot);
  const currentUsesLifetimeFallback =
    snapshotCurrentTokens == null && lifetimeTokens != null;

  const profileName =
    profile?.bundle.name ?? activeSessionMeta?.profile_name ?? "profile";
  const provider =
    activeModel?.provider ?? activeSessionMeta?.provider ?? profile?.bundle.provider ?? "provider";
  const scaffoldNames = (profile?.bundle.scaffolds ?? [])
    .map((type) => scaffoldDisplayName(type))
    .filter(Boolean)
    .slice(0, 4);
  const workspaceText =
    scaffoldNames.length > 0
      ? `${profileName} · ${provider} · ${scaffoldNames.join(" / ")}`
      : `${profileName} · ${provider}`;

  const overseerEnabled = isOverseerEnabled(profile?.bundle.agent_settings);
  const visibleOverseerStatus =
    overseerStatus ??
    (overseerEnabled
      ? {
          active: false,
          detail: "Enabled for this chat profile; waiting for wake cadence.",
          error: null,
          label: "Overseer idle",
          taskId: null,
        }
      : null);

  const contextPagerEnabled = isContextPagerEnabled(profile?.bundle.agent_settings);
  const auxLaneCount = Object.keys(auxLaneState).length;

  return {
    branch: "chat",
    placement: emptyDraft ? "status-dock" : "below-composer",
    order: [...FOOTER_STATUS_ORDER],
    lifecycle: buildLifecycleStatus({
      bootError: lifecycle.bootError,
      inFlight: lifecycle.inFlight,
      ready: lifecycle.ready,
      stalled,
    }),
    overseer: visibleOverseerStatus
      ? {
          state: visibleOverseerStatus.error
            ? "error"
            : visibleOverseerStatus.active
            ? "active"
            : "idle",
          label: visibleOverseerStatus.label,
          title: [
            visibleOverseerStatus.label,
            visibleOverseerStatus.detail,
            visibleOverseerStatus.taskId ? `task ${visibleOverseerStatus.taskId}` : null,
          ]
            .filter(Boolean)
            .join("\n"),
        }
      : null,
    pager:
      contextPagerEnabled || auxLaneCount > 0
        ? {
            state: auxLaneActivity(auxLaneState),
            label: "Pager",
            count: auxLaneWakeCount(auxLaneState) || null,
            title: auxLaneTitle(auxLaneState, contextPagerEnabled),
            action: { kind: "activate-pane", paneId: "aux_lane", slot: "right" },
          }
        : null,
    workspaceSummary: {
      profileName,
      provider,
      scaffoldNames,
      text: workspaceText,
      title: workspaceText,
    },
    tokenMeter: {
      mode: tokenMode,
      label: formatTokenLabel(tokenMode, {
        currentTokens,
        inputTokens: sessionInputTokens,
        outputTokens: sessionOutputTokens,
      }),
      currentTokens,
      lifetimeTokens,
      inputTokens: sessionInputTokens,
      outputTokens: sessionOutputTokens,
      scaffoldTokens,
      fallback:
        currentUsesLifetimeFallback
          ? "current-uses-lifetime"
          : currentTokens == null && lifetimeTokens == null
          ? "unknown"
          : "none",
      title:
        currentTokens == null && lifetimeTokens == null
          ? "No token estimate loaded yet"
          : `Showing ${
              tokenMode === "current" && currentUsesLifetimeFallback
                ? "lifetime session fallback"
                : tokenMode === "current"
                ? "current context"
                : "lifetime session"
            } tokens\nLifetime total: ${formatTokenTitle(lifetimeTokens)} tokens\nInput: ${formatTokenTitle(sessionInputTokens)} tokens\nOutput: ${formatTokenTitle(sessionOutputTokens)} tokens\nCurrent context: ${formatCurrentContextTokenTitle(
              snapshotCurrentTokens,
              lifetimeTokens,
            )}\nScaffold render estimate: ${scaffoldTokens.toLocaleString()} tokens`,
      nextMode: tokenMode === "current" ? "total" : "current",
    },
  };
}

function buildLifecycleStatus({
  bootError,
  inFlight,
  ready,
  stalled,
}: {
  bootError: string | null;
  inFlight: boolean;
  ready: boolean;
  stalled: boolean;
}): FooterStatusContract["lifecycle"] {
  if (bootError) {
    return { label: "Error", tone: "danger", indicator: "dot", title: bootError };
  }
  if (stalled) {
    return { label: "Stalled", tone: "warn", indicator: "dot", title: "Stalled" };
  }
  if (inFlight) {
    return {
      label: "Processing",
      tone: "busy",
      indicator: "spinner",
      title: "Processing",
    };
  }
  if (ready) {
    return { label: "Ready", tone: "ready", indicator: "dot", title: "Ready" };
  }
  return { label: "Booting…", tone: "idle", indicator: "dot", title: "Booting…" };
}

function auxLaneActivity(
  lanes: Record<string, Pick<AuxLaneState, "status">>,
): "active" | "idle" {
  return Object.values(lanes).some(
    (lane) => lane.status === "queued" || lane.status === "running",
  )
    ? "active"
    : "idle";
}

function auxLaneWakeCount(
  lanes: Record<string, { turns: { turnId?: string | null; id: string }[] }>,
): number {
  let count = 0;
  for (const lane of Object.values(lanes)) {
    count += new Set(lane.turns.map((turn) => turn.turnId ?? turn.id)).size;
  }
  return count;
}

function auxLaneTitle(
  lanes: Record<string, Pick<AuxLaneState, "laneId" | "status">>,
  enabledByProfile: boolean,
): string {
  const entries = Object.values(lanes);
  if (entries.length === 0) {
    return enabledByProfile
      ? "Pager auxiliary enabled for this profile; no wakes yet. Open the lane surface."
      : "Open auxiliary lane";
  }
  const summary = entries
    .map((lane) => `${lane.laneId}: ${lane.status}`)
    .join("\n");
  return `Open auxiliary lane\n${summary}`;
}

function isOverseerEnabled(settings: Record<string, unknown> | undefined): boolean {
  return Boolean(auxiliaryRefs(settings).overseer);
}

function isContextPagerEnabled(settings: Record<string, unknown> | undefined): boolean {
  return Boolean(auxiliaryRefs(settings).pager);
}

function auxiliaryRefs(settings: Record<string, unknown> | undefined): Record<string, string> {
  const auxiliaries = settings?.auxiliaries;
  if (Array.isArray(auxiliaries)) {
    return Object.fromEntries(
      auxiliaries
        .filter((item): item is string => typeof item === "string" && item.length > 0)
        .map((item) => [item, item]),
    );
  }
  if (!auxiliaries || typeof auxiliaries !== "object") return {};
  return Object.fromEntries(
    Object.entries(auxiliaries as Record<string, unknown>).filter(
      ([, item]) => typeof item === "string" && item,
    ),
  ) as Record<string, string>;
}

function sumScaffoldTokens(snapshot: ContextSnapshot | null | undefined): number {
  return (snapshot?.scaffolds ?? []).reduce((total, scaffold) => {
    const tokens = scaffold.state?.tokens;
    return total + (typeof tokens === "number" && Number.isFinite(tokens) ? tokens : 0);
  }, 0);
}

function scaffoldDisplayName(type: string): string {
  return type
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^./, (first) => first.toUpperCase());
}

function formatTokenLabel(
  mode: "current" | "total",
  tokens: {
    currentTokens: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
  },
): string {
  if (mode === "total") {
    return `tokens ${formatOptionalTokens(tokens.inputTokens)} / ${formatOptionalTokens(tokens.outputTokens)}`;
  }
  return `tokens ${tokens.currentTokens != null ? formatTokens(tokens.currentTokens) : "—"}`;
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(2)}k`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

function formatOptionalTokens(n: number | null): string {
  return n == null ? "—" : formatTokens(n);
}

function formatTokenTitle(n: number | null): string {
  return n == null ? "unknown" : n.toLocaleString();
}

function formatCurrentContextTokenTitle(
  currentTokens: number | null,
  lifetimeFallback: number | null,
): string {
  if (currentTokens != null) return `${formatTokenTitle(currentTokens)} tokens`;
  if (lifetimeFallback != null) {
    return `not loaded; showing lifetime session total (${formatTokenTitle(lifetimeFallback)} tokens)`;
  }
  return "unknown tokens";
}

function sumIfKnown(a: number | null, b: number | null): number | null {
  if (a == null && b == null) return null;
  return (a ?? 0) + (b ?? 0);
}
