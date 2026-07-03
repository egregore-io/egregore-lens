import { useLayoutEffect, useRef, useState } from "react";
import { PanelSurface } from "@/ui/design/patterns";
import { Button } from "@/ui/design/primitives";
import { useChatPort } from "@/stores/session/sessions";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { LensChatHistory, chatPortToContract } from "./lens-copilot";
import { useTurnStalled } from "@/stores/session/sessions/runtime/turnStallStore";
import { ChatStatusPill, computeChatStatus } from "./ChatStatusPill";
import { useConciergeWikiMarkdown } from "./conciergeWikiLinks";
import { Composer } from "./composer/Composer";
import { ArrowDown, ArrowUp, Bot, Eye, Loader2 } from "lucide-react";
import { recordPerfTrace } from "@/ui/dev/perfTrace";
import { LENS_HEADER_HEIGHT_VAR } from "@/ui/workbench/contracts";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { scaffoldDisplayName, visibleScaffoldNames } from "./scaffoldNames";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import "./chat-shell.css";
import {
  DEFAULT_CHAT_WATERMARK_PLACEMENT,
  placementToCssVars,
} from "./chatWatermarkPlacement";

// Title-bar / utility chrome lives at the Shell level (AppHeader). The
// chat surface itself is just the transcript scroll + composer + bottom
// status strip.

export function ChatSurface({
  active = true,
  pane,
  paneId,
}: Partial<PaneContributionRenderProps> = {}) {
  const chat = useChatPort();
  const {
    activeSessionMeta,
    chatHydrationStatus,
    overseerStatus,
    readonlyBranchView,
  } = chat;
  const navigation = useNavigation();
  const conciergeWikiMarkdown = useConciergeWikiMarkdown(
    isConciergeSession(activeSessionMeta) ? activeSessionMeta?.project_id : null,
  );
  const bottomChromeRef = useRef<HTMLDivElement>(null);
  const paneSessionId = pane?.sessionId ?? chat.sessionId;
  // A draft is defined by having NO backend session yet. Once a session id
  // exists, the chat pane is real runtime material and the background sigil
  // gets out of the way.
  const isEmptyDraft = paneSessionId == null && !readonlyBranchView;
  const showWatermark = isEmptyDraft;
  const [topOcclusionPx, setTopOcclusionPx] = useState(48);
  const [bottomOcclusionPx, setBottomOcclusionPx] = useState(148);

  // Hydration sync: when a split-pane surface is bound to a specific session,
  // sync the chat store to that session. This is NOT a user navigation — do NOT
  // call navigation.to here (that would record a spurious history entry on every
  // pane mount). navigation.reconcile() aligns the history head with the derived
  // view state after the sync; recordTx dedupes equal refs so it is safe to call.
  const chatRef = useRef(chat);
  chatRef.current = chat;
  const navigationRef = useRef(navigation);
  navigationRef.current = navigation;
  useLayoutEffect(() => {
    const current = chatRef.current;
    if (!active || !pane?.sessionId || current.sessionId === pane.sessionId) return;
    void current.selectSession(pane.sessionId);
    navigationRef.current.reconcile();
  }, [active, pane?.sessionId]);

  useLayoutEffect(() => {
    const update = () => {
      const styles = getComputedStyle(document.documentElement);
      const next = readCssPx(styles, LENS_HEADER_HEIGHT_VAR, 48);
      setTopOcclusionPx((previous) => {
        if (Math.abs(previous - next) < 1) return previous;
        recordPerfTrace("chatSurface.topOcclusionChange", Math.abs(next - previous), {
          from: previous,
          to: next,
        });
        return next;
      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(document.documentElement);
    window.addEventListener("lens:appearance-changed", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("lens:appearance-changed", update);
    };
  }, []);

  useLayoutEffect(() => {
    const node = bottomChromeRef.current;
    if (!node) return;
    const update = () => {
      const rect = node.getBoundingClientRect();
      setBottomOcclusionPx((previous) => {
        const next = Math.ceil(rect.height);
        if (Math.abs(previous - next) < 1) return previous;
        recordPerfTrace("chatSurface.bottomOcclusionChange", Math.abs(next - previous), {
          from: previous,
          to: next,
        });
        return next;
      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // Session-store plan Phase 4: bind the AG-UI chat to THIS pane's session, not the
  // global current session. Panes already carry their own sessionId (the workbench opens
  // a session into a pane); the global is just the active-pane mirror. Per-pane binding
  // means focusing another pane can't swap a running turn out from under this one
  // (the "stops on click-out" bug). Falls back to the global for single-pane / no-pane.
  const lensChatContract = chatPortToContract(chat, {
    chatId: paneId ?? paneSessionId ?? "chat",
    scope: "primary",
    surfaceId: paneId,
  });
  // The global ChatPort may still point at another session until this pane's
  // selectSession catches up. Gate BOTH the transcript and the composer on the
  // port being bound to this pane, so a pane can never render — or send into —
  // another pane's session during a switch race.
  const sessionBound =
    paneSessionId == null || chat.sessionId === paneSessionId;

  // Header occlusion follows the workbench chrome contract; surrounding pane
  // chrome remains owned by the generic workbench layout.
  return (
    <PanelSurface
      className="lens-chat-shell-root u-relative"
      data-chat-empty={isEmptyDraft ? "true" : undefined}
      style={placementToCssVars(DEFAULT_CHAT_WATERMARK_PLACEMENT)}
    >
      {overseerStatus?.active || readonlyBranchView ? (
        <div
          aria-hidden="true"
          className="lens-chat-shell-overseer-ring u-absolute u-inset-0"
        />
      ) : null}
      {showWatermark ? (
        <div
          aria-hidden="true"
          className="lens-chat-shell-watermark"
        />
      ) : null}
      {sessionBound ? (
        <LensChatHistory
          assistantMarkdownComponents={
            conciergeWikiMarkdown.assistantMarkdownComponents
          }
          assistantMarkdownTransform={
            conciergeWikiMarkdown.assistantMarkdownTransform
          }
          bottomOcclusionPx={bottomOcclusionPx}
          className="lens-chat-shell-history"
          contract={lensChatContract}
          showComposer={false}
          surfaceId={paneId}
          topOcclusionPx={topOcclusionPx}
        />
      ) : (
        <div
          className="lens-chat-shell-history"
          data-lens-chat-binding
          aria-busy="true"
        />
      )}
      {chatHydrationStatus === "pact" && !isEmptyDraft ? (
        <div className="lens-chat-shell-hydration-layer">
          <div className="lens-chat-shell-hydration-pill u-row u-gap-2">
            <Loader2 className="lens-chat-shell-hydration-spinner" />
            <span>Hydrating from PACT</span>
          </div>
        </div>
      ) : null}
      {isEmptyDraft ? (
        <EmptyDraftHeading chat={chat} />
      ) : null}
      <div
        aria-hidden="true"
        className="lens-chat-top-occlusion lens-chat-shell-occlusion-top u-absolute"
        style={{ height: topOcclusionPx, right: "var(--lens-scrollbar-gutter)" }}
      />
      <div
        aria-hidden="true"
        className="lens-chat-bottom-occlusion lens-chat-shell-occlusion-bottom u-absolute"
        style={{ height: bottomOcclusionPx, right: "var(--lens-scrollbar-gutter)" }}
      />
      <div
        ref={bottomChromeRef}
        className="lens-chat-shell-bottom-chrome u-absolute"
      >
        <div className="lens-chat-shell-bottom-chrome-inner">
          {readonlyBranchView ? (
            <div className="lens-chat-shell-readonly-banner u-row u-gap-3">
              <Eye className="lens-chat-shell-readonly-icon u-shrink-0" />
              <span className="lens-chat-shell-readonly-text u-min-w-0 u-flex-1 u-truncate">
                Viewing {readonlyBranchView.auxiliaryKind || "auxiliary"} branch
                (read-only)
              </span>
              <Button
                type="button"
                size="xs"
                variant="secondary"
                onClick={() =>
                  navigation.to({
                    kind: "session",
                    sessionId: readonlyBranchView.parentSessionId,
                  })
                }
              >
                Back to main session
              </Button>
            </div>
          ) : sessionBound ? (
            <Composer />
          ) : null}
          {!isEmptyDraft ? <BottomStatusBar /> : null}
        </div>
      </div>
      {/* In the empty draft the composer is centered, so the status strip is
          docked to the pane bottom on its own instead of riding along. */}
      {isEmptyDraft ? (
        <div className="lens-chat-shell-status-dock">
          <BottomStatusBar />
        </div>
      ) : null}
    </PanelSurface>
  );
}

// ---------------------------------------------------------------------------
// Empty-draft centered hero block
// ---------------------------------------------------------------------------

function EmptyDraftHeading({ chat }: { chat: ReturnType<typeof useChatPort> }) {
  const { activeProfile, snapshot } = chat;
  const scaffoldTypes =
    snapshot?.scaffolds?.map((scaffold) => scaffold.type) ??
    activeProfile?.bundle.scaffolds ??
    [];
  const mounted = visibleScaffoldNames(scaffoldTypes);
  const subtitle =
    mounted.length > 0
      ? `Mounted on this session: ${mounted.join(", ")}.`
      : null;
  return (
    <div className="lens-chat-shell-empty-hero u-absolute">
      <div className="lens-chat-shell-empty-hero-inner">
        <div className="lens-chat-shell-empty-heading-row">
          <h2 className="lens-chat-shell-empty-wordmark-heading">
            <span
              aria-label="Egregore"
              className="lens-chat-shell-empty-wordmark-shell"
              role="img"
            />
          </h2>
        </div>
        {subtitle ? (
          <p className="lens-chat-shell-empty-sub">{subtitle}</p>
        ) : null}
      </div>
    </div>
  );
}

function isConciergeSession(
  session: { terminal_chat_kind?: string | null; terminal_chat_role?: string | null; profile_id?: string | null } | null | undefined,
): boolean {
  return (
    session?.terminal_chat_kind === "concierge" ||
    session?.terminal_chat_role === "concierge" ||
    Boolean(session?.profile_id?.startsWith("project-concierge:"))
  );
}

function readCssPx(
  styles: CSSStyleDeclaration,
  name: string,
  fallback: number,
): number {
  const value = Number.parseFloat(styles.getPropertyValue(name));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function BottomStatusBar() {
  const {
    activeModel,
    activeProfile,
    activeSessionMeta,
    auxLaneState,
    bootError,
    inFlight,
    overseerStatus,
    ready,
    sessionId,
    snapshot,
  } = useChatPort();
  const stalled = useTurnStalled(sessionId);
  const [tokenMode, setTokenMode] = useState<"current" | "total">("current");
  const snapshotCurrentTokens = snapshot?.usage?.loaded ?? null;
  const scaffoldTokens = sumScaffoldTokens(snapshot?.scaffolds);
  const sessionInputTokens = activeSessionMeta?.total_input_tokens ?? null;
  const sessionOutputTokens = activeSessionMeta?.total_output_tokens ?? null;
  const sessionTotalTokens =
    activeSessionMeta?.total_tokens ??
    sumIfKnown(sessionInputTokens, sessionOutputTokens);
  const lifetimeTokens = sessionTotalTokens ?? snapshot?.usage?.total ?? null;
  const currentTokens = snapshotCurrentTokens ?? lifetimeTokens;
  const currentTokensAreLifetimeFallback =
    snapshotCurrentTokens == null && lifetimeTokens != null;
  const profileName =
    activeProfile?.bundle.name ?? activeSessionMeta?.profile_name ?? "profile";
  const provider = activeModel?.provider ?? activeSessionMeta?.provider ?? "provider";
  const scaffoldTypes =
    snapshot?.scaffolds?.map((scaffold) => scaffold.type) ??
    activeProfile?.bundle.scaffolds ??
    [];
  const scaffoldNames = scaffoldTypes
    .map((type) => scaffoldDisplayName(type))
    .filter(Boolean)
    .slice(0, 4);
  const workspaceSummary =
    scaffoldNames.length > 0
      ? `${profileName} · ${provider} · ${scaffoldNames.join(" / ")}`
      : `${profileName} · ${provider}`;
  const { status, tone } = computeChatStatus({ bootError, stalled, inFlight, ready });
  const overseerEnabled = isOverseerEnabled(activeProfile?.bundle.agent_settings);
  const contextPagerEnabled = isContextPagerEnabled(activeProfile?.bundle.agent_settings);
  const auxLaneCount = Object.keys(auxLaneState).length;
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
  return (
    <div className="lens-bottom-status-bar lens-chat-shell-status-bar">
      <span className="u-row u-gap-2" title={bootError ?? status}>
        <ChatStatusPill status={status} tone={tone} inFlight={inFlight} stalled={stalled} />
        {visibleOverseerStatus ? (
          <span
            className="lens-chat-shell-overseer-badge u-center"
            data-state={
              visibleOverseerStatus.error
                ? "error"
                : visibleOverseerStatus.active
                ? "active"
                : "idle"
            }
            aria-label={visibleOverseerStatus.label}
            title={[
              visibleOverseerStatus.label,
              visibleOverseerStatus.detail,
              visibleOverseerStatus.taskId
                ? `task ${visibleOverseerStatus.taskId}`
                : null,
            ]
              .filter(Boolean)
              .join("\n")}
          >
            <Eye className="lens-chat-shell-icon-sm" />
          </span>
        ) : null}
        {contextPagerEnabled || auxLaneCount > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="lens-chat-shell-token-button lens-chat-shell-aux-chip"
            data-state={auxLaneActivity(auxLaneState)}
            onClick={() => requestPaneActivation("aux_lane", { slot: "right" })}
            title={auxLaneTitle(auxLaneState, contextPagerEnabled)}
          >
            <Bot className="lens-chat-shell-icon-sm" />
            Pager
            {auxLaneWakeCount(auxLaneState) > 0 ? (
              <span className="lens-chat-shell-aux-count">
                {auxLaneWakeCount(auxLaneState)}
              </span>
            ) : null}
          </Button>
        ) : null}
      </span>
      <span
        className="lens-chat-shell-status-summary"
        title={workspaceSummary}
      >
        {workspaceSummary}
      </span>
      <span className="lens-chat-shell-status-end u-row u-gap-2">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="lens-chat-shell-token-button"
          onClick={() =>
            setTokenMode((mode) => (mode === "current" ? "total" : "current"))
          }
          title={
            currentTokens == null && lifetimeTokens == null
              ? "No token estimate loaded yet"
              : `Showing ${
                  tokenMode === "current" && currentTokensAreLifetimeFallback
                    ? "lifetime session fallback"
                    : tokenMode === "current"
                    ? "current context"
                    : "lifetime session"
                } tokens\nLifetime total: ${formatTokenTitle(lifetimeTokens)} tokens\nInput: ${formatTokenTitle(sessionInputTokens)} tokens\nOutput: ${formatTokenTitle(sessionOutputTokens)} tokens\nCurrent context: ${formatCurrentContextTokenTitle(
                  snapshotCurrentTokens,
                  lifetimeTokens,
                )}\nScaffold render estimate: ${scaffoldTokens.toLocaleString()} tokens`
          }
        >
          {tokenMode === "total" ? (
            <>
              <span>tokens</span>
              <span>{formatOptionalTokens(sessionInputTokens)}</span>
              <ArrowUp className="lens-chat-shell-token-up" strokeWidth={2.2} />
              <span className="lens-chat-shell-token-divider">/</span>
              <span>{formatOptionalTokens(sessionOutputTokens)}</span>
              <ArrowDown className="lens-chat-shell-token-down" strokeWidth={2.2} />
            </>
          ) : (
            <>tokens {currentTokens != null ? formatTokens(currentTokens) : "—"}</>
          )}
        </Button>
      </span>
    </div>
  );
}

function auxLaneActivity(
  lanes: Record<string, { status: string }>,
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
  lanes: Record<string, { laneId: string; status: string }>,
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

function sumScaffoldTokens(
  scaffolds: { state?: Record<string, unknown> }[] | undefined,
): number {
  if (!scaffolds) return 0;
  return scaffolds.reduce((total, scaffold) => {
    const tokens = scaffold.state?.tokens;
    return total + (typeof tokens === "number" && Number.isFinite(tokens) ? tokens : 0);
  }, 0);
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
