import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  FileText,
  Forward,
  MoreHorizontal,
  Pencil,
  Square,
  Terminal,
  Trash2,
  Zap,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { formatDuration } from "@/ui/design/utils/duration";
import { Button, IconButton, Spinner } from "@/ui/design/primitives";
import { PretextText } from "@/ui/components/PretextText";
import type { FileBlock, FileManagerState, ToolCallChip } from "@/lib/types";
import { useChatPort } from "@/stores/session/sessions";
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
  selectVisibleControlRequestForSession,
  userMayAnswerControlRequest,
} from "../controlRequestFormat";
import { ProjectScopeBar } from "./ProjectScopeBar";
import {
  ComposerFollowUpModeProvider,
  type ComposerFollowUpMode,
} from "./followUpMode";

interface AuxiliaryChatBarProps {
  children?: ReactNode;
  className?: string;
  forceVisible?: boolean;
  showWorkingState?: boolean;
  transcriptOpen?: boolean;
  onToggleTranscript?: () => void;
}

// TODO(product): rename this surface to ComposerAffordance once the queue
// contract migration settles; it now owns composer controls, not auxiliary chat.
export function AuxiliaryChatBar(props: AuxiliaryChatBarProps) {
  // Queue/Steer is a core composer affordance and can appear on native or
  // plugin-backed lanes. The richer queue/files/terminal strips remain native
  // session affordances and never call session hooks for plugin conversations.
  const contract = useChatContract();
  const canSteer = contract.core.composer.steer !== undefined;
  const redirectMode =
    contract.core.composer.redirectMode ?? (canSteer ? "native_steer" : "none");
  const inFlight = contract.core.lifecycle.inFlight;
  const [hasComposerIntent, setHasComposerIntent] = useState(false);
  const [followUpMode, setFollowUpMode] = useState<ComposerFollowUpMode>(
    inFlight && canSteer ? "steer" : "queue",
  );

  useEffect(() => {
    setFollowUpMode(inFlight && canSteer ? "steer" : "queue");
  }, [canSteer, contract.core.identity.chatId, inFlight]);

  const followUpModeRow =
    inFlight && canSteer && hasComposerIntent ? (
      <FollowUpModeRow
        mode={followUpMode}
        onChange={setFollowUpMode}
        redirectMode={redirectMode}
      />
    ) : null;
  const runtimeQueue =
    contract.addOns.queue.available &&
    contract.addOns.queue.authority === "runtime"
      ? contract.addOns.queue
      : null;
  const sessionBacked =
    contract.addOns.queue.available &&
    contract.addOns.queue.authority !== "runtime";
  if (!sessionBacked) {
    return (
      <ComposerFollowUpModeProvider
        mode={followUpMode}
        onIntentChange={setHasComposerIntent}
      >
        <div className={cn("lens-composer-auxbar", props.className)}>
          {followUpModeRow}
          {runtimeQueue ? <DurableQueueRows queue={runtimeQueue} /> : null}
          {props.children}
        </div>
      </ComposerFollowUpModeProvider>
    );
  }
  return (
    <ComposerFollowUpModeProvider
      mode={followUpMode}
      onIntentChange={setHasComposerIntent}
    >
      <SessionAuxiliaryChatBar {...props} followUpModeRow={followUpModeRow} />
    </ComposerFollowUpModeProvider>
  );
}

function SessionAuxiliaryChatBar({
  children,
  className,
  forceVisible = false,
  followUpModeRow,
  showWorkingState = false,
  transcriptOpen = false,
  onToggleTranscript,
}: AuxiliaryChatBarProps & { followUpModeRow: ReactNode }) {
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
  const activeControlRequest: ControlRequestEntry | null = useMemo(
    () => selectVisibleControlRequestForSession(allControlRequests, sessionId),
    [allControlRequests, sessionId],
  );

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
      {followUpModeRow}
      {showTop && (
        <>
          {activeControlRequest !== null ? (
            <ControlRequestRow
              entry={activeControlRequest}
              onToggleTranscript={onToggleTranscript}
              transcriptOpen={transcriptOpen}
              runtime={runtime}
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

function FollowUpModeRow({
  mode,
  onChange,
  redirectMode,
}: {
  mode: ComposerFollowUpMode;
  onChange(mode: ComposerFollowUpMode): void;
  redirectMode: "native_steer" | "interrupt_and_send" | "none";
}) {
  const interruptAndSend = redirectMode === "interrupt_and_send";
  const immediateLabel = interruptAndSend ? "Interrupt & send" : "Steer";
  return (
    <div className="lens-composer-follow-up-mode u-row">
      <span className="lens-composer-follow-up-label">Next message</span>
      <div
        aria-label="Follow-up behavior"
        className="lens-composer-follow-up-options u-row"
        role="group"
      >
        <Button
          aria-label="Use Queue for follow-ups"
          aria-pressed={mode === "queue"}
          className="lens-composer-follow-up-option"
          data-active={mode === "queue" ? "true" : "false"}
          onClick={() => onChange("queue")}
          size="xs"
          title="Queue after the current turn"
          type="button"
          variant="ghost"
        >
          <Forward className="lens-composer-icon-sm" />
          <span>Queue</span>
        </Button>
        <Button
          aria-label={`Use ${immediateLabel} for follow-ups`}
          aria-pressed={mode === "steer"}
          className="lens-composer-follow-up-option"
          data-active={mode === "steer" ? "true" : "false"}
          onClick={() => onChange("steer")}
          size="xs"
          title={
            interruptAndSend
              ? "Interrupt the running turn and send this next"
              : "Steer the running turn now"
          }
          type="button"
          variant="ghost"
        >
          <Zap className="lens-composer-icon-sm" />
          <span>{immediateLabel}</span>
        </Button>
      </div>
      <span className="lens-composer-follow-up-description u-min-w-0 u-truncate">
        {mode === "queue"
          ? "After current turn"
          : interruptAndSend
            ? "Stop current turn, then send"
            : "Redirect current turn"}
      </span>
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
  onEdit,
  onRedirect,
  onMove,
  canMoveUp,
  canMoveDown,
}: {
  message: PendingMessage;
  redirectMode: "native_steer" | "interrupt_and_send" | "none";
  onCancel?: () => Promise<void> | void;
  onEdit?: (content: string) => Promise<void> | void;
  onRedirect?: () => Promise<void> | void;
  onMove?: (offset: -1 | 1) => Promise<void> | void;
  canMoveUp: boolean;
  canMoveDown: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.content);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const pendingActionRef = useRef(false);
  const state = message.state ?? "queued";
  const redirected = state === "queued" && message.mode === "redirect";
  const displayState =
    pendingAction === "redirect" || redirected ? "steering" : state;
  const displayLabel = durableQueueStateLabel(displayState);
  const mutable = state === "queued" && !redirected;
  const redirectLabel =
    redirectMode === "interrupt_and_send" ? "Interrupt & send" : "Steer now";
  const invoke = (action: () => Promise<void> | void, name: string) => {
    if (pendingActionRef.current) return;
    pendingActionRef.current = true;
    setPendingAction(name);
    void runUserAction(action, {
      area: "composer.queue",
      action: name,
      details: { commandId: message.commandId ?? message.id },
      message: `Could not ${name.replaceAll("_", " ")} queued message.`,
    }).finally(() => {
      pendingActionRef.current = false;
      setPendingAction(null);
    });
  };

  return (
    <div className="lens-composer-queue-row u-row" data-state={displayState}>
      <Forward className="lens-composer-icon-sm lens-composer-muted u-shrink-0" />
      {editing ? (
        <input
          aria-label="Edit queued message"
          className="lens-composer-queue-text u-min-w-0 u-flex-1"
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
      {editing ? (
        <>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={pendingAction !== null || !draft.trim()}
            onClick={() => {
              const content = draft.trim();
              if (!content || !onEdit) return;
              invoke(() => onEdit(content), "edit");
              setEditing(false);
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
              onClick={() => setEditing(true)}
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
      ) : null}
    </div>
  );
}

function durableQueueStateLabel(
  state: NonNullable<PendingMessage["state"]> | "steering",
): "Queued" | "Sent" | "Steering" | "Failed" | "Cancelled" {
  if (state === "steering") return "Steering";
  if (state === "started" || state === "completed") return "Sent";
  if (state === "failed") return "Failed";
  if (state === "cancelled") return "Cancelled";
  return "Queued";
}

function ControlRequestRow({
  entry,
  onToggleTranscript,
  transcriptOpen,
  runtime,
}: {
  entry: ControlRequestEntry;
  onToggleTranscript?: () => void;
  transcriptOpen: boolean;
  runtime: ReturnType<typeof useLensRuntime>;
}) {
  const kicker = controlRequestKicker(entry);
  const title = controlRequestTitle(entry);
  const detail = controlRequestDetail(entry);
  const userMayAnswer = userMayAnswerControlRequest(entry);
  return (
    <div className="lens-composer-auxbar-primary u-row u-gap-2">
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
        {userMayAnswer ? (
          entry.allowedActions.map((action) => {
            const fmt = controlActionFormat(entry, action);
            return (
              <Button
                key={action}
                type="button"
                size="xs"
                variant="ghost"
                disabled={entry.answering}
                className={cn(
                  "lens-composer-auxbar-control-btn",
                  fmt.tone === "danger" &&
                    "lens-composer-auxbar-control-btn-danger",
                )}
                onClick={() => {
                  fireUserAction(
                    () => respondToControlRequest(runtime, entry, action),
                    {
                      area: "control",
                      action: "respond",
                      details: {
                        controlAction: action,
                        requestId: entry.requestId,
                        sessionId: entry.sessionId,
                      },
                      message: `Could not answer control request (${fmt.label}).`,
                    },
                  );
                }}
              >
                {fmt.label}
              </Button>
            );
          })
        ) : (
          <span className="lens-composer-auxbar-meta u-shrink-0">
            Agent will answer
          </span>
        )}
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
