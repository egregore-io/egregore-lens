import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronLeft,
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
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { formatDuration } from "@/ui/design/utils/duration";
import { Button, IconButton, Input, Spinner } from "@/ui/design/primitives";
import { PretextText } from "@/ui/components/PretextText";
import type { FileBlock, FileManagerState, ToolCallChip } from "@/lib/types";
import { useChatPort } from "@/stores/session/sessions";
import type {
  ControlRequestContract,
  ControlRequestSettledNotice,
} from "@/ui/workbench/contracts";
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
  controlActionFormat,
  controlRequestDetail,
  controlRequestKicker,
  controlRequestTitle,
  normalizeControlRequestDetails,
  selectVisibleControlRequestsForSession,
  userMayAnswerControlRequest,
} from "../controlRequestFormat";
import { ProjectScopeBar } from "./ProjectScopeBar";
import { WorkingDirectoryScopeBar } from "./WorkingDirectoryScopeBar";

/** T-479: the write-in box on every question card, in place of the harness description. */
const WRITE_IN_PROMPT = "Type your own answer...";

type HeldControlPress = {
  requestKey: string;
  action: string;
  released: boolean;
};

type ControlPressGuard = {
  beginPress(requestKey: string, action: string): void;
  consumeClick(requestKey: string, action: string): boolean;
};

export function useHeldControlPressGuard(): ControlPressGuard {
  const heldRef = useRef<HeldControlPress | null>(null);
  const clearTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const scheduleRelease = () => {
      if (!heldRef.current) return;
      heldRef.current.released = true;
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
    window.addEventListener("pointerup", scheduleRelease, true);
    window.addEventListener("mouseup", scheduleRelease, true);
    window.addEventListener("keyup", scheduleRelease, true);
    window.addEventListener("blur", scheduleRelease);
    return () => {
      window.removeEventListener("pointerup", scheduleRelease, true);
      window.removeEventListener("mouseup", scheduleRelease, true);
      window.removeEventListener("keyup", scheduleRelease, true);
      window.removeEventListener("blur", scheduleRelease);
      if (clearTimerRef.current !== null) {
        window.clearTimeout(clearTimerRef.current);
        clearTimerRef.current = null;
      }
    };
  }, []);

  return useMemo<ControlPressGuard>(
    () => ({
      beginPress(requestKey, action) {
        if (clearTimerRef.current !== null) {
          window.clearTimeout(clearTimerRef.current);
          clearTimerRef.current = null;
        }
        heldRef.current = { requestKey, action, released: false };
      },
      consumeClick(requestKey, action) {
        const held = heldRef.current;
        if (
          held !== null &&
          (held.requestKey !== requestKey || held.action !== action)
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
  className?: string;
  forceVisible?: boolean;
  showWorkingState?: boolean;
  transcriptOpen?: boolean;
  onToggleTranscript?: () => void;
}

const SETTLED_RETIRE_MS = 2800;

// TODO(product): rename this surface to ComposerAffordance once the queue
// contract migration settles; it now owns composer controls, not auxiliary chat.
export function AuxiliaryChatBar(props: AuxiliaryChatBarProps) {
  // Queue/Steer is a core composer affordance and can appear on native or
  // plugin-backed lanes. The richer queue/files/terminal strips remain native
  // session affordances and never call session hooks for plugin conversations.
  const contract = useChatContract();
  const pressGuard = useHeldControlPressGuard();
  const [selectedRequestKey, setSelectedRequestKey] = useState<string | null>(
    null,
  );
  const [retiredSettledKey, setRetiredSettledKey] = useState<string | null>(
    null,
  );
  const runtimeQueue =
    contract.addOns.queue.available &&
    contract.addOns.queue.authority === "runtime"
      ? contract.addOns.queue
      : null;
  const sessionBacked =
    contract.addOns.queue.available &&
    contract.addOns.queue.authority !== "runtime";
  const controls = contract.addOns.controlRequests;
  const visibleRequests = useMemo(
    () =>
      !sessionBacked && controls.available
        ? selectVisibleControlRequestsForSession(
            controls.requests,
            contract.core.identity.sessionId ?? null,
          )
        : [],
    [sessionBacked, controls, contract.core.identity.sessionId],
  );
  const settledNotice =
    !sessionBacked && controls.available
      ? (controls.settledNotice ?? null)
      : null;

  useEffect(() => {
    if (!settledNotice || visibleRequests.length > 0) return;
    if (retiredSettledKey === settledNotice.key) return;
    const timer = window.setTimeout(() => {
      setRetiredSettledKey(settledNotice.key);
    }, SETTLED_RETIRE_MS);
    return () => window.clearTimeout(timer);
  }, [settledNotice, visibleRequests.length, retiredSettledKey]);

  if (!sessionBacked) {
    const selectedIndex =
      selectedRequestKey !== null
        ? visibleRequests.findIndex((item) => item.key === selectedRequestKey)
        : -1;
    const activeIndex = selectedIndex >= 0 ? selectedIndex : 0;
    const request = visibleRequests[activeIndex] ?? null;
    const showSettled =
      request === null &&
      settledNotice !== null &&
      retiredSettledKey !== settledNotice.key;
    return (
      <div className={cn("lens-composer-auxbar", props.className)}>
        {request ? (
          <ControlRequestRow
            key={request.key}
            entry={{ ...request, requestId: request.id }}
            presentation={request.presentation}
            respond={request.respond}
            pressGuard={pressGuard}
            queueIndex={activeIndex}
            queueCount={visibleRequests.length}
            onPrev={
              activeIndex > 0
                ? () =>
                    setSelectedRequestKey(
                      visibleRequests[activeIndex - 1]!.key,
                    )
                : undefined
            }
            onNext={
              activeIndex < visibleRequests.length - 1
                ? () =>
                    setSelectedRequestKey(
                      visibleRequests[activeIndex + 1]!.key,
                    )
                : undefined
            }
            onToggleTranscript={props.onToggleTranscript}
            transcriptOpen={props.transcriptOpen ?? false}
          />
        ) : showSettled ? (
          <SettledControlRequestRow
            key={settledNotice.key}
            notice={settledNotice}
          />
        ) : null}
        {runtimeQueue ? <DurableQueueRows queue={runtimeQueue} /> : null}
        {props.children}
        {contract.core.composer.workingDirectory ? (
          <WorkingDirectoryScopeBar directory={contract.core.composer.workingDirectory} />
        ) : null}
      </div>
    );
  }
  return <SessionAuxiliaryChatBar {...props} pressGuard={pressGuard} />;
}

function SessionAuxiliaryChatBar({
  children,
  className,
  forceVisible = false,
  showWorkingState = false,
  transcriptOpen = false,
  onToggleTranscript,
  pressGuard,
}: AuxiliaryChatBarProps & { pressGuard: ControlPressGuard }) {
  const chat = useChatPort();
  const { sessionId } = chat;
  const { inFlight, pendingMessages: pending, toolCalls } = chat;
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
  const visibleControlRequests: ControlRequestEntry[] = useMemo(
    () => selectVisibleControlRequestsForSession(allControlRequests, sessionId),
    [allControlRequests, sessionId],
  );
  const activeControlRequest: ControlRequestEntry | null =
    visibleControlRequests[0] ?? null;

  const hasContent =
    activeControlRequest !== null ||
    pending.length > 0 ||
    runningTerminals.length > 0 ||
    (showWorkingState && inFlight);

  useEffect(() => {
    if (!hasContent) setDetailsOpen(false);
  }, [hasContent]);

  const showTop = hasContent || forceVisible;

  const primary = showTop
    ? getPrimaryState({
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

  const sendQueued = async (message: PendingMessage) => {
    await chat.sendQueuedMessages([message.id]);
  };

  const sendAllQueued = async () => {
    await chat.sendQueuedMessages();
  };

  return (
    <div className={cn("lens-composer-auxbar", className)}>
      {showTop && (
        <>
          {activeControlRequest !== null ? (
            <ControlRequestRow
              key={activeControlRequest.key}
              entry={activeControlRequest}
              pressGuard={pressGuard}
              onToggleTranscript={onToggleTranscript}
              transcriptOpen={transcriptOpen}
              respond={(action) => respondToControlRequest(runtime, activeControlRequest, action)}
            />
          ) : pending.length > 0 ? (
            <div className="lens-composer-auxbar-queue u-stack">
              {pending.map((message) => (
                <QueuedMessageRow
                  key={message.id}
                  canSend
                  message={message}
                  onRemove={() => chat.removeQueuedMessage(message.id)}
                  onSend={() => sendQueued(message)}
                />
              ))}
              {pending.length > 1 && (
                <Button
                  type="button"
                  onClick={sendAllQueued}
                  variant="ghost"
                  size="xs"
                  className="lens-composer-auxbar-send-all"
                  title="Send all queued messages"
                >
                  <Forward className="lens-composer-icon-sm" />
                  <span>Send all</span>
                </Button>
              )}
            </div>
          ) : (
            <div className="lens-composer-auxbar-primary u-row u-gap-2">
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

              <div className="lens-composer-auxbar-actions u-row u-shrink-0">
                {showWorkingState && inFlight && (
                  <Button
                    type="button"
                    onClick={() => chat.stop()}
                    variant="ghost"
                    size="xs"
                    className="lens-composer-auxbar-stop"
                    title="Stop the running turn"
                  >
                    <Square className="lens-composer-icon-sm" />
                    <span>Stop</span>
                  </Button>
                )}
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
          )}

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

      <ProjectScopeBar />
    </div>
  );
}

type RuntimeQueueCapability = Extract<
  ReturnType<typeof useChatContract>["addOns"]["queue"],
  { available: true }
>;

function DurableQueueRows({ queue }: { queue: RuntimeQueueCapability }) {
  if (queue.pendingMessages.length === 0) return null;
  // Claimed/started rows stay visible but are no longer queue-mutable. Reorder
  // only the still-queued subset so a claimed row never enters the runtime CAS.
  const mutableIds = queue.pendingMessages
    .filter(
      (message) =>
        (message.state ?? "queued") === "queued" && message.mode !== "redirect",
    )
    .map((message) => message.id);
  return (
    <div
      className="lens-composer-auxbar-queue u-stack"
      data-testid="durable-command-queue"
    >
      {queue.pendingMessages.map((message) => {
        const mutableIndex = mutableIds.indexOf(message.id);
        return (
          <DurableQueueRow
            key={message.commandId ?? message.clientMessageId ?? message.id}
            message={message}
            redirectMode={queue.redirectMode ?? "none"}
            onCancel={
              queue.cancelQueuedMessage
                ? () => queue.cancelQueuedMessage!(message.id, message.revision)
                : undefined
            }
            onDismiss={
              queue.removeQueuedMessage
                ? () => queue.removeQueuedMessage!(message.id)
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
    </div>
  );
}

function DurableQueueRow({
  message,
  redirectMode,
  onCancel,
  onDismiss,
  onEdit,
  onRedirect,
  onMove,
  canMoveUp,
  canMoveDown,
}: {
  message: PendingMessage;
  redirectMode: "native_steer" | "interrupt_and_send" | "none";
  onCancel?: () => Promise<void> | void;
  onDismiss?: () => Promise<void> | void;
  onEdit?: (content: string) => Promise<void> | void;
  onRedirect?: () => Promise<void> | void;
  onMove?: (offset: -1 | 1) => Promise<void> | void;
  canMoveUp: boolean;
  canMoveDown: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.content);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [dismissing, setDismissing] = useState(false);
  const pendingActionRef = useRef(false);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  const state = message.state ?? "queued";
  const redirected = state === "queued" && message.mode === "redirect";
  const displayState =
    pendingAction === "redirect" || redirected ? "steering" : state;
  const uncertain =
    message.deliveryEvidence === "reconciling" ||
    message.deliveryEvidence === "ack_pending_uncertain" ||
    message.deliveryEvidence === "terminal_uncertain";
  const displayLabel =
    message.deliveryEvidence === "reconciling"
      ? "Reconnecting"
      : uncertain
        ? "Unconfirmed"
        : message.deliveryEvidence === "dispatching"
          ? "Dispatching"
          : message.deliveryEvidence === "sent"
            ? "Sent"
            : durableQueueStateLabel(displayState);
  const mutable = state === "queued" && !redirected;
  const canEdit = mutable && Boolean(onEdit);
  const effectiveEditing = editing && canEdit;
  useEffect(() => {
    if (!canEdit) setEditing(false);
  }, [canEdit]);
  const redirectLabel =
    redirectMode === "interrupt_and_send" ? "Interrupt & send" : "Steer now";
  useEffect(() => {
    setDismissing(false);
    if (state !== "failed" || uncertain || !onDismissRef.current) return;
    const timer = window.setTimeout(() => setDismissing(true), 5_000);
    return () => window.clearTimeout(timer);
  }, [message.id, state, uncertain]);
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
    void runUserAction(action, {
      area: "composer.queue",
      action: name,
      details: { commandId: message.commandId ?? message.id },
      message:
        name === "reorder"
          ? "Queue reorder needs attention."
          : `Could not ${name.replaceAll("_", " ")} queued message.`,
    }).finally(() => {
      pendingActionRef.current = false;
      setPendingAction(null);
    });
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
          aria-label="Edit queued message"
          className="lens-composer-queue-text u-min-w-0 u-flex-1"
          disabled={pendingAction !== null}
          onChange={(event) => setDraft(event.target.value)}
          value={draft}
        />
      ) : (
        <span
          className="lens-composer-queue-text u-min-w-0 u-flex-1"
          title={message.content}
        >
          {message.content}
        </span>
      )}
      <span
        aria-label={`Queue state: ${displayLabel}`}
        className="lens-composer-auxbar-meta lens-composer-queue-state"
        title={message.error ?? displayLabel}
      >
        {displayLabel}
      </span>
      {effectiveEditing ? (
        <>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={pendingAction !== null || !draft.trim()}
            onClick={() => {
              const content = draft.trim();
              if (!canEdit || pendingActionRef.current || !content || !onEdit)
                return;
              invoke(async () => {
                await onEdit(content);
                setEditing(false);
              }, "edit");
            }}
          >
            Save
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={pendingAction !== null}
            onClick={() => {
              setDraft(message.content);
              setEditing(false);
            }}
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
              aria-label="Edit queued message"
              disabled={pendingAction !== null}
              onClick={() => {
                if (!canEdit || pendingActionRef.current) return;
                setDraft(message.content);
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
              title={`${redirectLabel} using the runtime's atomic adapter`}
            >
              {redirectLabel}
            </Button>
          ) : null}
          {onCancel ? (
            <IconButton
              type="button"
              onClick={() => invoke(onCancel, "cancel")}
              disabled={pendingAction !== null}
              variant="ghost"
              size="icon-xs"
              aria-label="Cancel queued message"
            >
              <Trash2 className="lens-composer-icon-sm" />
            </IconButton>
          ) : null}
        </>
      ) : onDismiss ? (
        <IconButton
          type="button"
          onClick={() => void onDismiss()}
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
    ".lens-chat-shell-root, .lens-chat-shell-floating-column, .nexus-conversation",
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

  return (
    <div
      className="lens-composer-auxbar-settled u-row u-gap-2"
      data-settled-state={notice.state}
      role="status"
      aria-live="polite"
    >
      <span
        className="lens-composer-auxbar-settled-icon u-shrink-0"
        data-state={notice.state}
      >
        {icon}
      </span>
      <span className="lens-composer-auxbar-settled-what u-shrink-0">
        {notice.summary}
      </span>
      {notice.state === "tui" && (
        <span className="lens-composer-auxbar-settled-meta u-shrink-0">
          in the terminal
        </span>
      )}
      {notice.detail && (
        <span className="lens-composer-auxbar-settled-of u-min-w-0 u-truncate">
          {notice.detail}
        </span>
      )}
    </div>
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
}: {
  request: ControlRequestContract;
  pressGuard: ControlPressGuard;
  quickActions?: { allow?: string; deny?: string };
  approvalActions?: { allow?: string; deny?: string };
  alwaysAction?: ReactNode;
  submitLabel?: string;
  answerSingleChoice?: boolean;
}) {
  return (
    <ControlRequestRow
      key={request.key}
      entry={{ ...request, requestId: request.id }}
      presentation={request.presentation}
      respond={request.respond}
      pressGuard={pressGuard}
      transcriptOpen={false}
      waitingView={{ quickActions, approvalActions, alwaysAction, submitLabel, answerSingleChoice }}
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
  onToggleTranscript?: () => void;
  transcriptOpen: boolean;
  waitingView?: {
    quickActions?: { allow?: string; deny?: string };
    approvalActions?: { allow?: string; deny?: string };
    alwaysAction?: ReactNode;
    submitLabel?: string;
    answerSingleChoice?: boolean;
  };
}) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const idPrefix = useId();
  const [detailsOpen, setDetailsOpen] = useState(Boolean(waitingView));
  const [openedSignIn, setOpenedSignIn] = useState(false);
  const [formState, setFormState] = useState<{
    requestKey: string;
    values: Record<string, unknown>;
  }>(() => ({
    requestKey: entry.key,
    values: { ...(presentation?.formPrompt?.initialValues ?? {}) },
  }));
  const formValues = useMemo(
    () =>
      formState.requestKey === entry.key
        ? formState.values
        : { ...(presentation?.formPrompt?.initialValues ?? {}) },
    [entry.key, formState, presentation?.formPrompt?.initialValues],
  );
  const updateFormValues = useCallback(
    (updater: (prev: Record<string, unknown>) => Record<string, unknown>) => {
      setFormState((prev) => {
        const base =
          prev.requestKey === entry.key
            ? prev.values
            : { ...(presentation?.formPrompt?.initialValues ?? {}) };
        return { requestKey: entry.key, values: updater(base) };
      });
    },
    [entry.key, presentation?.formPrompt?.initialValues],
  );
  const deadlineAtMs = waitingView ? undefined : presentation?.deadlineAtMs;
  const deadlineMs = presentation?.deadlineMs;
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (deadlineAtMs === undefined) return;
    setNowMs(Date.now());
    const interval = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, [deadlineAtMs]);

  const kind = presentation?.kind ?? (presentation?.formPrompt ? "form" : "permission");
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
    onPointerDown: () => pressGuard.beginPress(entry.key, action),
    onMouseDown: () => pressGuard.beginPress(entry.key, action),
    onKeyDown: (event: ReactKeyboardEvent) => {
      if (event.key === " " || event.key === "Enter") {
        pressGuard.beginPress(entry.key, action);
      }
    },
    onClick: () => {
      if (!pressGuard.consumeClick(entry.key, action)) return;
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
    const label = customLabel ?? (allow ? "Allow once" : deny ? "Deny" : fmt.label);
    const tone = fmt.tone ?? defaultTone;
    const shortcut = waitingView ? undefined : fmt.shortcut;
    return (
      <Button
        key={`${entry.key}:${action}`}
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
    const actions = [waitingView.quickActions.allow, waitingView.quickActions.deny].filter(
      (action): action is string => action !== undefined && entry.allowedActions.includes(action),
    );
    return <div className="lens-waiting-inline-actions">{renderActionButtons(actions)}</div>;
  }

  if (!isPermissionBar) {
    return (
      <div
        ref={rowRef}
        tabIndex={-1}
        className="lens-composer-auxbar-primary u-row u-gap-2"
      >
        <div className="lens-composer-auxbar-control u-min-w-0 u-flex-1 u-row u-gap-2">
          <span className="lens-composer-auxbar-control-kicker u-shrink-0">
            {kicker}
          </span>
          <span className="lens-composer-auxbar-label u-min-w-0 u-truncate">
            {title}
          </span>
          {detail && <span className="lens-composer-auxbar-meta">{detail}</span>}
        </div>
        <div className="lens-composer-auxbar-control-actions u-row u-shrink-0">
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
        </div>
      </div>
    );
  }

  const previewLine = details?.previewLine ?? detail;
  const KickerIcon = kind === "form" ? MessageSquare : Shield;
  const formFields = presentation?.formPrompt?.fields ?? [];
  const { allow, deny } = waitingView?.approvalActions ?? {};
  const approvedRowActions = allow && deny && entry.allowedActions.includes(allow) && entry.allowedActions.includes(deny)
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
  const submitLabel = waitingView?.submitLabel;
  const selectedChoices = submitLabel === "Send"
    ? Object.values(formContent).reduce<number>((count, value) => count + (Array.isArray(value) ? value.length : 0), 0)
    : 0;
  const renderedSubmitLabel = submitLabel && selectedChoices > 0 ? `${submitLabel} ${selectedChoices}` : submitLabel;
  const SubmitIcon = submitLabel === "Send" ? Send : Check;

  return (
    <div
      ref={rowRef}
      tabIndex={-1}
      className="lens-composer-auxbar-perm"
      data-request-key={entry.key}
      data-request-kind={kind}
    >
      {!waitingView && <div className="lens-composer-auxbar-perm-head u-row u-gap-2">
        <span className="lens-composer-auxbar-control-kicker u-shrink-0">
          <KickerIcon className="lens-composer-auxbar-kicker-icon" aria-hidden="true" />
          <span>{kicker}</span>
        </span>
        <span className="lens-composer-auxbar-label u-min-w-0 u-flex-1 u-truncate" title={title}>
          {title}
        </span>
        <div className="lens-composer-auxbar-perm-meta u-row u-shrink-0">
          {remainingSec !== null && (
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
          )}
          {queueCount > 1 && (
            <span className="lens-composer-auxbar-pager">
              <IconButton
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={!onPrev}
                onClick={onPrev}
                className="lens-composer-auxbar-icon-btn"
                aria-label="Previous request"
                title="Previous request"
              >
                <ChevronLeft className="lens-composer-icon-sm" />
              </IconButton>
              <span className="lens-composer-auxbar-pager-count">
                {queueIndex + 1}/{queueCount}
              </span>
              <IconButton
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={!onNext}
                onClick={onNext}
                className="lens-composer-auxbar-icon-btn"
                aria-label="Next request"
                title="Next request"
              >
                <ChevronRight className="lens-composer-icon-sm" />
              </IconButton>
            </span>
          )}
          {hasExpandableDetails && (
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
          )}
        </div>
      </div>}

      {hasExpandableDetails && (
        <div
          className="lens-composer-auxbar-details"
          data-open={detailsOpen ? "true" : "false"}
        >
          <div className="lens-composer-auxbar-details-inner u-min-h-0">
            <div className="lens-composer-auxbar-perm-detail-body">
              {!waitingView && details?.path && !details.formattedArgs && (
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
                          data-diff-line={waitingView ? line.kind : undefined}
                          className={
                            line.kind === "add"
                              ? "lens-composer-auxbar-diff-add"
                              : line.kind === "del"
                                ? "lens-composer-auxbar-diff-del"
                                : undefined
                          }
                        >
                          {line.text}
                          {!waitingView && index < details.diffLines!.length - 1 ? "\n" : ""}
                        </span>
                      ))
                    : (
                      <>
                        {waitingView && details?.command && <span className="lens-waiting-command-prompt">$ </span>}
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
          {signInUrl && (
            <>
              <span className="lens-composer-auxbar-sign-in-host">
                <ExternalLink aria-hidden="true" />
                {signInUrl.host}
              </span>
              {openedSignIn ? (
                <span className="lens-composer-auxbar-sign-in-opened">
                  <Check aria-hidden="true" />
                  opened in your browser
                </span>
              ) : userMayAnswer ? (
                <Button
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
              ) : null}
            </>
          )}
          {renderActionButtons(entry.allowedActions.filter((action) => action !== "accept" || (signInUrl && openedSignIn)))}
        </div>
      ) : kind === "form" ? (
        <>
          <div className="lens-composer-auxbar-fields">
            {formFields.map((field, fieldIndex) => {
              const value = formValues[field.id];
              const otherField = field.otherField;
              const otherValue = otherField ? formValues[otherField.id] : undefined;
              const showDesc = Boolean(field.description && field.description !== field.label);
              return (
                <div key={`${entry.key}:${field.id}`} className="lens-composer-auxbar-field">
                  <div className="lens-composer-auxbar-field-head">
                    <span className="lens-composer-auxbar-field-label">
                      {field.label}
                      {field.required ? " *" : ""}
                    </span>
                    {showDesc && (
                      <span className="lens-composer-auxbar-field-desc">{field.description}</span>
                    )}
                  </div>
                  {field.type === "single" && field.options ? (
                    <div className="lens-composer-auxbar-field-control">
                      <div
                        className="lens-composer-auxbar-field-chips"
                        role="radiogroup"
                        aria-label={field.label}
                      >
                        {field.options.map((opt, optIndex) => {
                          const checked = value === opt.value;
                          const descId = opt.description
                            ? `${idPrefix}-f${fieldIndex}-o${optIndex}-desc`
                            : undefined;
                          return (
                            <button
                              key={`${entry.key}:${field.id}:${opt.value}`}
                              type="button"
                              role="radio"
                              aria-checked={checked}
                              aria-label={opt.label}
                              aria-describedby={descId}
                              disabled={entry.answering}
                              title={opt.description}
                              className="lens-composer-auxbar-chip-choice"
                              {...guardedButtonProps(`option:${field.id}:${opt.value}`, () => {
                                if (waitingView?.answerSingleChoice && formFields.length === 1) {
                                  triggerAction("accept", { [field.id]: opt.value });
                                  return;
                                }
                                updateFormValues((prev) => ({
                                  ...prev,
                                  [field.id]: opt.value,
                                  ...(otherField ? { [otherField.id]: "" } : {}),
                                }));
                              })}
                            >
                              <span className="lens-composer-auxbar-chip-main">
                                {checked && (
                                  <Check
                                    className="lens-composer-auxbar-chip-check"
                                    aria-hidden="true"
                                  />
                                )}
                                <span className="lens-composer-auxbar-chip-label">{opt.label}</span>
                              </span>
                              {opt.description && (
                                <span id={descId} className="lens-composer-auxbar-chip-desc">
                                  {opt.description}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                      {otherField && (
                        <Input
                          key={`${entry.key}:${otherField.id}`}
                          type={otherField.secret ? "password" : "text"}
                          autoComplete={otherField.secret ? "off" : undefined}
                          aria-label={otherField.label}
                          disabled={entry.answering}
                          placeholder={waitingView?.answerSingleChoice ? "Or write an answer" : WRITE_IN_PROMPT}
                          className="lens-composer-auxbar-field-input"
                          value={typeof otherValue === "string" ? otherValue : ""}
                          onChange={(event) => {
                            const raw = event.target.value;
                            updateFormValues((prev) => ({
                              ...prev,
                              [otherField.id]: raw,
                              ...(raw.trim().length > 0 ? { [field.id]: undefined } : {}),
                            }));
                          }}
                          onKeyDown={(event) => {
                            if (
                              event.key === "Enter" &&
                              !event.repeat &&
                              !event.nativeEvent.isComposing &&
                              !formMissingRequired
                            ) {
                              event.preventDefault();
                              submitFormAccept();
                            }
                          }}
                        />
                      )}
                    </div>
                  ) : field.type === "multi" && field.options ? (
                    <div className="lens-composer-auxbar-field-control">
                      <div
                        className="lens-composer-auxbar-field-chips"
                        role="group"
                        aria-label={field.label}
                      >
                        {field.options.map((opt, optIndex) => {
                          const selected = Array.isArray(value) && value.includes(opt.value);
                          const descId = opt.description
                            ? `${idPrefix}-f${fieldIndex}-o${optIndex}-desc`
                            : undefined;
                          return (
                            <button
                              key={`${entry.key}:${field.id}:${opt.value}`}
                              type="button"
                              role="checkbox"
                              aria-checked={selected}
                              aria-label={opt.label}
                              aria-describedby={descId}
                              disabled={entry.answering}
                              title={opt.description}
                              className="lens-composer-auxbar-chip-choice"
                              onClick={() =>
                                updateFormValues((prev) => {
                                  const current = Array.isArray(prev[field.id])
                                    ? [...(prev[field.id] as string[])]
                                    : [];
                                  const next = current.includes(opt.value)
                                    ? current.filter((item) => item !== opt.value)
                                    : [...current, opt.value];
                                  return { ...prev, [field.id]: next };
                                })
                              }
                            >
                              <span className="lens-composer-auxbar-chip-main">
                                {selected && (
                                  <Check
                                    className="lens-composer-auxbar-chip-check"
                                    aria-hidden="true"
                                  />
                                )}
                                <span className="lens-composer-auxbar-chip-label">{opt.label}</span>
                              </span>
                              {opt.description && (
                                <span id={descId} className="lens-composer-auxbar-chip-desc">
                                  {opt.description}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                      {otherField && (
                        <Input
                          key={`${entry.key}:${otherField.id}`}
                          type={otherField.secret ? "password" : "text"}
                          autoComplete={otherField.secret ? "off" : undefined}
                          aria-label={otherField.label}
                          disabled={entry.answering}
                          placeholder={waitingView?.answerSingleChoice ? "Add your own" : WRITE_IN_PROMPT}
                          className="lens-composer-auxbar-field-input"
                          value={typeof otherValue === "string" ? otherValue : ""}
                          onChange={(event) => {
                            const raw = event.target.value;
                            updateFormValues((prev) => ({ ...prev, [otherField.id]: raw }));
                          }}
                          onKeyDown={(event) => {
                            if (
                              event.key === "Enter" &&
                              !event.repeat &&
                              !event.nativeEvent.isComposing &&
                              !formMissingRequired
                            ) {
                              event.preventDefault();
                              submitFormAccept();
                            }
                          }}
                        />
                      )}
                    </div>
                  ) : field.type === "bool" ? (
                    <div
                      className="lens-composer-auxbar-field-chips"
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
                            key={`${entry.key}:${field.id}:${choice.label}`}
                            type="button"
                            role="radio"
                            aria-checked={checked}
                            disabled={entry.answering}
                            className="lens-composer-auxbar-chip-choice"
                            onClick={() =>
                              updateFormValues((prev) => ({ ...prev, [field.id]: choice.val }))
                            }
                          >
                            <span className="lens-composer-auxbar-chip-main">
                              {checked && (
                                <Check
                                  className="lens-composer-auxbar-chip-check"
                                  aria-hidden="true"
                                />
                              )}
                              <span className="lens-composer-auxbar-chip-label">{choice.label}</span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <Input
                      key={`${entry.key}:${field.id}`}
                      type={field.type === "number" ? "number" : field.secret ? "password" : "text"}
                      autoComplete={field.secret ? "off" : undefined}
                      aria-label={field.label}
                      disabled={entry.answering}
                      placeholder={field.writeIn ? WRITE_IN_PROMPT : (field.description ?? field.label)}
                      className="lens-composer-auxbar-field-input"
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
                      onKeyDown={(event) => {
                        if (
                          event.key === "Enter" &&
                          !event.repeat &&
                          !event.nativeEvent.isComposing &&
                          !formMissingRequired
                        ) {
                          event.preventDefault();
                          submitFormAccept();
                        }
                      }}
                    />
                  )}
                </div>
              );
            })}
          </div>
          <div className="lens-composer-auxbar-perm-actions u-row">
            <span className="lens-composer-auxbar-perm-spacer" />
            <div className="lens-composer-auxbar-control-actions u-row u-shrink-0">
              {userMayAnswer ? (
                <>
                  {entry.allowedActions.includes("accept") &&
                    renderActionButton("accept", {
                      onConfirm: submitFormAccept,
                      disabled: formMissingRequired,
                      defaultTone: "primary",
                      label: renderedSubmitLabel,
                      icon: submitLabel && <SubmitIcon aria-hidden="true" />,
                    })}
                  {entry.allowedActions.includes("decline") &&
                    renderActionButton("decline", {
                      defaultTone: "danger",
                      icon: submitLabel === "Submit" ? <X aria-hidden="true" /> : undefined,
                    })}
                </>
              ) : (
                <span className="lens-composer-auxbar-meta u-shrink-0">
                  Agent will answer
                </span>
              )}
            </div>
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
          <div className="lens-composer-auxbar-control-actions u-row u-shrink-0">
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
    </div>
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

function QueuedMessageRow({
  canSend,
  message,
  onRemove,
  onSend,
}: {
  canSend: boolean;
  message: PendingMessage;
  onRemove: () => void;
  onSend: () => Promise<void>;
}) {
  return (
    <div className="lens-composer-queue-row u-row">
      <Forward className="lens-composer-icon-sm lens-composer-muted u-shrink-0" />
      <PretextText
        className="lens-composer-queue-text u-min-w-0 u-flex-1"
        title={message.content}
      >
        {message.content}
      </PretextText>
      {canSend && (
        <Button
          type="button"
          onClick={onSend}
          variant="ghost"
          size="xs"
          className="lens-composer-queue-send"
          title="Steer this queued message into the running turn"
        >
          Steer
        </Button>
      )}
      <IconButton
        type="button"
        onClick={onRemove}
        variant="ghost"
        size="icon-xs"
        className="lens-composer-queue-remove"
        aria-label="Remove queued message"
      >
        <Trash2 className="lens-composer-icon-sm" />
      </IconButton>
    </div>
  );
}

function FilePillList({ files }: { files: FileBlock[] }) {
  return (
    <div className="lens-composer-file-pills">
      {files.map((file, index) => {
        const path = file.path ?? "";
        const name = path.split("/").pop() || path || "untitled";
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

function useElapsed(running: boolean): number {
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
  return Math.floor((now - start) / 1000);
}
