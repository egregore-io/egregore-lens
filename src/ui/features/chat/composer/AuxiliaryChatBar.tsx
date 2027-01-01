import { Choices } from "@/ui/design/motion/Choices";
import { keepLookedAt, withoutLookedAt } from "@/lib/lookedAt";
import { BannerControl } from "../../notifications/PhoneBanner";
import { fileNameOf } from "@/files/paths";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MutableRefObject,
  ReactNode,
} from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  FileText,
  Forward,
  HelpCircle,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Send,
  Shield,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { humanErrorMessage } from "@/lib/humanErrors";
import { isImeComposing } from "@/ui/design/utils/composerKeys";
import { formatDuration } from "@/ui/design/utils/duration";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { Button, IconButton, Identicon, Input, Spinner } from "@/ui/design/primitives";
import { createPortal } from "react-dom";
import { ConfirmDialog } from "@/ui/design/patterns/frames";
import type { AgentHealthAlert } from "@/ports/attention";
import { useAgentHealthAlerts } from "@/stores/attention";
import type { FileBlock, FileManagerState, ToolCallChip } from "@/lib/types";
import { useChatPort } from "@/stores/session/sessions";
import type {
  ControlRequestContract,
  ControlRequestFormField,
  ControlRequestSettledNotice,
} from "@/ui/workbench/contracts";
import { RetryConfirmation } from "../RetryConfirmation";
import { useChatContract } from "../chatContractContext";
import { useScaffoldPort } from "@/stores/ai/scaffolds";
import { fireUserAction, runUserAction } from "@/stores/userActions";
import type { PendingMessage } from "@/ports";
import {
  respondToControlRequest,
  useControlRequests,
  type ControlRequestEntry,
} from "@/stores/controlRequests/controlRequests";
import { useLensRuntime } from "@/runtime";
import {
  buildSessionSettledNotice,
  controlActionFormat,
  controlRequestDetail,
  controlRequestKicker,
  controlRequestTitle,
  normalizeControlRequestDetails,
  selectVisibleControlRequestsForSession,
  userMayAnswerControlRequest,
} from "../controlRequestFormat";
import {
  AuxActionCardFrame,
  AuxActionCardPager,
  type AuxActionCardPressInput,
} from "./AuxActionCardFrame";
import { AuxNoticeStrip, type AuxNoticeStripTone } from "./AuxNoticeStrip";
import {
  ChatItemReplyTray,
  ChatQuoteTray,
  ChatReplyChip,
} from "../quotes/ChatQuoteCards";
import { parseReplyMessage } from "../quotes/chatReplies";
import { useChatQuoteTraySlot } from "../quotes/chatAuxQuoteContext";
import {
  composerStopLaneKey,
  ComposerStopProvider,
  useComposerStopCoordinator,
} from "./composerStopContext";
import { ProjectScopeBar, ProjectScopeChip } from "./ProjectScopeBar";
import { ComposerHostProvider, useComposerHostValue } from "./composerHost";
import { ChannelScopeFooter, WorkingDirectoryScopeBar } from "./WorkingDirectoryScopeBar";
import { selectOperatorQueue, withoutBusQueueMessages } from "./operatorQueue";
import { ComposerFrame, runningCommands, useComposerFrame, useFramedComposer, type ComposerActivity } from "./composerFrame";
import "./composer.css";

/** the write-in box on every question card, in place of the harness description. */
const WRITE_IN_PROMPT = "Type your own answer...";

export type HeldControlPressInput = AuxActionCardPressInput;

function normalizeActivationKey(key: string): " " | "Enter" | null {
  if (key === " " || key === "Spacebar") return " ";
  if (key === "Enter") return "Enter";
  return null;
}

type HeldControlPress = {
  requestIdentity: string;
  action: string;
  input: HeldControlPressInput | null;
  released: boolean;
};

type ControlPressGuard = {
  beginPress(
    requestIdentity: string,
    action: string,
    input?: HeldControlPressInput,
  ): void;
  consumeClick(requestIdentity: string, action: string): boolean;
};

function releaseMatchesHeldInput(
  held: HeldControlPressInput | null,
  released?: HeldControlPressInput,
): boolean {
  if (!released || !held) return true;
  if (held.kind === "pointer" || released.kind === "pointer") {
    return held.kind === released.kind;
  }
  return held.key === released.key;
}

export function useHeldControlPressGuard(): ControlPressGuard {
  const heldRef = useRef<HeldControlPress | null>(null);
  const clearTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const scheduleRelease = (released?: HeldControlPressInput) => {
      const held = heldRef.current;
      if (!held || !releaseMatchesHeldInput(held.input, released)) return;
      held.released = true;
      if (clearTimerRef.current !== null) {
        window.clearTimeout(clearTimerRef.current);
      }
      clearTimerRef.current = window.setTimeout(() => {
        clearTimerRef.current = null;
        if (heldRef.current?.released) {
          heldRef.current = null;
        }
      }, 0);
    };
    const onPointerRelease = () => scheduleRelease({ kind: "pointer" });
    const onKeyUp = (event: KeyboardEvent) => {
      const key = normalizeActivationKey(event.key);
      if (key) scheduleRelease({ kind: "key", key });
    };
    const onWindowBlur = () => scheduleRelease();
    window.addEventListener("pointerup", onPointerRelease, true);
    window.addEventListener("pointercancel", onPointerRelease, true);
    window.addEventListener("mouseup", onPointerRelease, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("pointerup", onPointerRelease, true);
      window.removeEventListener("pointercancel", onPointerRelease, true);
      window.removeEventListener("mouseup", onPointerRelease, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onWindowBlur);
      if (clearTimerRef.current !== null) {
        window.clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
    };
  }, []);

  return useMemo<ControlPressGuard>(
    () => ({
      beginPress(requestIdentity, action, input) {
        if (clearTimerRef.current !== null) {
          window.clearTimeout(clearTimerRef.current);
          clearTimerRef.current = null;
        }
        heldRef.current = {
          requestIdentity,
          action,
          input: input ?? null,
          released: false,
        };
      },
      consumeClick(requestIdentity, action) {
        const held = heldRef.current;
        if (
          held !== null &&
          (held.requestIdentity !== requestIdentity || held.action !== action)
        ) {
          heldRef.current = null;
          return false;
        }
        heldRef.current = null;
        return true;
      },
    }),
    [],
  );
}

interface AuxiliaryChatBarProps {
  children?: ReactNode;
  /** Optional docked action card band (e.g. embedded InteractiveElementDock). */
  actionBand?: ReactNode;
  /** Optional auxiliary notice strip band (e.g. Nexus compaction cues). */
  noticeBand?: ReactNode;
  className?: string;
  forceVisible?: boolean;
  showWorkingState?: boolean;
  transcriptOpen?: boolean;
  onToggleTranscript?: () => void;
}

const SETTLED_RETIRE_MS = 2800;

type ControlRequestSectionItem =
  | {
      kind?: "control";
      key: string;
      entry: Pick<
        ControlRequestEntry,
        | "key"
        | "requestId"
        | "purpose"
        | "metadata"
        | "audience"
        | "allowedActions"
        | "sessionId"
      > & { answering?: boolean };
      presentation?: ControlRequestContract["presentation"];
      respond(action: string, payload?: Record<string, unknown>): Promise<unknown>;
    }
  | {
      kind: "health";
      key: string;
      alert: AgentHealthAlert;
    };

function useControlRequestPager(
  requests: readonly ControlRequestSectionItem[],
  settledNotice: ControlRequestSettledNotice | null,
) {
  const [selectedRequestKey, setSelectedRequestKey] = useState<string | null>(
    null,
  );
  const [retiredSettledKey, setRetiredSettledKey] = useState<string | null>(
    null,
  );

  useEffect(() => {
    if (!settledNotice || requests.length > 0) return;
    if (retiredSettledKey === settledNotice.key) return;
    const timer = window.setTimeout(() => {
      setRetiredSettledKey(settledNotice.key);
    }, SETTLED_RETIRE_MS);
    return () => window.clearTimeout(timer);
  }, [settledNotice, requests.length, retiredSettledKey]);

  const selectedIndex =
    selectedRequestKey !== null
      ? requests.findIndex((item) => item.key === selectedRequestKey)
      : -1;
  const activeIndex = selectedIndex >= 0 ? selectedIndex : 0;
  const activeRequest = requests[activeIndex] ?? null;
  const showSettled =
    activeRequest === null &&
    settledNotice !== null &&
    retiredSettledKey !== settledNotice.key;

  const onPrev =
    activeIndex > 0
      ? () => setSelectedRequestKey(requests[activeIndex - 1]!.key)
      : undefined;
  const onNext =
    activeIndex < requests.length - 1
      ? () => setSelectedRequestKey(requests[activeIndex + 1]!.key)
      : undefined;

  return {
    activeIndex,
    activeRequest,
    queueCount: requests.length,
    onPrev,
    onNext,
    settledNotice: showSettled ? settledNotice : null,
    hasVisibleSurface: activeRequest !== null || showSettled,
  };
}

function ControlRequestActionSection({
  pager,
  pressGuard,
  onToggleTranscript,
  transcriptOpen = false,
}: {
  pager: ReturnType<typeof useControlRequestPager>;
  pressGuard: ControlPressGuard;
  onToggleTranscript?: () => void;
  transcriptOpen?: boolean;
}) {
  const pendingPagerFocusRef = useRef<"prev" | "next" | null>(null);
  if (!pager.activeRequest) return null;
  if (pager.activeRequest.kind === "health") {
    const { alert } = pager.activeRequest;
    return (
      <AuxActionCardFrame
        className="lens-composer-auxbar-perm"
        headerClassName="lens-composer-auxbar-perm-head u-row u-gap-2"
        trailingClassName="lens-composer-auxbar-perm-meta u-row u-shrink-0"
        data-request-key={alert.key}
        data-request-kind="health"
        data-testid="auxbar-health-alert"
        expanded={false}
        leading={
          <span className="lens-composer-auxbar-control-kicker u-shrink-0">
            <span className="lens-aux-needs-dot" aria-hidden="true" />
            <span className="lens-aux-health-avatar" aria-hidden="true">
              <Identicon seed={alert.agent.seed ?? alert.agent.name} />
            </span>
            <span>{alert.agent.name}</span>
          </span>
        }
        title={
          <span
            className="lens-composer-auxbar-label u-min-w-0 u-flex-1 u-truncate"
            title={alert.detail ? `${alert.title} — ${alert.detail}` : alert.title}
          >
            {alert.title}
          </span>
        }
        meta={
          <span className="lens-composer-auxbar-meta">
            {formatRelativeTime(alert.sinceMs)}
          </span>
        }
        pager={
          <AuxActionCardPager
            index={pager.activeIndex}
            count={pager.queueCount}
            onPrev={pager.onPrev}
            onNext={pager.onNext}
            prevLabel="Previous request"
            nextLabel="Next request"
            pendingFocusRef={pendingPagerFocusRef}
            className="lens-composer-auxbar-pager"
            countClassName="lens-composer-auxbar-pager-count"
            buttonClassName="lens-composer-auxbar-icon-btn"
            iconClassName="lens-composer-icon-sm"
          />
        }
        actions={
          alert.open ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="lens-composer-auxbar-control-btn lens-composer-auxbar-control-btn-primary"
              onClick={() => alert.open?.()}
            >
              Open
            </Button>
          ) : null
        }
      />
    );
  }
  const active = pager.activeRequest;
  return (
    <BannerControl requestKey={active.key} title={active.presentation?.title || "Request"}>
      <ControlRequestRow
        entry={pager.activeRequest.entry}
        presentation={pager.activeRequest.presentation}
        respond={pager.activeRequest.respond}
        pressGuard={pressGuard}
        queueIndex={pager.activeIndex}
        queueCount={pager.queueCount}
        onPrev={pager.onPrev}
        onNext={pager.onNext}
        pendingPagerFocusRef={pendingPagerFocusRef}
        onToggleTranscript={onToggleTranscript}
        transcriptOpen={transcriptOpen}
      />
    </BannerControl>
  );
}

export function AuxQuoteBand({ chatId }: { chatId: string }) {
  const quoteSlot = useChatQuoteTraySlot();
  const claimantId = useId();
  const canClaim = quoteSlot !== null && quoteSlot.chatId === chatId;
  const claimQuoteSlot = quoteSlot?.claim;

  useLayoutEffect(() => {
    if (!canClaim || !claimQuoteSlot) return;
    return claimQuoteSlot(claimantId);
  }, [canClaim, claimQuoteSlot, claimantId]);

  if (
    !canClaim ||
    !quoteSlot ||
    quoteSlot.claimedBy !== claimantId ||
    (!quoteSlot.replyTarget && quoteSlot.quotes.length === 0 && quoteSlot.items.length === 0)
  ) {
    return null;
  }

  return (
    <div
      className="lens-composer-auxbar-quotes"
      data-aux-quote-band=""
      data-testid="auxbar-quote-band"
    >
      <ChatReplyChip
        reply={quoteSlot.replyTarget}
        onClear={quoteSlot.clearReply}
      />
      <ChatQuoteTray
        onRemove={quoteSlot.removeQuote}
        quotes={quoteSlot.quotes}
      />
      <ChatItemReplyTray
        items={quoteSlot.items}
        onAdvance={quoteSlot.advanceItem}
        onAnswer={quoteSlot.setItemAnswer}
        onRemove={quoteSlot.removeItem}
      />
    </div>
  );
}

// TODO(product): rename this surface to ComposerAffordance once the queue
// contract migration settles; it now owns composer controls, not auxiliary chat.
export function AuxiliaryChatBar(props: AuxiliaryChatBarProps) {
  // Queue/Steer is a core composer affordance and can appear on native or
  // plugin-backed lanes. The richer queue/files/terminal strips remain native
  // session affordances and never call session hooks for plugin conversations.
  const contract = useChatContract();
  const pressGuard = useHeldControlPressGuard();
  const sessionBacked =
    contract.addOns.queue.available &&
    contract.addOns.queue.authority !== "runtime";
  if (!sessionBacked) {
    return <ContractAuxiliaryChatBar {...props} pressGuard={pressGuard} />;
  }
  return <SessionAuxiliaryChatBar {...props} pressGuard={pressGuard} />;
}

function ContractAuxiliaryChatBar({
  children,
  actionBand,
  noticeBand,
  className,
  showWorkingState = false,
  transcriptOpen = false,
  onToggleTranscript,
  pressGuard,
}: AuxiliaryChatBarProps & { pressGuard: ControlPressGuard }) {
  const contract = useChatContract();
  const framed = useFramedComposer();
  const [hostElement, setHostElement] = useState<HTMLDivElement | null>(null);
  const composerHost = useComposerHostValue(hostElement);
  const runtimeQueue =
    contract.addOns.queue.available &&
    contract.addOns.queue.authority === "runtime"
      ? contract.addOns.queue
      : null;
  const controls = contract.addOns.controlRequests;
  const allHealthAlerts = useAgentHealthAlerts();
  // Visitor ruling (A-chat.md): fold actionable agent health alerts into
  // the single Needs You card after blocked approvals/questions, oldest first.
  // Match strictly on durable agentId and (on source-witnessed lanes) the exact
  // proved Gateway URL — never fall back to display name or sessionId, and
  // never infer recovery ("is back") from alert disappearance alone.
  const laneHealthAlerts = useMemo(() => {
    const identity = contract.core.identity;
    const laneAgentId = identity.agentId?.trim();
    if (!laneAgentId) return [];
    const sourceWitnessed = Boolean(identity.sourceKeyNow || identity.sourceKey);
    const provedSourceKey =
      identity.sourceKey &&
      (!identity.sourceKeyNow || identity.sourceKeyNow() === identity.sourceKey)
        ? identity.sourceKey
        : null;
    return allHealthAlerts
      .filter((alert) => {
        if (!alert.open) return false;
        const alertTargetId = alert.runtimeLink?.targetId?.trim();
        if (!alertTargetId || alertTargetId !== laneAgentId) return false;
        if (sourceWitnessed) {
          const alertSource = alert.runtimeLink?.source?.trim();
          if (!provedSourceKey || !alertSource) return false;
          if (!provedSourceKey.startsWith(`${alertSource}#`)) return false;
        }
        return true;
      })
      .sort((a, b) => a.sinceMs - b.sinceMs);
  }, [allHealthAlerts, contract.core.identity]);

  const controlItems = useMemo<ControlRequestSectionItem[]>(() => {
    const base: ControlRequestSectionItem[] = controls.available
      ? selectVisibleControlRequestsForSession(
          controls.requests,
          contract.core.identity.sessionId ?? null,
        ).map((request) => ({
          kind: "control" as const,
          key: request.key,
          entry: { ...request, requestId: request.id },
          presentation: request.presentation,
          respond: request.respond,
        }))
      : [];
    const health: ControlRequestSectionItem[] = laneHealthAlerts.map((alert) => ({
      kind: "health" as const,
      key: `health:${alert.key}`,
      alert,
    }));
    return [...base, ...health];
  }, [controls, contract.core.identity.sessionId, laneHealthAlerts]);
  const settledNotice = controls.available ? (controls.settledNotice ?? null) : null;
  const controlPager = useControlRequestPager(controlItems, settledNotice);
  const inFlight = contract.core.lifecycle.inFlight;
  const backgroundWorkActive = Boolean(contract.core.lifecycle.backgroundWorkActive);
  const stopCoordinator = useComposerStopCoordinator(contract);
  const stopPhase = stopCoordinator.stopPhase;
  const elapsed = useElapsed(Boolean(showWorkingState && inFlight && stopPhase !== "stopped"));
  const showWorkingRow =
    showWorkingState &&
    (inFlight || stopPhase !== "idle" || backgroundWorkActive);
  const elapsedLabel = formatDuration(elapsed, { underMinute: "seconds" });
  const workingRowLabel =
    stopPhase === "stopping"
      ? "Stopping…"
      : stopPhase === "stopped"
        ? backgroundWorkActive
          ? "Stopped · Working in background"
          : "Stopped"
        : stopPhase === "failed"
          ? "Didn't stop"
          : inFlight
            ? `Working for ${elapsedLabel}`
            : "Working in background";
  const workingDotClass =
    stopPhase === "stopping"
      ? "lens-aux-working-dot lens-aux-working-dot--stopping"
      : stopPhase === "stopped"
        ? backgroundWorkActive
          ? "lens-aux-working-dot"
          : "lens-aux-working-dot lens-aux-working-dot--stopped"
        : stopPhase === "failed"
          ? "lens-aux-working-dot lens-aux-working-dot--failed"
          : "lens-aux-working-dot";

  const { rows } = contract.core.transcript;
  const activity = useMemo<ComposerActivity>(() => ({
    chatId: contract.core.identity.chatId,
    visit: composerStopLaneKey(contract),
    inFlight: showWorkingState && inFlight,
    backgroundWork: showWorkingState && backgroundWorkActive,
    stopPhase: showWorkingState ? stopPhase : "idle",
    commands: framed ? runningCommands(rows, inFlight) : [],
    queue: runtimeQueue,
    // An agent's program does not report its files reliably.
    changedFiles: [],
    contextFiles: [],
  }), [backgroundWorkActive, contract, framed, inFlight, rows, runtimeQueue, showWorkingState, stopPhase]);
  const above = (
    <>
        <ControlRequestActionSection
          pager={controlPager}
          pressGuard={pressGuard}
          onToggleTranscript={onToggleTranscript}
          transcriptOpen={transcriptOpen}
        />
        {actionBand ? (
          <div className="lens-composer-auxbar-action-band">{actionBand}</div>
        ) : null}
        {!controlPager.activeRequest && controlPager.settledNotice ? (
          <SettledControlRequestRow
            key={controlPager.settledNotice.key}
            notice={controlPager.settledNotice}
          />
        ) : null}
        {noticeBand ? (
          <div className="lens-composer-auxbar-notice-band">{noticeBand}</div>
        ) : null}
    </>
  );

  if (framed) return (
    <ComposerStopProvider coordinator={stopCoordinator}>
      <ComposerHostProvider value={composerHost}>
        <div ref={setHostElement} className={cn("lens-composer-auxbar", className)} data-framed="true">
          <ComposerFrame activity={activity} above={above}>{children}</ComposerFrame>
        </div>
      </ComposerHostProvider>
    </ComposerStopProvider>
  );

  return (
    <ComposerStopProvider coordinator={stopCoordinator}>
      <ComposerHostProvider value={composerHost}>
        <div ref={setHostElement} className={cn("lens-composer-auxbar", className)}>
          {above}
          <AuxQuoteBand chatId={contract.core.identity.chatId} />
          {runtimeQueue ? (
            <DurableQueueRows
              key={contract.core.identity.chatId}
              queue={runtimeQueue}
            />
          ) : null}
          {showWorkingRow ? (
            <div
              className="lens-composer-auxbar-primary lens-composer-auxbar-working u-row u-gap-2"
              data-testid="auxbar-working-strip"
              data-stop-phase={stopPhase}
            >
              <span className={workingDotClass} aria-hidden="true" />
              <div className="lens-composer-auxbar-toggle">
                <span className="lens-composer-auxbar-label u-min-w-0 u-truncate">
                  {workingRowLabel}
                </span>
              </div>
              {stopPhase === "failed" && stopCoordinator.canStop ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="auxbar-stop-retry"
                  disabled={stopCoordinator.stopping}
                  onClick={() => void stopCoordinator.requestStop()}
                >
                  Retry
                </Button>
              ) : null}
              {/* Stop lives beside Send only; this strip
                  shows the turn status and Retry if Stop didn't take. */}
            </div>
          ) : null}
          {children}
          {contract.core.composer.workingDirectory ? (
            <WorkingDirectoryScopeBar
              directory={contract.core.composer.workingDirectory}
              projectPicker={
                contract.core.composer.projectScope ? (
                  <ProjectScopeChip scope={contract.core.composer.projectScope} />
                ) : undefined
              }
            />
          ) : contract.core.composer.projectScope ? (
            <ProjectScopeBar />
          ) : contract.core.composer.channelFooter ? (
            <ChannelScopeFooter channel={contract.core.composer.channelFooter} />
          ) : null}
        </div>
      </ComposerHostProvider>
    </ComposerStopProvider>
  );
}

function SessionAuxiliaryChatBar({
  children,
  actionBand,
  noticeBand,
  className,
  forceVisible = false,
  showWorkingState = false,
  transcriptOpen = false,
  onToggleTranscript,
  pressGuard,
}: AuxiliaryChatBarProps & { pressGuard: ControlPressGuard }) {
  const contract = useChatContract();
  const framed = useFramedComposer();
  const [hostElement, setHostElement] = useState<HTMLDivElement | null>(null);
  const composerHost = useComposerHostValue(hostElement);
  const chat = useChatPort();
  const { sessionId } = chat;
  const { inFlight, toolCalls } = chat;
  // the queue bar shows only what the operator queued.
  const pending = useMemo(
    () => withoutBusQueueMessages(chat.pendingMessages),
    [chat.pendingMessages],
  );
  const runtime = useLensRuntime();
  const scaffolds = useScaffoldPort();
  const fm = scaffolds.getScaffold("file_manager");
  const fmState = fm?.state as FileManagerState | undefined;
  const files = useMemo(
    () => Object.values(fmState?.files ?? {}),
    [fmState?.files],
  );
  const modifiedFiles = useMemo(
    () => files.filter((file) => file.modified),
    [files],
  );
  const runningTerminals = useMemo(
    () =>
      inFlight
        ? toolCalls.filter(
            (call) =>
              call.status === "running" &&
              call.name.toLowerCase().includes("shell"),
          )
        : [],
    [inFlight, toolCalls],
  );
  const elapsed = useElapsed(inFlight);
  const [detailsOpen, setDetailsOpen] = useState(false);

  const allControlRequests = useControlRequests();
  const controlItems = useMemo<ControlRequestSectionItem[]>(
    () =>
      selectVisibleControlRequestsForSession(allControlRequests, sessionId).map(
        (entry) => ({
          key: entry.key,
          entry,
          respond: (action) => respondToControlRequest(runtime, entry, action),
        }),
      ),
    [allControlRequests, runtime, sessionId],
  );
  const contractSettledNotice = contract.addOns.controlRequests.available
    ? (contract.addOns.controlRequests.settledNotice ?? null)
    : null;
  const settledNotice = useMemo(
    () =>
      buildSessionSettledNotice(allControlRequests, sessionId) ??
      contractSettledNotice,
    [allControlRequests, contractSettledNotice, sessionId],
  );
  const controlPager = useControlRequestPager(controlItems, settledNotice);

  const sessionQueue = useMemo<RuntimeQueueCapability>(
    () => ({
      available: true,
      authority: "client",
      redirectMode: "native_steer",
      pendingMessages: pending,
      cancelQueuedMessage: (id) => chat.removeQueuedMessage(id),
      removeQueuedMessage: (id) => chat.removeQueuedMessage(id),
      retryQueuedMessage: chat.retryQueuedMessage
        ? (id) => chat.retryQueuedMessage!(id)
        : undefined,
      redirectQueuedMessage: (id) => chat.sendQueuedMessages([id]),
      sendQueuedMessages: (ids) =>
        ids !== undefined
          ? chat.sendQueuedMessages(ids)
          : chat.sendQueuedMessages(),
    }),
    [chat, pending],
  );

  const fallbackSessionStop = useCallback(() => chat.stop(), [chat]);
  const stopCoordinator = useComposerStopCoordinator(
    contract,
    fallbackSessionStop,
  );
  const stopPhase = stopCoordinator.stopPhase;
  const backgroundWorkActive = Boolean(contract.core.lifecycle.backgroundWorkActive);

  const hasContent =
    controlPager.hasVisibleSurface ||
    pending.length > 0 ||
    runningTerminals.length > 0 ||
    (showWorkingState && (inFlight || stopPhase !== "idle" || backgroundWorkActive));

  useEffect(() => {
    if (!hasContent) setDetailsOpen(false);
  }, [hasContent]);

  const showTop = hasContent || forceVisible;

  const primary = showTop
    ? stopPhase === "stopping"
      ? { kind: "working" as const, label: "Stopping…", meta: "cancelling turn" }
      : stopPhase === "stopped"
        ? {
            kind: "transcript" as const,
            label: backgroundWorkActive
              ? "Stopped · Working in background"
              : "Stopped",
          }
        : stopPhase === "failed"
          ? { kind: "working" as const, label: "Didn't stop" }
          : !inFlight && showWorkingState && backgroundWorkActive
            ? { kind: "working" as const, label: "Working in background" }
            : getPrimaryState({
                elapsed,
                files,
                inFlight,
                modifiedFiles,
                pending,
                runningTerminals,
                showWorkingState,
              })
    : null;
  const canShowDetails =
    runningTerminals.length > 0 || modifiedFiles.length > 0 || files.length > 0;
  const activity = useMemo<ComposerActivity>(() => ({
    chatId: contract.core.identity.chatId,
    visit: composerStopLaneKey(contract),
    inFlight: showWorkingState && inFlight,
    backgroundWork: showWorkingState && backgroundWorkActive,
    stopPhase: showWorkingState ? stopPhase : "idle",
    commands: runningTerminals.map(terminalLabel),
    queue: sessionQueue,
    changedFiles: modifiedFiles,
    contextFiles: files,
  }), [backgroundWorkActive, contract, files, inFlight, modifiedFiles, runningTerminals, sessionQueue, showWorkingState, stopPhase]);
  const above = (
    <>
        {showTop ? (
          <ControlRequestActionSection
            pager={controlPager}
            pressGuard={pressGuard}
            onToggleTranscript={onToggleTranscript}
            transcriptOpen={transcriptOpen}
          />
        ) : null}
        {actionBand ? (
          <div className="lens-composer-auxbar-action-band">{actionBand}</div>
        ) : null}
        {showTop && !controlPager.activeRequest && controlPager.settledNotice ? (
          <SettledControlRequestRow
            key={controlPager.settledNotice.key}
            notice={controlPager.settledNotice}
          />
        ) : null}
        {noticeBand ? (
          <div className="lens-composer-auxbar-notice-band">{noticeBand}</div>
        ) : null}
    </>
  );

  if (framed) return (
    <ComposerStopProvider coordinator={stopCoordinator}>
      <ComposerHostProvider value={composerHost}>
        <div ref={setHostElement} className={cn("lens-composer-auxbar", className)} data-framed="true">
          <ComposerFrame activity={activity} above={above}>{children}</ComposerFrame>
        </div>
      </ComposerHostProvider>
    </ComposerStopProvider>
  );

  return (
    <ComposerStopProvider coordinator={stopCoordinator}>
      <ComposerHostProvider value={composerHost}>
        <div ref={setHostElement} className={cn("lens-composer-auxbar", className)}>
          {above}
          <AuxQuoteBand chatId={contract.core.identity.chatId} />
          {showTop && (
            <>
              {pending.length > 0 && !controlPager.activeRequest ? (
                <DurableQueueRows
                  key={contract.core.identity.chatId}
                  queue={sessionQueue}
                />
              ) : !controlPager.hasVisibleSurface ? (
                <div
                  className="lens-composer-auxbar-primary u-row u-gap-2"
                  data-stop-phase={stopPhase}
                >
                  <AuxIcon state={primary!.kind} />
                  <Button
                    type="button"
                    onClick={onToggleTranscript}
                    disabled={!onToggleTranscript}
                    variant="ghost"
                    size="sm"
                    className="lens-composer-auxbar-toggle"
                    title={primary!.title}
                  >
                    <span className="lens-composer-auxbar-label u-min-w-0 u-truncate">
                      {primary!.label}
                    </span>
                    {primary!.meta && (
                      <span className="lens-composer-auxbar-meta">
                        {primary!.meta}
                      </span>
                    )}
                  </Button>
                  {stopPhase === "failed" && stopCoordinator.canStop ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      data-testid="auxbar-stop-retry"
                      disabled={stopCoordinator.stopping}
                      onClick={() => void stopCoordinator.requestStop()}
                    >
                      Retry
                    </Button>
                  ) : null}

                  <div className="lens-composer-auxbar-actions u-row u-shrink-0">
                    {/* Stop lives beside Send only. */}
                    {canShowDetails && (
                      <IconButton
                        type="button"
                        onClick={() => setDetailsOpen((open) => !open)}
                        variant="ghost"
                        size="icon-xs"
                        className="lens-composer-auxbar-icon-btn"
                        title={
                          detailsOpen
                            ? "Hide auxiliary details"
                            : "Show auxiliary details"
                        }
                        aria-label="Toggle auxiliary details"
                      >
                        <MoreHorizontal className="lens-composer-icon" />
                      </IconButton>
                    )}
                    {onToggleTranscript && (
                      <IconButton
                        type="button"
                        onClick={onToggleTranscript}
                        variant="ghost"
                        size="icon-xs"
                        className="lens-composer-auxbar-icon-btn"
                        title={
                          transcriptOpen ? "Hide transcript" : "Show transcript"
                        }
                        aria-label="Toggle transcript"
                      >
                        <ChevronRight
                          className="lens-composer-icon lens-composer-auxbar-chevron"
                          data-open={transcriptOpen ? "true" : "false"}
                        />
                      </IconButton>
                    )}
                  </div>
                </div>
              ) : null}

              <div
                className="lens-composer-auxbar-details"
                data-open={detailsOpen ? "true" : "false"}
              >
                <div className="lens-composer-auxbar-details-inner u-min-h-0">
                  <AuxDetails
                    files={files}
                    modifiedFiles={modifiedFiles}
                    runningTerminals={runningTerminals}
                  />
                </div>
              </div>
            </>
          )}

          {children}

          {/* every session host owns its project picker. */}
          <ProjectScopeBar />
        </div>
      </ComposerHostProvider>
    </ComposerStopProvider>
  );
}

type RuntimeQueueCapability = Extract<
  ReturnType<typeof useChatContract>["addOns"]["queue"],
  { available: true }
>;

export function DurableQueueRows({
  queue: sourceQueue,
}: {
  queue: RuntimeQueueCapability;
}) {
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  // bus deliveries never show in the queue bar or its counts.
  const queue = selectOperatorQueue(sourceQueue);
  const { sendQueuedNow, sendNowDisabledReason, nativeQueueSummary } = queue;
  if (
    queue.pendingMessages.length === 0 &&
    !nativeQueueSummary?.sending
  ) {
    return null;
  }
  const isClientQueue = queue.authority === "client";
  const nativeSending = nativeQueueSummary?.sending === true;
  const hasNativeQueued =
    queue.pendingMessages.some(
      (message) => message.deliveryEvidence === "native_queued",
    ) ||
    Boolean(
      nativeQueueSummary &&
        (nativeQueueSummary.trayCount > 0 || nativeQueueSummary.sending),
    );
  // Claimed/started rows stay visible but are no longer queue-mutable. Reorder
  // only the still-queued subset so a claimed row never enters the runtime CAS.
  const mutableIds = queue.pendingMessages
    .filter(
      (message) =>
        (message.state ?? "queued") === "queued" &&
        message.mode !== "redirect" &&
        !message.readOnly,
    )
    .map((message) => message.id);
  let trayQueuedCount = 0;
  let durableQueuedCount = 0;
  let inProgressCount = 0;
  let attentionCount = 0;
  let overflowCount = 0;
  for (const message of queue.pendingMessages) {
    const evidence = message.deliveryEvidence;
    const state = message.state ?? "queued";
    const uncertain =
      evidence === "ack_pending_uncertain" ||
      evidence === "terminal_uncertain";
    if (uncertain || state === "failed") {
      attentionCount += 1;
    } else if (
      evidence === "nexus_overflow" ||
      message.queueLocation === "nexus_overflow"
    ) {
      overflowCount += message.queueMessageCount ?? 1;
    } else if (message.queueLocation === "agent_tray") {
      trayQueuedCount += message.queueMessageCount ?? 1;
    } else if (
      evidence === "native_queued" ||
      (!evidence && state === "queued")
    ) {
      durableQueuedCount += message.queueMessageCount ?? 1;
    } else {
      inProgressCount += 1;
    }
  }
  const queuedCount = trayQueuedCount + durableQueuedCount;
  // Keep reported TUI tray / Nexus overflow counts strictly independent of
  // unmatched durable commands so a local/unmatched row never inflates
  // "queued in agent" or "waiting in Nexus".
  const effectiveOverflow = nativeQueueSummary
    ? nativeQueueSummary.overflowCount
    : overflowCount;
  const effectiveTrayMessages = nativeQueueSummary
    ? nativeQueueSummary.trayMessageCount
    : trayQueuedCount;
  let queueSummary: string;
  if (nativeQueueSummary) {
    const parts: string[] = [];
    if (nativeSending) {
      const verb =
        nativeQueueSummary.lastSendNowTrigger === "auto_threshold"
          ? "Auto-sending"
          : "Sending";
      parts.push(
        effectiveTrayMessages > 0
          ? `${verb} ${effectiveTrayMessages} to agent…`
          : `${verb} queued messages to agent…`,
      );
    } else if (effectiveTrayMessages > 0) {
      parts.push(`${effectiveTrayMessages} queued in agent`);
    }
    if (effectiveOverflow > 0) {
      parts.push(`${effectiveOverflow} waiting in Nexus`);
    }
    if (durableQueuedCount > 0) {
      parts.push(`${durableQueuedCount} queued`);
    }
    if (attentionCount > 0) {
      parts.push(`${attentionCount} need attention`);
    }
    if (!nativeSending && inProgressCount > 0) {
      parts.push(`${inProgressCount} in progress`);
    }
    queueSummary = parts.join(" · ") || `${queuedCount} queued`;
  } else {
    queueSummary =
      attentionCount > 0
        ? queuedCount > 0
          ? `${queuedCount} queued · ${attentionCount} need attention`
          : inProgressCount > 0
            ? `${inProgressCount} in progress · ${attentionCount} need attention`
            : `${attentionCount} ${attentionCount === 1 ? "message needs" : "messages need"} attention`
        : queuedCount > 0
          ? inProgressCount > 0
            ? `${queuedCount} queued · ${inProgressCount} in progress`
            : `${queuedCount} queued`
          : `${inProgressCount} ${inProgressCount === 1 ? "message" : "messages"} in progress`;
  }
  const sendNowActive = sending || nativeSending;
  return (
    <div
      className="lens-composer-auxbar-queue u-stack"
      data-plain={!nativeQueueSummary && !attentionCount && !inProgressCount && !overflowCount && !(hasNativeQueued && sendQueuedNow) ? "true" : undefined}
      data-testid="durable-command-queue"
    >
      <div className="lens-composer-auxbar-queue-head u-row">
        <span className="lens-composer-auxbar-queue-summary">
          {queueSummary}
        </span>
        {hasNativeQueued && sendQueuedNow ? (
          <Button
            type="button"
            disabled={sendNowActive || Boolean(sendNowDisabledReason)}
            onClick={() => {
              if (sendingRef.current || nativeSending || sendNowDisabledReason) return;
              sendingRef.current = true;
              setSending(true);
              void runUserAction(sendQueuedNow, {
                area: "composer.queue",
                action: "send_now",
                message: "Could not send queued messages now.",
              }).finally(() => {
                sendingRef.current = false;
                setSending(false);
              });
            }}
            variant="ghost"
            size="xs"
            className="lens-composer-auxbar-send-all"
            aria-label={sendNowActive ? "Sending…" : "Send queued now"}
            title={sendNowDisabledReason ?? "Send all queued messages for this agent"}
          >
            {sendNowActive ? "Sending…" : "Send now"}
          </Button>
        ) : null}
      </div>
      {queue.pendingMessages.map((message) => {
        const mutableIndex = mutableIds.indexOf(message.id);
        const canDismiss =
          Boolean(queue.removeQueuedMessage) &&
          message.dismissible !== false &&
          !(
            message.readOnly &&
            !message.commandId &&
            (message.queueLocation === "agent_tray" ||
              message.queueLocation === "nexus_overflow")
          );
        return (
          <DurableQueueRow
            key={message.commandId ?? message.clientMessageId ?? message.id}
            message={message}
            isClientQueue={isClientQueue}
            redirectMode={queue.redirectMode ?? "none"}
            onCancel={
              queue.cancelQueuedMessage
                ? () => queue.cancelQueuedMessage!(message.id, message.revision)
                : undefined
            }
            onDismiss={
              canDismiss
                ? () => queue.removeQueuedMessage!(message.id)
                : undefined
            }
            onRetry={
              queue.retryQueuedMessage
                ? () => queue.retryQueuedMessage!(message.id)
                : undefined
            }
            onDiscard={
              message.discardable && queue.discardQueuedMessage
                ? () => queue.discardQueuedMessage!(message.id)
                : undefined
            }
            onEdit={
              queue.editQueuedMessage
                ? (content) =>
                    queue.editQueuedMessage!(
                      message.id,
                      content,
                      message.revision,
                    )
                : undefined
            }
            onRedirect={
              queue.redirectQueuedMessage
                ? () =>
                    queue.redirectQueuedMessage!(message.id, message.revision)
                : undefined
            }
            onMove={
              queue.reorderQueuedMessages && mutableIndex >= 0
                ? (offset) => {
                    const target = mutableIndex + offset;
                    if (target < 0 || target >= mutableIds.length) return;
                    const reordered = [...mutableIds];
                    [reordered[mutableIndex], reordered[target]] = [
                      reordered[target]!,
                      reordered[mutableIndex]!,
                    ];
                    return queue.reorderQueuedMessages!(
                      reordered,
                      queue.revision,
                    );
                  }
                : undefined
            }
            canMoveUp={mutableIndex > 0}
            canMoveDown={
              mutableIndex >= 0 && mutableIndex < mutableIds.length - 1
            }
          />
        );
      })}
      {isClientQueue &&
      queue.pendingMessages.length > 1 &&
      queue.sendQueuedMessages ? (
        <Button
          type="button"
          disabled={sending}
          onClick={() => {
            if (sendingRef.current) return;
            sendingRef.current = true;
            setSending(true);
            void runUserAction(() => queue.sendQueuedMessages!(), {
              area: "composer.queue",
              action: "send_all",
              message: "Could not send queued messages.",
            }).finally(() => {
              sendingRef.current = false;
              setSending(false);
            });
          }}
          variant="ghost"
          size="xs"
          className="lens-composer-auxbar-send-all"
          title="Send all queued messages"
        >
          <Forward className="lens-composer-icon-sm" />
          <span>{sending ? "Sending…" : "Send all"}</span>
        </Button>
      ) : null}
    </div>
  );
}

function DurableQueueRow({
  message,
  isClientQueue = false,
  redirectMode,
  onCancel,
  onDismiss,
  onRetry,
  onDiscard,
  onEdit,
  onRedirect,
  onMove,
  canMoveUp,
  canMoveDown,
}: {
  message: PendingMessage;
  isClientQueue?: boolean;
  redirectMode: "native_steer" | "interrupt_and_send" | "none";
  onCancel?: () => Promise<void> | void;
  onDismiss?: () => Promise<void> | void;
  onRetry?: () => Promise<void> | void;
  onDiscard?: () => Promise<void> | void;
  onEdit?: (content: string) => Promise<void> | void;
  onRedirect?: () => Promise<void> | void;
  onMove?: (offset: -1 | 1) => Promise<void> | void;
  canMoveUp: boolean;
  canMoveDown: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const phone = usePhoneLayout();
  const [draft, setDraft] = useState(() => withoutLookedAt(message.content));
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [localActionError, setLocalActionError] = useState<string | null>(null);
  const [dismissing, setDismissing] = useState(false);
  const pendingActionRef = useRef(false);
  const editInputRef = useRef<HTMLInputElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const restoreEditFocusRef = useRef(false);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const state = message.state ?? "queued";
  const redirected = state === "queued" && message.mode === "redirect";
  // the agent holds this input in its own queue. It is still waiting,
  // so it keeps the calm queued look whatever the command ledger says.
  const nativeQueued = message.deliveryEvidence === "native_queued";
  const nexusOverflow = message.deliveryEvidence === "nexus_overflow";
  const displayState =
    pendingAction === "redirect" || redirected
      ? "steering"
      : nativeQueued || nexusOverflow
        ? "queued"
        : state;
  const isQueuedWaiting =
    nativeQueued || nexusOverflow || (!message.deliveryEvidence && state === "queued");
  const waited = useQueuedWait(
    isQueuedWaiting && message.timestamp > 0 ? message.timestamp : null,
  );
  const parsedReply = parseReplyMessage(message.content);
  const displayContent = withoutLookedAt(parsedReply.reply ? parsedReply.body : message.content);
  // bus rows never reach here (selectOperatorQueue drops them).
  const originBadge = message.queueOrigin === "terminal" ? "TUI" : null;
  const uncertain =
    message.deliveryEvidence === "reconciling" ||
    message.deliveryEvidence === "ack_pending_uncertain" ||
    message.deliveryEvidence === "terminal_uncertain";
  const undeliveredDate =
    state === "failed" || uncertain
      ? formatUndeliveredDate(message.timestamp)
      : null;
  const plainFailureReason =
    state === "failed" && !uncertain && !message.failureReason && message.error
      ? humanErrorMessage(message.error, "")
      : "";
  const visibleActionError = message.actionError ?? localActionError;
  useEffect(() => {
    setLocalActionError(null);
  }, [message.id, state, message.actionError]);
  const displayLabel =
    message.deliveryEvidence === "reconciling"
      ? document.documentElement.hasAttribute("data-lens-mobile") ? "Checking whether it arrived" : "Reconnecting"
      : uncertain
        ? isClientQueue
          ? "Delivery unknown"
          : "Unconfirmed"
        : message.deliveryEvidence === "dispatching"
          ? message.queueLocation === "agent_tray"
            ? "Sending"
            : "Dispatching"
          : message.deliveryEvidence === "sent"
            ? "Sent"
            : message.deliveryEvidence === "nexus_overflow"
              ? "Waiting in Nexus"
              : message.deliveryEvidence === "native_queued"
                ? message.readOnly
                  ? "In terminal queue"
                  : message.queueLocation === "agent_tray"
                    ? "In queue"
                    : "Queued"
                : state === "failed" && message.failureReason
                  ? message.failureReason
                  : durableQueueStateLabel(displayState);
  const readOnlyTerminalNote =
    message.deliveryEvidence === "native_queued" && message.readOnly
      ? "Edit in terminal"
      : null;
  const mutable = state === "queued" && !redirected && !message.readOnly;
  const canEdit = mutable && Boolean(onEdit);
  const effectiveEditing = editing && canEdit;
  useEffect(() => {
    if (!canEdit) setEditing(false);
  }, [canEdit]);
  useEffect(() => {
    if (effectiveEditing) {
      editInputRef.current?.focus();
    } else if (restoreEditFocusRef.current && pendingAction === null) {
      restoreEditFocusRef.current = false;
      editButtonRef.current?.focus();
    }
  }, [effectiveEditing, pendingAction]);
  const framed = useComposerFrame() !== null;
  const [askingCancel, setAskingCancel] = useState(false);
  const redirectLabel =
    framed
      ? "Send now"
      : redirectMode === "interrupt_and_send"
      ? "Interrupt & send"
      : isClientQueue
        ? "Steer"
        : "Steer now";
  const redirectTitle = framed
    ? redirectMode === "interrupt_and_send" ? "Interrupts the turn and sends this now" : "Tells the agent this now, while it works"
    : isClientQueue
    ? "Steer this queued message into the running turn"
    : `${redirectLabel} using the runtime's atomic adapter`;
  const cancelLabel = isClientQueue
    ? "Remove queued message"
    : "Cancel queued message";
  // a client-queue row is the user's own unsent input, not a status
  // projection. A failed one is held until the user retries or removes it; a
  // claimed one is mid-send. Neither is ever dismissed on a timer (removing a
  // held row would also release the rows queued behind it). The timed
  // dismissal is only for runtime-queue status rows.
  const autoDismissible =
    !isClientQueue && state === "failed" && !uncertain && !onRetry && !onDiscard;
  useEffect(() => {
    setDismissing(false);
    if (!autoDismissible || !onDismissRef.current) return;
    const timer = window.setTimeout(() => setDismissing(true), 5_000);
    return () => window.clearTimeout(timer);
  }, [message.id, autoDismissible]);
  useEffect(() => {
    if (!dismissing || !onDismissRef.current) return;
    const reducedMotion =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(
      () => void onDismissRef.current?.(),
      reducedMotion ? 0 : 180,
    );
    return () => window.clearTimeout(timer);
  }, [dismissing, message.id]);
  const invoke = (action: () => Promise<void> | void, name: string) => {
    if (pendingActionRef.current) return;
    pendingActionRef.current = true;
    setPendingAction(name);
    setLocalActionError(null);
    void runUserAction(
      async () => {
        try {
          await action();
        } catch (error) {
          if (name === "retry") {
            setLocalActionError(
              humanErrorMessage(error, "Could not resend this message."),
            );
          }
          throw error;
        }
      },
      {
        area: "composer.queue",
        action: name,
        details: { commandId: message.commandId ?? message.id },
        message:
          name === "reorder"
            ? "Queue reorder needs attention."
            : `Could not ${name.replaceAll("_", " ")} queued message.`,
      },
    ).finally(() => {
      pendingActionRef.current = false;
      setPendingAction(null);
    });
  };

  const saveEdit = () => {
    const content = draft.trim();
    if (!canEdit || pendingActionRef.current || !content || !onEdit) return;
    invoke(async () => {
      await onEdit(keepLookedAt(message.content, content));
      restoreEditFocusRef.current = true;
      setEditing(false);
    }, "edit");
  };

  const discardEdit = () => {
    if (pendingActionRef.current) return;
    setDraft(withoutLookedAt(message.content));
    restoreEditFocusRef.current = true;
    setEditing(false);
  };

  return (
    <div
      className="lens-composer-queue-row u-row"
      data-dismissing={dismissing ? "true" : "false"}
      data-state={displayState}
    >
      <Forward className="lens-composer-icon-sm lens-composer-muted u-shrink-0" />
      {effectiveEditing ? (
        <input
          ref={editInputRef}
          aria-label="Edit queued message"
          className="lens-composer-queue-text u-min-w-0 u-flex-1"
          disabled={pendingAction !== null}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (isImeComposing(event)) return;
            if (event.key === "Enter") {
              event.preventDefault();
              saveEdit();
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              discardEdit();
            }
          }}
          value={draft}
        />
      ) : (
        <span
          className="lens-composer-queue-text u-min-w-0 u-flex-1"
          title={displayContent}
        >
          {originBadge ? (
            <span className="lens-composer-queue-reply-badge" title={`Origin: ${originBadge}`}>
              {`${originBadge} · `}
            </span>
          ) : null}
          {parsedReply.reply ? (
            <span className="lens-composer-queue-reply-badge" title={`Replying to ${parsedReply.reply.author}`}>
              {`↩ ${parsedReply.reply.author} · `}
            </span>
          ) : null}
          {displayContent}
        </span>
      )}
      <span className="lens-composer-queue-status">
        <span
          aria-label={`Queue state: ${displayLabel}`}
          className="lens-composer-auxbar-meta lens-composer-queue-state"
          title={
            (message.error ? humanErrorMessage(message.error, message.error) : undefined) ??
            (readOnlyTerminalNote ? "Edits happen in the terminal" : displayLabel)
          }
        >
          {displayLabel}
        </span>
        {plainFailureReason ? (
          <span
            className="lens-composer-auxbar-meta lens-composer-queue-state"
            title={plainFailureReason}
          >
            {plainFailureReason}
          </span>
        ) : null}
        {undeliveredDate ? (
          <span
            className="lens-composer-auxbar-meta lens-composer-queue-state"
            title={`Written ${undeliveredDate}`}
          >
            {undeliveredDate}
          </span>
        ) : null}
        {visibleActionError ? (
          <span
            role="alert"
            className="lens-composer-auxbar-meta lens-composer-queue-state lens-composer-queue-action-error"
            title={visibleActionError}
          >
            {visibleActionError}
          </span>
        ) : null}
      </span>
      {readOnlyTerminalNote ? (
        <span
          className="lens-composer-auxbar-meta lens-composer-queue-state"
          title="Edits happen in the terminal"
        >
          {readOnlyTerminalNote}
        </span>
      ) : null}
      {waited ? (
        <span
          aria-label={`Waiting ${waited}`}
          className="lens-composer-auxbar-meta lens-composer-queue-state"
          title={`Waiting in the agent's queue for ${waited}`}
        >
          {waited}
        </span>
      ) : null}
      {effectiveEditing ? (
        <>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={pendingAction !== null || !draft.trim()}
            onClick={saveEdit}
          >
            Save
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={pendingAction !== null}
            onClick={discardEdit}
          >
            Discard
          </Button>
        </>
      ) : mutable ? (
        <>
          {onMove ? (
            <>
              <IconButton
                aria-label="Move queued message up"
                disabled={pendingAction !== null || !canMoveUp}
                onClick={() => invoke(() => onMove(-1), "reorder")}
                size="icon-xs"
                type="button"
                variant="ghost"
              >
                <ArrowUp className="lens-composer-icon-sm" />
              </IconButton>
              <IconButton
                aria-label="Move queued message down"
                disabled={pendingAction !== null || !canMoveDown}
                onClick={() => invoke(() => onMove(1), "reorder")}
                size="icon-xs"
                type="button"
                variant="ghost"
              >
                <ArrowDown className="lens-composer-icon-sm" />
              </IconButton>
            </>
          ) : null}
          {onEdit ? (
            <IconButton
              ref={editButtonRef}
              aria-label="Edit queued message"
              disabled={pendingAction !== null}
              onClick={() => {
                if (!canEdit || pendingActionRef.current) return;
                setDraft(withoutLookedAt(message.content));
                setEditing(true);
              }}
              size="icon-xs"
              type="button"
              variant="ghost"
            >
              <Pencil className="lens-composer-icon-sm" />
            </IconButton>
          ) : null}
          {onRedirect && redirectMode !== "none" ? (
            <Button
              type="button"
              disabled={pendingAction !== null}
              onClick={() => invoke(onRedirect, "redirect")}
              variant="ghost"
              size="xs"
              title={redirectTitle}
            >
              {redirectLabel}
            </Button>
          ) : null}
          {onCancel && phone ? (<>
            <Button
              type="button"
              onClick={() => {
                setAskingCancel(true);
              }}
              disabled={pendingAction !== null}
              aria-label={cancelLabel}
              variant="ghost"
              style={{ minHeight: 44, minWidth: 64 }}
            >
              {isClientQueue ? "Remove" : "Cancel"}
            </Button>
            {createPortal(<ConfirmDialog open={askingCancel} destructive title={`${cancelLabel}?`} description="This can’t be undone."
              confirmLabel={cancelLabel} onCancel={() => setAskingCancel(false)}
              onConfirm={() => { setAskingCancel(false); void invoke(onCancel, "cancel"); }} />, document.body)}
          </>
          ) : onCancel ? (
            <IconButton
              type="button"
              onClick={() => invoke(onCancel, "cancel")}
              disabled={pendingAction !== null}
              variant="ghost"
              size="icon-xs"
              aria-label={cancelLabel}
            >
              <Trash2 className="lens-composer-icon-sm" />
            </IconButton>
          ) : null}
        </>
      ) : isClientQueue && state === "claimed" ? null : state === "failed" ? (
        <span className="lens-composer-failed-actions">
          {/* Changing the source, session, or failed attempt closes any open
              confirmation. An unconfirmed delivery never offers Retry. */}
          {onRetry && !uncertain ? (
            <RetryConfirmation
              attemptKey={JSON.stringify([
                isClientQueue, message.id, message.commandId, message.clientMessageId,
                message.sessionId, message.revision, message.sequence, message.claimToken,
                message.content, message.attachments, message.mode,
              ])}
              disabled={pendingAction !== null}
              timestamp={message.timestamp}
              content={displayContent}
              onRetry={() => invoke(onRetry, "retry")}
            >
              {(requestRetry) => (
                <Button
                  type="button"
                  disabled={pendingAction !== null}
                  onClick={requestRetry}
                  variant="ghost"
                  size="xs"
                  title={isClientQueue
                    ? "Queue this message again; it is sent in order once the agent is free"
                    : "Retry sending this message with the same client message id"}
                >
                  Retry
                </Button>
              )}
            </RetryConfirmation>
          ) : null}
          {!isClientQueue && onDiscard ? (
            <IconButton
              type="button"
              disabled={pendingAction !== null}
              onClick={() => invoke(onDiscard, "discard")}
              variant="ghost"
              size="icon-xs"
              aria-label="Discard undelivered message"
              title="Discard this undelivered message"
            >
              <X className="lens-composer-icon-sm" />
            </IconButton>
          ) : onDismiss ? (
            <IconButton
              type="button"
              disabled={pendingAction !== null}
              onClick={() => invoke(onDismiss, isClientQueue ? "remove" : "dismiss")}
              variant="ghost"
              size="icon-xs"
              aria-label={isClientQueue ? "Remove failed message" : "Dismiss queue message"}
              title={isClientQueue ? "Remove this message from the queue" : "Dismiss this queue status from the composer"}
            >
              <Trash2 className="lens-composer-icon-sm" />
            </IconButton>
          ) : null}
        </span>
      ) : onDismiss ? (
        <IconButton
          type="button"
          disabled={pendingAction !== null}
          onClick={() => invoke(onDismiss, "dismiss")}
          variant="ghost"
          size="icon-xs"
          aria-label="Dismiss queue message"
          title="Dismiss this queue status from the composer"
        >
          <Trash2 className="lens-composer-icon-sm" />
        </IconButton>
      ) : null}
    </div>
  );
}

/** Date and time for an undelivered row written on an earlier calendar day. */
function formatUndeliveredDate(timestamp: number): string | null {
  if (!Number.isFinite(timestamp) || timestamp <= 1e12) return null;
  const date = new Date(timestamp);
  const now = new Date();
  if (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  ) {
    return null;
  }
  return new Intl.DateTimeFormat(undefined, {
    ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

/** How long a natively queued message has waited, ticking once a second. */
function useQueuedWait(since: number | null): string | null {
  // Only a wall-clock timestamp can say how long; ledger ordinals cannot.
  const valid = since !== null && Number.isFinite(since) && since > 1e12;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!valid) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [valid]);
  if (!valid) return null;
  return formatDuration(now - since, {
    inputUnit: "milliseconds",
    underMinute: "seconds",
  });
}

function durableQueueStateLabel(
  state: NonNullable<PendingMessage["state"]> | "steering",
): "Queued" | "Dispatching" | "Sent" | "Steering" | "Failed" | "Cancelled" {
  if (state === "steering") return "Steering";
  if (state === "started" || state === "completed") return "Sent";
  if (state === "failed") return "Failed";
  if (state === "cancelled") return "Cancelled";
  return "Queued";
}

function isBlockedShortcutTarget(target: EventTarget | null): boolean {
  const el =
    target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el instanceof HTMLElement && el.isContentEditable) return true;
  return Boolean(
    el.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""], .cm-editor, [role="dialog"], [role="menu"]',
    ),
  );
}

function resolveControlShortcutScope(anchor: HTMLElement | null): HTMLElement | null {
  if (!anchor) return null;
  const chatRoot = anchor.closest<HTMLElement>(
    ".lens-chat-shell-root, .nexus-conversation",
  );
  const paneRoot = anchor.closest<HTMLElement>(
    "[data-surface-frame], [data-surface-id], [data-pane-id], [data-workbench-pane], .lens-pane",
  );
  if (paneRoot && paneRoot.querySelectorAll(".lens-composer-auxbar").length <= 1) {
    return paneRoot;
  }
  if (chatRoot && chatRoot.querySelectorAll(".lens-composer-auxbar").length <= 1) {
    return chatRoot;
  }
  return anchor.closest<HTMLElement>(".lens-composer-auxbar") ?? anchor;
}

function formatCountdown(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(clamped / 60);
  const secs = String(clamped % 60).padStart(2, "0");
  return `${mins}:${secs}`;
}

function SettledControlRequestRow({
  notice,
}: {
  notice: ControlRequestSettledNotice;
}) {
  const icon =
    notice.state === "lens" || notice.state === "neutral" ? (
      <Check className="lens-composer-icon-sm" aria-hidden="true" />
    ) : notice.state === "tui" ? (
      <Terminal className="lens-composer-icon-sm" aria-hidden="true" />
    ) : notice.state === "unknown" ? (
      <HelpCircle className="lens-composer-icon-sm" aria-hidden="true" />
    ) : (
      <Clock className="lens-composer-icon-sm" aria-hidden="true" />
    );
  const tone: AuxNoticeStripTone =
    notice.state === "lens"
      ? "good"
      : notice.state === "unknown"
        ? "warn"
        : "neutral";
  const detail =
    notice.state === "tui" || notice.detail ? (
      <>
        {notice.state === "tui" ? (
          <span className="lens-composer-auxbar-settled-meta u-shrink-0">
            in the terminal
          </span>
        ) : null}
        {notice.detail ? (
          <span className="lens-composer-auxbar-settled-of u-min-w-0 u-truncate">
            {notice.detail}
          </span>
        ) : null}
      </>
    ) : undefined;

  return (
    <AuxNoticeStrip
      tone={tone}
      className="lens-composer-auxbar-settled"
      data-settled-state={notice.state}
      role="status"
      aria-live="polite"
      icon={icon}
      label={notice.summary}
      detail={detail}
    />
  );
}

export function WaitingControlRequest({
  request,
  pressGuard,
  quickActions,
  approvalActions,
  alwaysAction,
  submitLabel,
  answerSingleChoice,
  layout,
  signInHost,
}: {
  request: ControlRequestContract;
  pressGuard: ControlPressGuard;
  quickActions?: { allow?: string; deny?: string; offered?: readonly string[] };
  approvalActions?: { allow?: string; deny?: string };
  alwaysAction?: ReactNode;
  submitLabel?: string;
  answerSingleChoice?: boolean;
  /** "composer": draw the row exactly as the chat composer bar does (header, collapsed
   * one-line preview, its own labels and icons), for the Needs you badge. */
  layout?: "composer";
  /** False: where a sign-in leads is opened, never written out. */
  signInHost?: boolean;
}) {
  return (
    <ControlRequestRow
      key={`${request.key}\u0000${request.id}`}
      entry={{ ...request, requestId: request.id }}
      presentation={request.presentation}
      respond={request.respond}
      pressGuard={pressGuard}
      transcriptOpen={false}
      waitingView={{ quickActions, approvalActions, alwaysAction, submitLabel, answerSingleChoice, layout, signInHost }}
    />
  );
}

function parseSignInUrl(source: string | undefined): URL | null {
  if (!source) return null;
  try {
    const url = new URL(source);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) {
      return url;
    }
  } catch {
    return null;
  }
  return null;
}

type QuestionPage = {
  fields: Array<{ field: ControlRequestFormField; fieldIndex: number }>;
};

function groupQuestionPages(fields: readonly ControlRequestFormField[]): QuestionPage[] {
  const pages: QuestionPage[] = [];
  const pageById = new Map<string, QuestionPage>();
  fields.forEach((field, fieldIndex) => {
    if (field.writeIn && field.id.endsWith("_other")) {
      const baseId = field.id.slice(0, -"_other".length);
      const basePage = pageById.get(baseId);
      if (basePage) {
        basePage.fields.push({ field, fieldIndex });
        return;
      }
    }
    const page: QuestionPage = { fields: [{ field, fieldIndex }] };
    pages.push(page);
    pageById.set(field.id, page);
  });
  return pages;
}

const QUESTION_FOCUSABLE_SELECTOR =
  'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';

function ControlRequestRow({
  entry,
  onToggleTranscript,
  transcriptOpen,
  presentation,
  respond,
  pressGuard,
  queueIndex = 0,
  queueCount = 1,
  onPrev,
  onNext,
  pendingPagerFocusRef,
  waitingView,
}: {
  entry: Pick<
    ControlRequestEntry,
    "key" | "requestId" | "purpose" | "metadata" | "audience" | "allowedActions" | "sessionId"
  > & { answering?: boolean };
  presentation?: ControlRequestContract["presentation"];
  respond(action: string, payload?: Record<string, unknown>): Promise<unknown>;
  pressGuard: ControlPressGuard;
  queueIndex?: number;
  queueCount?: number;
  onPrev?: () => void;
  onNext?: () => void;
  pendingPagerFocusRef?: MutableRefObject<"prev" | "next" | null>;
  onToggleTranscript?: () => void;
  transcriptOpen: boolean;
  waitingView?: {
    quickActions?: { allow?: string; deny?: string; offered?: readonly string[] };
    approvalActions?: { allow?: string; deny?: string };
    alwaysAction?: ReactNode;
    submitLabel?: string;
    answerSingleChoice?: boolean;
    layout?: "composer";
    signInHost?: boolean;
  };
}) {
  // The composer layout keeps the waiting row's safety (no global shortcuts) but its
  // presentation is the chat composer bar's own.
  const composerLayout = waitingView?.layout === "composer";
  const waitingChrome = Boolean(waitingView) && !composerLayout;
  const rowRef = useRef<HTMLDivElement | null>(null);
  const fieldsRef = useRef<HTMLDivElement | null>(null);
  const pendingQuestionPagerFocusRef = useRef<"prev" | "next" | null>(null);
  const pendingQuestionFieldFocusRef = useRef<{ requestIdentity: string } | null>(null);
  const questionFocusActiveRef = useRef(false);
  const idPrefix = useId();
  const requestIdentity = `${entry.key}\u0000${entry.requestId}`;
  const [detailsState, setDetailsState] = useState<{
    requestIdentity: string;
    open: boolean;
  }>(() => ({
    requestIdentity,
    open: waitingChrome,
  }));
  const detailsOpen =
    detailsState.requestIdentity === requestIdentity
      ? detailsState.open
      : waitingChrome;
  const setDetailsOpen = useCallback(
    (next: boolean | ((open: boolean) => boolean)) => {
      setDetailsState((prev) => {
        const current =
          prev.requestIdentity === requestIdentity
            ? prev.open
            : waitingChrome;
        const open = typeof next === "function" ? next(current) : next;
        return { requestIdentity, open };
      });
    },
    [requestIdentity, waitingChrome],
  );
  const [signInState, setSignInState] = useState<{
    requestIdentity: string;
    opened: boolean;
  }>(() => ({
    requestIdentity,
    opened: false,
  }));
  const openedSignIn =
    signInState.requestIdentity === requestIdentity ? signInState.opened : false;
  const setOpenedSignIn = useCallback(
    (opened: boolean) => {
      setSignInState({ requestIdentity, opened });
    },
    [requestIdentity],
  );
  const [formState, setFormState] = useState<{
    requestIdentity: string;
    values: Record<string, unknown>;
  }>(() => ({
    requestIdentity,
    values: { ...(presentation?.formPrompt?.initialValues ?? {}) },
  }));
  const formValues = useMemo(
    () =>
      formState.requestIdentity === requestIdentity
        ? formState.values
        : { ...(presentation?.formPrompt?.initialValues ?? {}) },
    [formState, presentation?.formPrompt?.initialValues, requestIdentity],
  );
  const updateFormValues = useCallback(
    (updater: (prev: Record<string, unknown>) => Record<string, unknown>) => {
      setFormState((prev) => {
        const base =
          prev.requestIdentity === requestIdentity
            ? prev.values
            : { ...(presentation?.formPrompt?.initialValues ?? {}) };
        return { requestIdentity, values: updater(base) };
      });
    },
    [presentation?.formPrompt?.initialValues, requestIdentity],
  );
  const questionPages = useMemo(
    () => groupQuestionPages(presentation?.formPrompt?.fields ?? []),
    [presentation?.formPrompt?.fields],
  );
  const maxQuestionPage = Math.max(0, questionPages.length - 1);
  const [questionPageState, setQuestionPageState] = useState<{
    requestIdentity: string;
    index: number;
  }>(() => ({ requestIdentity, index: 0 }));
  const setQuestionPage = useCallback(
    (updater: number | ((current: number) => number)) => {
      setQuestionPageState((prev) => {
        const base = prev.requestIdentity === requestIdentity ? prev.index : 0;
        const clampedBase = Math.max(0, Math.min(base, maxQuestionPage));
        const next = typeof updater === "function" ? updater(clampedBase) : updater;
        return {
          requestIdentity,
          index: Math.max(0, Math.min(next, maxQuestionPage)),
        };
      });
    },
    [maxQuestionPage, requestIdentity],
  );
  const deadlineAtMs = waitingChrome ? undefined : presentation?.deadlineAtMs;
  const deadlineMs = presentation?.deadlineMs;
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (deadlineAtMs === undefined) return;
    setNowMs(Date.now());
    const interval = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [deadlineAtMs]);

  const kind = presentation?.kind ?? (presentation?.formPrompt ? "form" : "permission");
  const explicitPromptLayout = presentation?.formPrompt?.layout;
  const isQuestionLayout =
    explicitPromptLayout === "questions"
      ? true
      : explicitPromptLayout === "form"
        ? false
        : waitingView?.answerSingleChoice === true;
  const formLayout = !isQuestionLayout;
  const pagedQuestions = kind === "form" && isQuestionLayout && questionPages.length > 1;
  const rawQuestionPage =
    questionPageState.requestIdentity === requestIdentity ? questionPageState.index : 0;
  const questionPageIndex = pagedQuestions
    ? Math.max(0, Math.min(rawQuestionPage, maxQuestionPage))
    : 0;
  const isFirstQuestionPage = questionPageIndex === 0;
  const isLastQuestionPage = questionPageIndex >= maxQuestionPage;
  const prevQuestionLayoutRef = useRef<{
    requestIdentity: string;
    pageIndex: number;
    pagedQuestions: boolean;
  }>({
    requestIdentity,
    pageIndex: questionPageIndex,
    pagedQuestions,
  });

  useLayoutEffect(() => {
    const prev = prevQuestionLayoutRef.current;
    prevQuestionLayoutRef.current = {
      requestIdentity,
      pageIndex: questionPageIndex,
      pagedQuestions,
    };

    if (prev.requestIdentity !== requestIdentity) {
      pendingQuestionPagerFocusRef.current = null;
      pendingQuestionFieldFocusRef.current = null;
      return;
    }

    const pendingField = pendingQuestionFieldFocusRef.current;
    if (pendingField) {
      pendingQuestionFieldFocusRef.current = null;
      if (pendingField.requestIdentity === requestIdentity) {
        const nextFocusable =
          fieldsRef.current?.querySelector<HTMLElement>(QUESTION_FOCUSABLE_SELECTOR) ??
          rowRef.current;
        if (nextFocusable && document.activeElement !== nextFocusable) {
          nextFocusable.focus();
        }
      }
      return;
    }

    const layoutChanged =
      prev.pageIndex !== questionPageIndex || prev.pagedQuestions !== pagedQuestions;
    if (
      layoutChanged &&
      questionFocusActiveRef.current &&
      (!document.activeElement || document.activeElement === document.body)
    ) {
      const fallback =
        fieldsRef.current?.querySelector<HTMLElement>(QUESTION_FOCUSABLE_SELECTOR) ??
        rowRef.current;
      if (fallback && document.activeElement !== fallback) {
        fallback.focus();
      }
    }
  }, [pagedQuestions, questionPageIndex, requestIdentity]);
  const signInUrl = kind === "sign-in" ? parseSignInUrl(presentation?.signInUrl) : null;
  const kicker = presentation?.kicker ?? controlRequestKicker(entry);
  const title = presentation?.title ?? controlRequestTitle(entry);
  const detail = presentation ? presentation.detail : controlRequestDetail(entry);
  const userMayAnswer = userMayAnswerControlRequest(entry);
  const details = useMemo(
    () => normalizeControlRequestDetails(presentation?.details),
    [presentation?.details],
  );
  const hasExpandableDetails = Boolean(
    details &&
      (details.command ||
        (details.diffLines && details.diffLines.length > 0) ||
        details.formattedArgs),
  );
  const isPermissionBar = Boolean(
    presentation &&
      (kind === "form" ||
        kind === "sign-in" ||
        waitingView ||
        details ||
        presentation.actionTones ||
        presentation.deadlineAtMs !== undefined ||
        queueCount > 1),
  );

  const remainingSec =
    deadlineAtMs !== undefined
      ? Math.max(0, Math.ceil((deadlineAtMs - nowMs) / 1000))
      : null;
  const countdownLow = remainingSec !== null && remainingSec <= 20;
  const countdownRingRadius = 5;
  const countdownCircumference = 2 * Math.PI * countdownRingRadius;
  const countdownFraction =
    remainingSec !== null && deadlineMs && deadlineMs > 0
      ? Math.max(0, Math.min(1, (remainingSec * 1000) / deadlineMs))
      : null;

  const formatAction = useCallback(
    (action: string) => {
      if (presentation) {
        const label = Object.hasOwn(presentation.actionLabels, action)
          ? presentation.actionLabels[action]
          : action;
        const tone =
          presentation.actionTones &&
          Object.hasOwn(presentation.actionTones, action)
            ? presentation.actionTones[action]
            : undefined;
        const shortcut =
          presentation.actionShortcuts &&
          Object.hasOwn(presentation.actionShortcuts, action)
            ? presentation.actionShortcuts[action]
            : undefined;
        return { label, tone, shortcut };
      }
      const nativeFmt = controlActionFormat(entry, action);
      return {
        label: nativeFmt.label,
        tone: nativeFmt.tone as "primary" | "default" | "danger" | undefined,
        shortcut: undefined,
      };
    },
    [entry, presentation],
  );

  const triggerAction = useCallback(
    (action: string, payload?: Record<string, unknown>) => {
      if (!userMayAnswer || entry.answering || !entry.allowedActions.includes(action)) return;
      const fmt = formatAction(action);
      fireUserAction(
        () => (payload !== undefined ? respond(action, payload) : respond(action)),
        {
          area: "control",
          action: "respond",
          details: {
            ...(presentation ? {} : { controlAction: action }),
            requestId: entry.requestId,
            sessionId: entry.sessionId,
          },
          message: presentation
            ? "Could not answer control request."
            : `Could not answer control request (${fmt.label}).`,
        },
      );
    },
    [
      entry.allowedActions,
      entry.answering,
      entry.requestId,
      entry.sessionId,
      formatAction,
      presentation,
      respond,
      userMayAnswer,
    ],
  );

  useEffect(() => {
    const shortcuts = presentation?.actionShortcuts;
    if (waitingView || !shortcuts || !userMayAnswer || entry.answering) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey
      ) {
        return;
      }
      if (!/^[1-4]$/.test(event.key)) return;
      const scopeRoot = resolveControlShortcutScope(rowRef.current);
      const targetNode = event.target instanceof Node ? event.target : null;
      const activeEl = document.activeElement;
      if (
        !scopeRoot ||
        !targetNode ||
        !(activeEl instanceof Node) ||
        !scopeRoot.contains(targetNode) ||
        !scopeRoot.contains(activeEl)
      ) {
        return;
      }
      if (
        isBlockedShortcutTarget(event.target) ||
        isBlockedShortcutTarget(activeEl)
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"]')) return;
      const matched = entry.allowedActions.find(
        (action) =>
          Object.hasOwn(shortcuts, action) && shortcuts[action] === event.key,
      );
      if (!matched) return;
      event.preventDefault();
      triggerAction(matched);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    entry.allowedActions,
    entry.answering,
    presentation?.actionShortcuts,
    triggerAction,
    userMayAnswer,
    waitingView,
  ]);

  const guardedButtonProps = (action: string, onConfirmed: () => void) => ({
    onPointerDown: () =>
      pressGuard.beginPress(requestIdentity, action, { kind: "pointer" }),
    onMouseDown: () =>
      pressGuard.beginPress(requestIdentity, action, { kind: "pointer" }),
    onKeyDown: (event: ReactKeyboardEvent) => {
      const key = normalizeActivationKey(event.key);
      if (!key) return;
      if (event.repeat) {
        event.preventDefault();
        return;
      }
      pressGuard.beginPress(requestIdentity, action, { kind: "key", key });
    },
    onClick: () => {
      if (!pressGuard.consumeClick(requestIdentity, action)) return;
      onConfirmed();
    },
  });

  const renderActionButton = (
    action: string,
    {
      onConfirm = () => triggerAction(action),
      disabled = false,
      defaultTone,
      label: customLabel,
      icon,
    }: {
      onConfirm?: () => void;
      disabled?: boolean;
      defaultTone?: "primary" | "danger";
      label?: string;
      icon?: ReactNode;
    } = {},
  ) => {
    const fmt = formatAction(action);
    const approved = waitingView?.quickActions ?? waitingView?.approvalActions;
    const allow = approved?.allow === action;
    const deny = approved?.deny === action;
    const label = customLabel ?? (composerLayout ? fmt.label : allow ? "Allow once" : deny ? "Deny" : fmt.label);
    const tone = fmt.tone ?? (allow ? "primary" : deny ? "danger" : defaultTone);
    const shortcut = waitingView ? undefined : fmt.shortcut;
    return (
      <Button
        key={`${requestIdentity}:${action}`}
        type="button"
        size="xs"
        variant="ghost"
        disabled={entry.answering || disabled}
        title={shortcut ? `${label} (${shortcut})` : label}
        data-shortcut={shortcut}
        className={cn(
          "lens-composer-auxbar-control-btn",
          tone === "primary" && "lens-composer-auxbar-control-btn-primary",
          tone === "danger" && "lens-composer-auxbar-control-btn-danger",
        )}
        {...guardedButtonProps(action, onConfirm)}
      >
        {icon ?? (allow ? <Check aria-hidden="true" /> : deny ? <X aria-hidden="true" /> : null)}
        {label}
      </Button>
    );
  };

  const renderActionButtons = (actions = entry.allowedActions) =>
    userMayAnswer ? (
      actions.map((action) => renderActionButton(action))
    ) : (
      <span className="lens-composer-auxbar-meta u-shrink-0">
        Agent will answer
      </span>
    );

  if (waitingView?.quickActions) {
    const { offered, allow, deny } = waitingView.quickActions;
    const actions = (offered ?? [allow, deny]).filter(
      (action): action is string => action !== undefined && entry.allowedActions.includes(action),
    );
    return <div className="lens-waiting-inline-actions lens-composer-auxbar-answer-actions">{renderActionButtons(actions)}</div>;
  }

  if (!isPermissionBar) {
    return (
      <AuxActionCardFrame
        ref={rowRef}
        tabIndex={-1}
        headerClassName="lens-composer-auxbar-primary u-row u-gap-2"
        trailingClassName="lens-composer-auxbar-control-actions u-row u-shrink-0"
        expanded={false}
        leading={
          <div className="lens-composer-auxbar-control u-min-w-0 u-flex-1 u-row u-gap-2">
            <span className="lens-composer-auxbar-control-kicker u-shrink-0">
              {kicker}
            </span>
            <span className="lens-composer-auxbar-label u-min-w-0 u-truncate">
              {title}
            </span>
            {detail && <span className="lens-composer-auxbar-meta">{detail}</span>}
          </div>
        }
        pager={
          <AuxActionCardPager
            index={queueIndex}
            count={queueCount}
            onPrev={onPrev}
            onNext={onNext}
            prevLabel="Previous request"
            nextLabel="Next request"
            pendingFocusRef={pendingPagerFocusRef}
            className="lens-composer-auxbar-pager"
            countClassName="lens-composer-auxbar-pager-count"
            buttonClassName="lens-composer-auxbar-icon-btn"
            iconClassName="lens-composer-icon-sm"
          />
        }
        actions={
          <>
            {renderActionButtons()}
            {onToggleTranscript && (
              <IconButton
                type="button"
                onClick={onToggleTranscript}
                variant="ghost"
                size="icon-xs"
                className="lens-composer-auxbar-icon-btn"
                title={transcriptOpen ? "Hide transcript" : "Show transcript"}
                aria-label="Toggle transcript"
              >
                <ChevronRight
                  className="lens-composer-icon lens-composer-auxbar-chevron"
                  data-open={transcriptOpen ? "true" : "false"}
                />
              </IconButton>
            )}
          </>
        }
      />
    );
  }

  const previewLine = details?.previewLine ?? detail;
  const KickerIcon = kind === "form" ? MessageSquare : Shield;
  const formFields = presentation?.formPrompt?.fields ?? [];
  const { allow, deny } = waitingView?.approvalActions ?? {};
  const approvedRowActions = !composerLayout && allow && deny && entry.allowedActions.includes(allow) && entry.allowedActions.includes(deny)
    ? { allow, deny }
    : null;

  const formContent: Record<string, unknown> = {};
  let formMissingRequired = false;
  if (kind === "form") {
    for (const field of formFields) {
      const val = formValues[field.id];
      const otherRaw = field.otherField ? formValues[field.otherField.id] : undefined;
      // A secret value is sent exactly as typed; whitespace-only still counts as empty.
      const otherTrimmed =
        typeof otherRaw === "string" && otherRaw.trim().length > 0
          ? field.otherField?.secret
            ? otherRaw
            : otherRaw.trim()
          : "";

      if (field.type === "single") {
        const selected = typeof val === "string" ? val.trim() : "";
        if (otherTrimmed && field.otherField) {
          formContent[field.otherField.id] = otherTrimmed;
        } else if (selected) {
          formContent[field.id] = selected;
        } else if (field.required || field.otherField) {
          formMissingRequired = true;
        }
      } else if (field.type === "multi") {
        const selected = Array.isArray(val)
          ? val.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
          : [];
        if (selected.length > 0) formContent[field.id] = selected;
        if (otherTrimmed && field.otherField) formContent[field.otherField.id] = otherTrimmed;
        if ((field.required || field.otherField) && selected.length === 0 && !otherTrimmed) {
          formMissingRequired = true;
        }
      } else if (field.type === "bool") {
        if (typeof val === "boolean") {
          formContent[field.id] = val;
        } else if (field.required) {
          formMissingRequired = true;
        }
      } else if (field.type === "number") {
        if (typeof val === "number" && Number.isFinite(val)) {
          formContent[field.id] = val;
        } else if (field.required) {
          formMissingRequired = true;
        }
      } else {
        const text =
          typeof val === "string" && val.trim().length > 0 ? (field.secret ? val : val.trim()) : "";
        if (text) {
          formContent[field.id] = text;
        } else if (field.required) {
          formMissingRequired = true;
        }
      }
    }
    if (formFields.length > 0 && Object.keys(formContent).length === 0) {
      formMissingRequired = true;
    }
  }

  const submitFormAccept = () => {
    if (formMissingRequired || entry.answering) return;
    triggerAction("accept", formContent);
  };
  const visibleFormFields = pagedQuestions
    ? (questionPages[questionPageIndex]?.fields ?? [])
    : formFields.map((field, fieldIndex) => ({ field, fieldIndex }));
  const handleFieldEnter = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.repeat || isImeComposing(event)) return;
    if (pagedQuestions && !isLastQuestionPage) {
      if (entry.answering) return;
      event.preventDefault();
      pendingQuestionFieldFocusRef.current = { requestIdentity };
      setQuestionPage((index) => index + 1);
      return;
    }
    if (!formMissingRequired) {
      event.preventDefault();
      submitFormAccept();
    }
  };
  const submitLabel = waitingView?.submitLabel;
  const selectedChoices = submitLabel === "Send" && !pagedQuestions
    ? Object.values(formContent).reduce<number>((count, value) => count + (Array.isArray(value) ? value.length : 0), 0)
    : 0;
  const renderedSubmitLabel = submitLabel && selectedChoices > 0 ? `${submitLabel} ${selectedChoices}` : submitLabel;
  const SubmitIcon = submitLabel === "Send" ? Send : Check;
  const canAccept = userMayAnswer && entry.allowedActions.includes("accept");
  const inlineAnswer = Boolean(canAccept && waitingView?.answerSingleChoice &&
    formFields.length === 1 && formFields[0].otherField);
  const formAccept = canAccept && renderActionButton("accept", {
    onConfirm: submitFormAccept,
    disabled: formMissingRequired,
    defaultTone: "primary",
    label: renderedSubmitLabel,
    icon: <SubmitIcon aria-hidden="true" />,
  });

  return (
    <AuxActionCardFrame
      ref={rowRef}
      tabIndex={-1}
      onFocusCapture={() => {
        questionFocusActiveRef.current = true;
      }}
      onBlurCapture={(event) => {
        const next = event.relatedTarget as Node | null;
        if (next && event.currentTarget.contains(next)) return;
        if (!next && event.target instanceof Node && !event.target.isConnected) return;
        questionFocusActiveRef.current = false;
      }}
      className="lens-composer-auxbar-perm"
      headerClassName="lens-composer-auxbar-perm-head u-row u-gap-2"
      trailingClassName="lens-composer-auxbar-perm-meta u-row u-shrink-0"
      data-request-key={entry.key}
      data-request-kind={kind}
      showHeader={!waitingChrome}
      expanded
      leading={
        <span className="lens-composer-auxbar-control-kicker u-shrink-0">
          <span className="lens-aux-needs-dot" aria-hidden="true" />
          <KickerIcon className="lens-composer-auxbar-kicker-icon" aria-hidden="true" />
          <span>{kicker}</span>
        </span>
      }
      title={
        <span className="lens-composer-auxbar-label u-min-w-0 u-flex-1 u-truncate" title={title}>
          {title}
        </span>
      }
      meta={
        remainingSec !== null ? (
          <span
            className="lens-composer-auxbar-countdown"
            data-low={countdownLow ? "true" : "false"}
            title="Time left to answer"
            aria-label={`Time remaining ${formatCountdown(remainingSec)}`}
          >
            {countdownFraction !== null && (
              <svg
                className="lens-composer-auxbar-countdown-ring"
                viewBox="0 0 14 14"
                aria-hidden="true"
              >
                <circle
                  className="lens-composer-auxbar-countdown-bg"
                  cx="7"
                  cy="7"
                  r={countdownRingRadius}
                />
                <circle
                  className="lens-composer-auxbar-countdown-fg"
                  cx="7"
                  cy="7"
                  r={countdownRingRadius}
                  strokeDasharray={countdownCircumference.toFixed(2)}
                  strokeDashoffset={(
                    countdownCircumference *
                    (1 - countdownFraction)
                  ).toFixed(2)}
                />
              </svg>
            )}
            <span>{formatCountdown(remainingSec)}</span>
          </span>
        ) : null
      }
      pager={
        <AuxActionCardPager
          index={queueIndex}
          count={queueCount}
          onPrev={onPrev}
          onNext={onNext}
          prevLabel="Previous request"
          nextLabel="Next request"
          pendingFocusRef={pendingPagerFocusRef}
          className="lens-composer-auxbar-pager"
          countClassName="lens-composer-auxbar-pager-count"
          buttonClassName="lens-composer-auxbar-icon-btn"
          iconClassName="lens-composer-icon-sm"
        />
      }
      actions={
        hasExpandableDetails ? (
          <IconButton
            type="button"
            variant="ghost"
            size="icon-xs"
            onClick={() => setDetailsOpen((open) => !open)}
            className="lens-composer-auxbar-icon-btn"
            aria-expanded={detailsOpen}
            aria-label={detailsOpen ? "Collapse details" : "Expand details"}
            title={detailsOpen ? "Collapse details" : "Show full details"}
          >
            <ChevronDown
              className="lens-composer-icon-sm lens-composer-auxbar-expand-chevron"
              data-open={detailsOpen ? "true" : "false"}
            />
          </IconButton>
        ) : null
      }
    >

      {hasExpandableDetails && (
        <div
          className="lens-composer-auxbar-details"
          data-open={detailsOpen ? "true" : "false"}
        >
          <div className="lens-composer-auxbar-details-inner u-min-h-0">
            <div className="lens-composer-auxbar-perm-detail-body">
              {!waitingChrome && details?.path && !details.formattedArgs && (
                <div className="lens-composer-auxbar-perm-path u-row">
                  <FileText
                    className="lens-composer-icon-sm u-shrink-0"
                    aria-hidden="true"
                  />
                  <span className="u-truncate">{details.path}</span>
                </div>
              )}
              <pre className="lens-composer-auxbar-perm-pre">
                {details?.formattedArgs
                  ? details.formattedArgs
                  : details?.diffLines && details.diffLines.length > 0
                    ? details.diffLines.map((line, index) => (
                        <span
                          key={index}
                          data-diff-line={waitingChrome ? line.kind : undefined}
                          className={
                            line.kind === "add"
                              ? "lens-composer-auxbar-diff-add"
                              : line.kind === "del"
                                ? "lens-composer-auxbar-diff-del"
                                : undefined
                          }
                        >
                          {line.text}
                          {!waitingChrome && index < details.diffLines!.length - 1 ? "\n" : ""}
                        </span>
                      ))
                    : (
                      <>
                        {waitingChrome && details?.command && <span className="lens-waiting-command-prompt">$ </span>}
                        {details?.command ?? ""}
                      </>
                    )}
              </pre>
            </div>
          </div>
        </div>
      )}

      {kind === "sign-in" ? (
        <div className="lens-composer-auxbar-sign-in">
          {signInUrl && waitingView?.signInHost !== false && (
            <span className="lens-composer-auxbar-sign-in-host">
              <ExternalLink aria-hidden="true" />
              {signInUrl.host}
            </span>
          )}
          <div className="lens-composer-auxbar-answer-actions">
            {signInUrl && (
              openedSignIn ? (
                <span className="lens-composer-auxbar-sign-in-opened">
                  <Check aria-hidden="true" />
                  opened in your browser
                </span>
              ) : userMayAnswer ? (
                <Button
                  key={`${requestIdentity}:open-sign-in`}
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="lens-composer-auxbar-control-btn lens-composer-auxbar-control-btn-primary"
                  disabled={entry.answering}
                  {...guardedButtonProps("open-sign-in", () => {
                    fireUserAction(async () => {
                      if (window.lensElectron?.openExternal) {
                        const result = await window.lensElectron.openExternal(signInUrl.href);
                        if (!result.ok) throw new Error("Could not open sign-in.");
                      } else {
                        window.open(signInUrl.href, "_blank", "noopener,noreferrer");
                      }
                      setOpenedSignIn(true);
                    }, { area: "control", action: "open-sign-in", message: "Could not open sign-in." });
                  })}
                >
                  <ExternalLink aria-hidden="true" />
                  Open sign-in
                </Button>
              ) : null
            )}
            {userMayAnswer ? (
              <>
                {signInUrl && openedSignIn && entry.allowedActions.includes("accept") &&
                  renderActionButton("accept", { icon: <Check aria-hidden="true" /> })}
                <span className="lens-composer-auxbar-perm-spacer" />
                {entry.allowedActions.filter((action) => action !== "accept").map((action) =>
                  renderActionButton(action, { icon: action === "decline" ? <X aria-hidden="true" /> : undefined }),
                )}
              </>
            ) : renderActionButtons()}
          </div>
        </div>
      ) : kind === "form" ? (
        <>
          <div
            ref={fieldsRef}
            className="lens-composer-auxbar-fields"
            data-layout={formLayout ? "form" : "questions"}
          >
            {visibleFormFields.map(({ field, fieldIndex }) => {
              const value = formValues[field.id];
              const otherField = field.otherField;
              const otherValue = otherField ? formValues[otherField.id] : undefined;
              const showDesc = Boolean(field.description && field.description !== field.label);
              return (
                <div key={`${requestIdentity}:${field.id}`} className="lens-composer-auxbar-field">
                  <div className="lens-composer-auxbar-field-head">
                    <span className="lens-composer-auxbar-field-label">
                      {field.label}
                      {field.required && <> <span className="lens-composer-auxbar-field-required">*</span></>}
                    </span>
                    {showDesc && (
                      <span className="lens-composer-auxbar-field-desc">{field.description}</span>
                    )}
                  </div>
                  {(field.type === "single" || field.type === "multi") && field.options ? (
                    <div className="lens-composer-auxbar-field-control">
                      <Choices
                        className="lens-composer-auxbar-field-chips"
                        data-layout={formLayout && field.type === "single" ? "segments" : "cards"}
                        role={field.type === "single" ? "radiogroup" : "group"}
                        aria-label={field.label}
                      >
                        {field.options.map((option, optionIndex) => {
                          const multi = field.type === "multi";
                          const checked = multi ? Array.isArray(value) && value.includes(option.value) : value === option.value;
                          const descriptionId = option.description
                            ? `${idPrefix}-f${fieldIndex}-o${optionIndex}-desc`
                            : undefined;
                          const select = () => updateFormValues((previous) => {
                            if (multi) {
                              const current = previous[field.id];
                              const selected = Array.isArray(current) ? current : [];
                              const next = selected.includes(option.value)
                                ? selected.filter((item) => item !== option.value)
                                : [...selected, option.value];
                              return { ...previous, [field.id]: next };
                            }
                            return {
                              ...previous,
                              [field.id]: option.value,
                              ...(otherField ? { [otherField.id]: "" } : {}),
                            };
                          });
                          return (
                            <button
                              key={`${requestIdentity}:${field.id}:${option.value}`}
                              type="button"
                              role={multi ? "checkbox" : "radio"}
                              aria-checked={checked}
                              aria-label={option.label}
                              aria-describedby={descriptionId}
                              disabled={entry.answering}
                              title={option.description}
                              className="lens-composer-auxbar-chip-choice"
                              {...(multi ? { onClick: select } : guardedButtonProps(`option:${field.id}:${option.value}`, () => {
                                if (waitingView?.answerSingleChoice && formFields.length === 1) {
                                  triggerAction("accept", { [field.id]: option.value });
                                  return;
                                }
                                select();
                              }))}
                            >
                              <span className="lens-composer-auxbar-choice-mark" aria-hidden="true">
                                {multi
                                  ? <Check className="lens-composer-auxbar-chip-check" />
                                  : optionIndex < 26 ? String.fromCharCode(97 + optionIndex) : optionIndex + 1}
                              </span>
                              <span className="lens-composer-auxbar-choice-copy">
                                <span className="lens-composer-auxbar-chip-label">{option.label}</span>
                                {option.description && (
                                  <small id={descriptionId} className="lens-composer-auxbar-chip-desc">
                                    {option.description}
                                  </small>
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </Choices>
                      {otherField && (
                        <div className="lens-composer-auxbar-write-in-actions">
                          <div className="lens-composer-auxbar-write-in">
                            <Input
                              key={`${requestIdentity}:${otherField.id}`}
                              type={otherField.secret ? "password" : "text"}
                              autoComplete={otherField.secret ? "off" : undefined}
                              aria-label={otherField.label}
                              disabled={entry.answering}
                              placeholder={WRITE_IN_PROMPT}
                              className="lens-composer-auxbar-field-input"
                              value={typeof otherValue === "string" ? otherValue : ""}
                              onChange={(event) => {
                                const raw = event.target.value;
                                updateFormValues((previous) => ({
                                  ...previous,
                                  [otherField.id]: raw,
                                  ...(field.type === "single" && raw.trim() ? { [field.id]: undefined } : {}),
                                }));
                              }}
                              onKeyDown={handleFieldEnter}
                            />
                            {inlineAnswer && field.type === "single" && (
                              <IconButton
                                key={`${requestIdentity}:accept-inline`}
                                variant="ghost"
                                size="icon-sm"
                                aria-label="Send"
                                title="Send"
                                disabled={entry.answering || formMissingRequired}
                                {...guardedButtonProps("accept", submitFormAccept)}
                              >
                                <Send aria-hidden="true" />
                              </IconButton>
                            )}
                          </div>
                          {inlineAnswer && field.type === "multi" && formAccept}
                        </div>
                      )}
                    </div>
                  ) : field.type === "bool" && formLayout && typeof presentation?.formPrompt?.initialValues?.[field.id] === "boolean" ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      role="switch"
                      aria-checked={value === true}
                      aria-label={field.label}
                      disabled={entry.answering}
                      className="lens-composer-auxbar-field-switch"
                      onClick={() => updateFormValues((previous) => ({ ...previous, [field.id]: !previous[field.id] }))}
                    />
                  ) : field.type === "bool" ? (
                    <Choices
                      className="lens-composer-auxbar-field-chips"
                      data-layout="segments"
                      role="radiogroup"
                      aria-label={field.label}
                    >
                      {[
                        { val: true, label: "Yes" },
                        { val: false, label: "No" },
                      ].map((choice) => {
                        const checked = value === choice.val;
                        return (
                          <button
                            key={`${requestIdentity}:${field.id}:${choice.label}`}
                            type="button"
                            role="radio"
                            aria-checked={checked}
                            disabled={entry.answering}
                            className="lens-composer-auxbar-chip-choice"
                            onClick={() =>
                              updateFormValues((prev) => ({ ...prev, [field.id]: choice.val }))
                            }
                          >
                            <span className="lens-composer-auxbar-chip-label">{choice.label}</span>
                          </button>
                        );
                      })}
                    </Choices>
                  ) : (
                    <Input
                      key={`${requestIdentity}:${field.id}`}
                      type={field.type === "number" ? "number" : field.secret ? "password" : "text"}
                      autoComplete={field.secret ? "off" : undefined}
                      aria-label={field.label}
                      disabled={entry.answering}
                      placeholder={field.writeIn ? WRITE_IN_PROMPT : (field.description ?? field.label)}
                      className={cn("lens-composer-auxbar-field-input", field.writeIn && "lens-composer-auxbar-standalone-write-in")}
                      value={value === undefined || value === null ? "" : String(value)}
                      onChange={(event) => {
                        const raw = event.target.value;
                        if (field.type === "number") {
                          const parsed = raw.trim() === "" ? undefined : Number(raw);
                          updateFormValues((prev) => ({
                            ...prev,
                            [field.id]:
                              parsed !== undefined && Number.isFinite(parsed) ? parsed : undefined,
                          }));
                        } else {
                          updateFormValues((prev) => ({ ...prev, [field.id]: raw }));
                        }
                      }}
                      onKeyDown={handleFieldEnter}
                    />
                  )}
                </div>
              );
            })}
          </div>
          <div className="lens-composer-auxbar-perm-actions lens-composer-auxbar-answer-actions">
            {pagedQuestions && (
              <AuxActionCardPager
                variant="labeled"
                index={questionPageIndex}
                count={questionPages.length}
                onPrev={
                  isFirstQuestionPage || entry.answering
                    ? undefined
                    : () => setQuestionPage((index) => index - 1)
                }
                onNext={
                  isLastQuestionPage || entry.answering
                    ? undefined
                    : () => setQuestionPage((index) => index + 1)
                }
                prevLabel="Previous"
                nextLabel="Next"
                prevTitle="Previous question"
                nextTitle="Next question"
                countAriaLabel={`Question ${questionPageIndex + 1} of ${questionPages.length}`}
                pendingFocusRef={pendingQuestionPagerFocusRef}
                onPressStart={(dir, input) =>
                  pressGuard.beginPress(
                    requestIdentity,
                    dir === "prev" ? "question-prev" : "question-next",
                    input,
                  )
                }
                canActivate={(dir) =>
                  pressGuard.consumeClick(
                    requestIdentity,
                    dir === "prev" ? "question-prev" : "question-next",
                  )
                }
                className="lens-composer-auxbar-question-pager"
                countClassName="lens-composer-auxbar-pager-count lens-composer-auxbar-question-progress"
                buttonClassName="lens-composer-auxbar-control-btn"
                nextButtonClassName={cn(
                  userMayAnswer && !isLastQuestionPage && "lens-composer-auxbar-control-btn-primary",
                )}
              />
            )}
            {userMayAnswer ? (
              <>
                {pagedQuestions ? isLastQuestionPage && formAccept : !inlineAnswer && formAccept}
                <span className="lens-composer-auxbar-perm-spacer" />
                {entry.allowedActions.includes("decline") &&
                  renderActionButton("decline", { defaultTone: "danger", icon: <X aria-hidden="true" /> })}
              </>
            ) : (
              <>
                {pagedQuestions && <span className="lens-composer-auxbar-perm-spacer" />}
                <span className="lens-composer-auxbar-meta u-shrink-0">
                  Agent will answer
                </span>
              </>
            )}
          </div>
        </>
      ) : (
        <div className="lens-composer-auxbar-perm-actions u-row">
          {!detailsOpen && previewLine ? (
            hasExpandableDetails ? (
              <button
                type="button"
                className="lens-composer-auxbar-perm-oneline"
                onClick={() => setDetailsOpen(true)}
                title={previewLine}
              >
                {previewLine}
              </button>
            ) : (
              <span
                className="lens-composer-auxbar-perm-oneline"
                title={previewLine}
              >
                {previewLine}
              </span>
            )
          ) : (
            <span className="lens-composer-auxbar-perm-spacer" />
          )}
          <div className={cn("lens-composer-auxbar-control-actions u-row u-shrink-0", waitingChrome && "lens-composer-auxbar-answer-actions")}>
            {approvedRowActions ? (
              <>
                {renderActionButtons([approvedRowActions.allow])}
                {waitingView?.alwaysAction}
                <span className="lens-composer-auxbar-perm-spacer" />
                {renderActionButtons([approvedRowActions.deny])}
              </>
            ) : (
              <>
                {renderActionButtons()}
                {waitingView?.alwaysAction}
              </>
            )}
          </div>
        </div>
      )}
    </AuxActionCardFrame>
  );
}

type PrimaryKind =
  "queued" | "working" | "terminal" | "changes" | "files" | "transcript";

interface PrimaryState {
  kind: PrimaryKind;
  label: string;
  meta?: string;
  title?: string;
}

function getPrimaryState({
  elapsed,
  files,
  inFlight,
  modifiedFiles,
  pending,
  runningTerminals,
  showWorkingState,
}: {
  elapsed: number;
  files: FileBlock[];
  inFlight: boolean;
  modifiedFiles: FileBlock[];
  pending: PendingMessage[];
  runningTerminals: ToolCallChip[];
  showWorkingState: boolean;
}): PrimaryState {
  if (pending.length > 0) {
    const first = pending[0];
    return {
      kind: "queued",
      label: first.content,
      meta: "queued",
      title: first.content,
    };
  }

  if (runningTerminals.length > 0) {
    const first = runningTerminals[0];
    const command = terminalLabel(first);
    return {
      kind: "terminal",
      label: command,
      meta:
        runningTerminals.length === 1
          ? `running for ${formatDuration(elapsed)}`
          : `${runningTerminals.length} terminals`,
      title: command,
    };
  }

  if (showWorkingState && inFlight) {
    return {
      kind: "working",
      label: `Working for ${formatDuration(elapsed)}`,
      meta: "agent active",
    };
  }

  if (modifiedFiles.length > 0) {
    return {
      kind: "changes",
      label: `${modifiedFiles.length} file${modifiedFiles.length === 1 ? "" : "s"} changed`,
      meta: "+0 -0",
    };
  }

  if (files.length > 0) {
    return {
      kind: "files",
      label: `${files.length} file${files.length === 1 ? "" : "s"} in context`,
      meta: formatTokenTotal(files),
    };
  }

  return {
    kind: "transcript",
    label: "Show transcript",
  };
}

function AuxIcon({ state }: { state: PrimaryKind }) {
  const cls = "lens-composer-icon lens-composer-muted u-shrink-0";
  if (state === "queued") return <Forward className={cls} />;
  if (state === "terminal") return <Terminal className={cls} />;
  if (state === "changes" || state === "files")
    return <FileText className={cls} />;
  if (state === "working")
    return <Spinner className={cn(cls, "lens-composer-spin")} />;
  return <ChevronRight className={cls} />;
}

function AuxDetails({
  files,
  modifiedFiles,
  runningTerminals,
}: {
  files: FileBlock[];
  modifiedFiles: FileBlock[];
  runningTerminals: ToolCallChip[];
}) {
  return (
    <div className="lens-composer-auxbar-detail-body u-stack u-gap-2 u-scroll-y">
      {runningTerminals.length > 0 && (
        <section className="u-stack u-gap-1">
          <div className="lens-composer-auxbar-section-title">
            Running terminals
          </div>
          {runningTerminals.map((terminal) => (
            <div
              key={terminal.id}
              className="lens-composer-auxbar-terminal u-row"
              title={terminalLabel(terminal)}
            >
              <Spinner
                size="sm"
                className="lens-composer-icon-sm lens-composer-muted lens-composer-spin u-shrink-0"
              />
              <span className="u-truncate">{terminalLabel(terminal)}</span>
            </div>
          ))}
        </section>
      )}

      {modifiedFiles.length > 0 && (
        <section className="u-stack u-gap-1">
          <div className="lens-composer-auxbar-section-title">Changes</div>
          <FilePillList files={modifiedFiles} />
        </section>
      )}

      {files.length > 0 && (
        <section className="u-stack u-gap-1">
          <div className="lens-composer-auxbar-section-title">
            Files in context
          </div>
          <FilePillList files={files} />
        </section>
      )}
    </div>
  );
}

function FilePillList({ files }: { files: FileBlock[] }) {
  return (
    <div className="lens-composer-file-pills">
      {files.map((file, index) => {
        const path = file.path ?? "";
        const name = fileNameOf(path) || path || "untitled";
        // A pathless block falls back to the name ("untitled"); two of them would
        // collide on the key, so disambiguate with the index. Real paths stay
        // stable keys.
        return (
          <span
            key={path || `untitled-${index}`}
            title={path}
            className="lens-composer-file-pill"
          >
            <span className="u-truncate">{name}</span>
            {file.tokens != null && (
              <span className="lens-composer-file-pill-tokens u-shrink-0">
                {formatTokens(file.tokens)}
              </span>
            )}
          </span>
        );
      })}
    </div>
  );
}

function terminalLabel(chip: ToolCallChip): string {
  const command = chip.params?.command;
  if (typeof command === "string" && command.trim()) return command;
  try {
    return JSON.stringify(chip.params);
  } catch {
    return chip.name;
  }
}

function formatTokenTotal(files: FileBlock[]): string | undefined {
  const total = files.reduce((sum, file) => sum + (file.tokens ?? 0), 0);
  if (total <= 0) return undefined;
  return formatTokens(total);
}

function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1000).toFixed(0)}k`;
}

export function useElapsed(running: boolean): number {
  const [start, setStart] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (running && start == null) setStart(Date.now());
    if (!running) setStart(null);
  }, [running, start]);

  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running]);

  if (start == null) return 0;
  return Math.max(0, Math.floor((now - start) / 1000));
}
