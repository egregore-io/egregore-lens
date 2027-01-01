import { timeOfDay } from "@/ui/design/utils/dayClock";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  CircleHelp,
  Folder,
  MessageSquareWarning,
  Moon,
  PanelRight,
  Pin,
  PinOff,
  SendHorizontal,
  SquareArrowOutUpRight,
  Terminal,
  X,
} from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { JobRoleIcon, jobRoleColorVar } from "@/ui/design/patterns/badges/jobRoleVisuals";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { resolveJobRole, useJobRoles } from "@/stores/workbench/appChrome/jobRolesSettings";
import {
  openScopedPeekSession,
  scopedPeekKey,
  subscribeScopedReferences,
  type AgentPeekLiveState,
  type AgentPeekMessage,
  type AgentPeekWaitingRequest,
  type ReferencePeekData,
} from "../references";
import { useReferenceData } from "./referenceData";
import { scopedPeekLoader } from "./referenceLoaders";
import {
  clearAgentPeekDraft,
  getAgentPeekDraft,
  setAgentPeekDraft,
  subscribeAgentPeekDraft,
} from "./agentPeekDrafts";
import { AgentMark, peerColour, splitPeerAgentName } from "./ReferenceChip";
import { HarnessIcon } from "./HarnessIcon";
import { Picture } from "@/ui/theme-views/Picture";
import { WaveLines } from "@/ui/design/primitives/WaveLines";
import "./agentPeek.css";
import { PeekMessageBody } from "./PeekMessageBody";
import { decodePeekMessageText, peekPreviewSnippet } from "./peekMessageContent";
import { usePeekPin, type PeekActions, type PeekTarget } from "./ReferencePeek";
import { PeekPlace, type PeekParts } from "./PeekPlace";

function clock(when: number | null | undefined): string {
  if (!when) return "";
  const ms = when < 1e12 ? when * 1000 : when;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  if (Date.now() - ms > 24 * 60 * 60 * 1000) return formatRelativeTime(ms);
  return timeOfDay(date);
}

type VisualState = {
  kind: "working" | "waiting" | "online" | "idle" | "offline" | "other";
  label: string;
  tone: "good" | "warn" | "idle" | "off";
};

function resolveVisualState(
  rawState: string | null | undefined,
  waitingRequest: AgentPeekWaitingRequest | null | undefined,
): VisualState | null {
  const normalized = rawState?.trim().toLowerCase() ?? "";
  if (normalized === "offline") {
    return { kind: "offline", label: "Offline", tone: "off" };
  }
  if (
    waitingRequest ||
    normalized === "waiting" ||
    normalized === "needs_input" ||
    normalized === "awaiting_input"
  ) {
    return { kind: "waiting", label: "Needs you", tone: "warn" };
  }
  if (normalized === "working" || normalized === "busy") {
    return { kind: "working", label: "Working", tone: "good" };
  }
  if (normalized === "online" || normalized === "active") {
    return { kind: "online", label: "Online", tone: "good" };
  }
  if (normalized === "idle") {
    return { kind: "idle", label: "Quiet", tone: "idle" };
  }
  if (normalized === "away") {
    return { kind: "offline", label: "Away", tone: "off" };
  }
  if (rawState?.trim()) {
    return { kind: "other", label: rawState.trim(), tone: "idle" };
  }
  return null;
}

function StateBadge({ state }: { state: VisualState }) {
  return (
    <span className="lens-peek-state lens-agent-peek-state" data-tone={state.tone}>
      {state.kind === "working" ? (
        <span className="lens-agent-peek-spin" aria-hidden="true" />
      ) : state.kind === "waiting" ? (
        <MessageSquareWarning className="lens-agent-peek-state-icon" aria-hidden="true" />
      ) : state.kind === "offline" ? (
        <Moon className="lens-agent-peek-state-icon" aria-hidden="true" />
      ) : (
        <span className="lens-agent-peek-dot" data-tone={state.tone} aria-hidden="true" />
      )}
      <span>{state.label}</span>
    </span>
  );
}

export function AgentPeekCard({
  target,
  actions,
  expanded,
  onExpand,
  onClose,
  focusInputRequest = 0,
}: {
  target: Extract<PeekTarget, { kind: "scoped" }> & { style: "agent" };
  actions: PeekActions;
  expanded: boolean;
  onExpand: () => void;
  onClose?: () => void;
  focusInputRequest?: number;
}) {
  const phone = usePhoneLayout();
  const currentKey = () => scopedPeekKey(target.reference.kind, target.entry);
  const peekKey = useSyncExternalStore(subscribeScopedReferences, currentKey, currentKey);
  const peekPin = usePeekPin();
  const session = useMemo(
    () => openScopedPeekSession(target.reference, target.entry, target.scope),
    [target.reference, target.entry, target.scope, peekKey],
  );

  // Fallback to snapshot peek() when the provider has no openPeekSession (e.g. simple test scopes).
  const staticState = useReferenceData<ReferencePeekData>(
    !session ? peekKey : null,
    scopedPeekLoader(target.reference, target.entry, target.scope),
    { abortOnRelease: true, ttlMs: 15_000 },
  );

  const subscribeSession = useCallback(
    (listener: () => void) => (session ? session.subscribe(listener) : () => undefined),
    [session],
  );
  const readSessionSnapshot = useCallback(
    () => (session ? session.getSnapshot() : null),
    [session],
  );
  const liveSnapshot = useSyncExternalStore(subscribeSession, readSessionSnapshot, readSessionSnapshot);

  const fallbackSnapshot: AgentPeekLiveState | null = useMemo(() => {
    if (session || !staticState || staticState.status !== "ready" || staticState.data.type !== "agent") {
      return null;
    }
    return {
      name: staticState.data.name,
      harness: staticState.data.harness,
      jobRole: staticState.data.jobRole ?? null,
      authRole: staticState.data.authRole ?? null,
      state: staticState.data.state,
      work: staticState.data.work,
      messages: staticState.data.messages ?? [],
    };
  }, [session, staticState]);

  const data = liveSnapshot ?? fallbackSnapshot;
  const jobRoles = useJobRoles();
  const resolvedJobRole = resolveJobRole(jobRoles, data?.jobRole);
  const fallbackName = target.entry.label || target.reference.value;

  const subscribeDraft = useCallback(
    (listener: () => void) => subscribeAgentPeekDraft(peekKey, listener),
    [peekKey],
  );
  const readDraft = useCallback(() => getAgentPeekDraft(peekKey), [peekKey]);
  const draft = useSyncExternalStore(subscribeDraft, readDraft, readDraft);

  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [requestBusy, setRequestBusy] = useState(false);
  const [customAnswer, setCustomAnswer] = useState("");
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const chevronRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const stickToBottom = useRef(true);
  const prevExpanded = useRef(expanded);

  useEffect(() => {
    if (!expanded) {
      if (prevExpanded.current) {
        chevronRef.current?.focus({ preventScroll: true });
      }
      prevExpanded.current = false;
      return;
    }
    prevExpanded.current = true;
    stickToBottom.current = true;
    const frame = requestAnimationFrame(() => {
      if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
      if (focusInputRequest > 0) inputRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [expanded, focusInputRequest]);

  // Also focus immediately when focusInputRequest increments while already expanded.
  useEffect(() => {
    if (!expanded || focusInputRequest <= 0) return;
    inputRef.current?.focus({ preventScroll: true });
  }, [expanded, focusInputRequest, data !== null]);

  // Keep transcript scrolled to the latest message as replies stream in.
  const messagesCount = data?.messages.length ?? 0;
  const lastBody = data?.messages[messagesCount - 1]?.body ?? "";
  useEffect(() => {
    if (!expanded || !listRef.current || !stickToBottom.current) return;
    listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [expanded, messagesCount, lastBody]);

  // Reset per-request transient input when request identity changes.
  const waitingRequest = data?.waitingRequest ?? null;
  const waitingId = waitingRequest?.id ?? null;
  useEffect(() => {
    setCustomAnswer("");
    setRequestError(null);
  }, [waitingId]);

  if (!session && (!staticState || staticState.status === "loading")) {
    return <div className="lens-peek-loading" aria-hidden="true" />;
  }

  const name = data?.name ?? fallbackName;
  const { displayName, peerNode } = splitPeerAgentName(name);
  const onOpenMain = data?.openMain ?? actions.openMain ?? (phone ? actions.open : undefined);
  const onOpenRail = phone ? undefined : data?.openRail ?? actions.open;
  const headerPrimaryAction = onOpenMain ?? onOpenRail;

  const triggerOpenMain = () => {
    onClose?.();
    onOpenMain?.();
  };
  const triggerOpenRail = () => {
    onClose?.();
    onOpenRail?.();
  };
  const triggerPrimaryHeader = () => {
    if (!headerPrimaryAction) return;
    onClose?.();
    headerPrimaryAction();
  };

  if (!data) {
    const parts: PeekParts = {
      Mark: headerPrimaryAction ? (
        <button
          type="button"
          className="lens-peek-lead lens-agent-lane-trigger"
          data-lead="avatar"
          aria-label={`Open ${name}’s lane`}
          onClick={triggerPrimaryHeader}
        >
          <AgentMark name={name} />
        </button>
      ) : (
        <span className="lens-peek-lead" data-lead="avatar">
          <AgentMark name={name} />
        </span>
      ),
      Label: "Agent",
      Title: <>
        {headerPrimaryAction ? (
          <button type="button" className="lens-peek-who lens-agent-lane-trigger" title={name} onClick={triggerPrimaryHeader}>
            {displayName}
          </button>
        ) : (
          <span className="lens-peek-who" title={name}>{displayName}</span>
        )}
        {peerNode ? (
          <span className="lens-peek-scope lens-agent-peek-node" data-peer-colour={peerColour(peerNode)} title={`Remote node: ${peerNode}`}>
            @{peerNode}
          </span>
        ) : null}
      </>,
      Facts: null,
      Tools: <div className="lens-agent-peek-ctl">
        {onOpenMain ? (
          <button
            type="button"
            className="lens-agent-peek-icb"
            aria-label="Open in main area"
            title="Open in main area"
            onClick={triggerOpenMain}
          >
            <SquareArrowOutUpRight aria-hidden="true" />
          </button>
        ) : null}
        {onOpenRail ? (
          <button
            type="button"
            className="lens-agent-peek-icb"
            aria-label="Open in right rail"
            title="Open in right rail"
            onClick={triggerOpenRail}
          >
            <PanelRight aria-hidden="true" />
          </button>
        ) : null}
      </div>,
    };
    return (
      <PeekPlace place="peek.agent" title={displayName} parts={parts} className="lens-agent-peek" data-expanded={expanded ? "true" : "false"} nothing="What it says and does cannot be read right now." head={
        <div className="lens-peek-row lens-agent-peek-head">
          <Picture kind="peek" name="agent" className="lens-peek-wave"><WaveLines className="lens-peek-wave" /></Picture>
          {parts.Mark}
          <div className="lens-peek-main">
            <div className="lens-peek-l1">
              {parts.Title}
            </div>
          </div>
          {parts.Tools}
        </div>
      } />
    );
  }

  const visualState = resolveVisualState(data.state, waitingRequest);
  const isOffline = visualState?.kind === "offline";
  const hasSendFn = typeof data.send === "function";
  const composerDisabled = isOffline || data.canSend === false || !hasSendFn;
  const trimmedDraft = draft.trim();
  const messages = data.messages.flatMap((message) => {
    const decoded = message.decoded ? message.body : decodePeekMessageText(message.body);
    if (!decoded || !decoded.trim()) return [];
    return decoded === message.body && message.decoded
      ? [message]
      : [{ ...message, body: decoded, decoded: true }];
  });
  const visibleMessages = phone ? messages.slice(-2) : messages;
  const lastMessage = messages.length > 0 ? messages[messages.length - 1] : null;
  const settledNotice = !waitingRequest ? data.settledNotice ?? null : null;

  const handleExpandAndFocus = () => {
    if (!expanded) onExpand();
    else inputRef.current?.focus({ preventScroll: true });
  };

  const handleSend = async () => {
    if (sending || composerDisabled || !trimmedDraft || !data.send) return;
    const text = trimmedDraft;
    setSending(true);
    setSendError(null);
    clearAgentPeekDraft(peekKey);
    try {
      await data.send(text);
      stickToBottom.current = true;
    } catch (error) {
      // Restore draft only if the user hasn't typed something new in the meantime.
      if (!getAgentPeekDraft(peekKey)) setAgentPeekDraft(peekKey, text);
      setSendError(error instanceof Error && error.message ? error.message : "Could not send message.");
    } finally {
      setSending(false);
    }
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void handleSend();
    }
  };

  const runRequestAction = async (action: (() => Promise<void>) | undefined) => {
    if (!action || requestBusy || waitingRequest?.submitting) return;
    setRequestBusy(true);
    setRequestError(null);
    try {
      await action();
    } catch (error) {
      setRequestError(error instanceof Error && error.message ? error.message : "Could not send response.");
    } finally {
      setRequestBusy(false);
    }
  };

  const submitCustomAnswer = (event: FormEvent) => {
    event.preventDefault();
    const value = customAnswer.trim();
    if (!value || waitingRequest?.kind !== "question") return;
    void runRequestAction(() => waitingRequest.answer?.(value, true) ?? Promise.resolve()).then(() => {
      setCustomAnswer("");
    });
  };

  const expandLabel = expanded
    ? "Collapse"
    : trimmedDraft
      ? "Expand chat (unsent draft)"
      : "Expand chat";

  const placeholder = isOffline
    ? "Offline"
    : data.cannotSendReason
      ? data.cannotSendReason
      : phone ? `Reply to ${displayName}…` : `Message ${name}`;

  const parts: PeekParts = {
    Mark: headerPrimaryAction ? (
      <button
        type="button"
        className="lens-peek-lead lens-agent-lane-trigger"
        data-lead="avatar"
        aria-label={`Open ${name}’s lane`}
        title={onOpenMain ? `Open ${name} in main area` : `Open ${name}’s lane`}
        onClick={triggerPrimaryHeader}
      >
        <Identicon seed={name} />
      </button>
    ) : (
      <span className="lens-peek-lead" data-lead="avatar">
        <Identicon seed={name} />
      </span>
    ),
    Label: "Agent",
    Title: <>
      {headerPrimaryAction ? (
        <button
          type="button"
          className="lens-peek-who lens-agent-lane-trigger"
          title={name}
          onClick={triggerPrimaryHeader}
        >
          {displayName}
        </button>
      ) : (
        <span className="lens-peek-who" title={name}>{displayName}</span>
      )}
      {peerNode ? (
        <span className="lens-peek-scope lens-agent-peek-node" data-peer-colour={peerColour(peerNode)} title={`Remote node: ${peerNode}`}>
          @{peerNode}
        </span>
      ) : null}
    </>,
    Facts: <>
      <div className="lens-agent-peek-subline">
        {visualState ? <StateBadge state={visualState} /> : null}
        {!phone && data.harness ? <HarnessIcon harness={data.harness} /> : null}
      </div>
      {phone ? null : visualState?.kind === "working" && data.liveTool ? (
        <div className="lens-agent-peek-live" title={`Running now: ${data.liveTool.title}`}>
          <span className="lens-agent-peek-spin" aria-hidden="true" />
          <Terminal className="lens-agent-peek-live-icon" aria-hidden="true" />
          <span>{data.liveTool.title}</span>
        </div>
      ) : data.work ? (
        <div className="lens-peek-snip" title={data.work}>
          {data.work}
        </div>
      ) : (
        <div className="lens-peek-snip">Quiet</div>
      )}
    </>,
    Tools: <div className="lens-agent-peek-ctl">
      {!phone && peekPin ? (
        <button
          type="button"
          className="lens-agent-peek-icb"
          aria-label={peekPin.pinned ? "Unpin peek" : "Pin peek"}
          aria-pressed={peekPin.pinned}
          title={peekPin.pinned ? "Unpin peek" : "Pin peek in place"}
          data-pinned={peekPin.pinned ? "true" : undefined}
          onClick={peekPin.togglePin}
        >
          {peekPin.pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
        </button>
      ) : null}
      {onOpenMain && !phone ? (
        <button
          type="button"
          className="lens-agent-peek-icb"
          aria-label="Open in main area"
          title="Open in main area"
          onClick={triggerOpenMain}
        >
          <SquareArrowOutUpRight aria-hidden="true" />
        </button>
      ) : null}
      {onOpenRail ? (
        <button
          type="button"
          className="lens-agent-peek-icb"
          aria-label="Open in right rail"
          title="Open in right rail"
          onClick={triggerOpenRail}
        >
          <PanelRight aria-hidden="true" />
        </button>
      ) : null}
    </div>,
  };
  const head = (
      <div className="lens-peek-row lens-agent-peek-head">
        <Picture kind="peek" name="agent" className="lens-peek-wave"><WaveLines className="lens-peek-wave" /></Picture>
        {parts.Mark}
        <div className="lens-peek-main">
          <div className="lens-peek-l1">
            {parts.Title}
          </div>
          {parts.Facts}
        </div>
        {parts.Tools}
      </div>
  );

  const body = (
    <>
      {!phone && resolvedJobRole ? (
        <div className="lens-agent-peek-roles" data-testid="agent-peek-roles-meta">
          <span className="lens-agent-peek-role-item">
            <span className="lens-agent-peek-role-key">Job role</span>
            <span
              className="lens-agent-peek-role-dot"
              style={{ backgroundColor: jobRoleColorVar(resolvedJobRole.color) }}
              aria-hidden="true"
            />
            <JobRoleIcon
              icon={resolvedJobRole.icon}
              size={11}
              style={{ color: jobRoleColorVar(resolvedJobRole.color) }}
            />
            <span className="lens-agent-peek-role-val">{resolvedJobRole.label}</span>
          </span>
        </div>
      ) : null}

      {!expanded ? (
        <>
          {lastMessage ? (
            <div className="lens-agent-peek-latest-wrap">
              <button
                type="button"
                className="lens-agent-peek-latest"
                data-mine={lastMessage.mine ? "true" : "false"}
                title="Latest message. Expand for the conversation."
                onClick={handleExpandAndFocus}
              >
                <Identicon seed={lastMessage.mine ? "You" : lastMessage.author} className="lens-agent-peek-latest-av" />
                <span className="lens-agent-peek-latest-text">
                  {peekPreviewSnippet(lastMessage.body, 240, { alreadyDecoded: true })}
                </span>
                {lastMessage.when ? <time className="lens-agent-peek-latest-when">{clock(lastMessage.when)}</time> : null}
              </button>
            </div>
          ) : null}
          {settledNotice ? (
            <div className="lens-agent-peek-done" role="status">
              <Check aria-hidden="true" />
              <span>{settledNotice.text}</span>
            </div>
          ) : null}
          {waitingRequest?.kind === "permission" ? (
            <div className="lens-agent-peek-req" title="Wants to run a command">
              <Terminal className="lens-agent-peek-req-icon" aria-hidden="true" />
              <span className="lens-agent-peek-req-ttl is-mono">
                {waitingRequest.command || waitingRequest.title}
              </span>
              <button
                type="button"
                className="lens-agent-peek-icb is-yes"
                aria-label="Allow once"
                title="Allow once"
                disabled={requestBusy || waitingRequest.submitting || !waitingRequest.allowOnce}
                onClick={() => void runRequestAction(waitingRequest.allowOnce)}
              >
                <Check aria-hidden="true" />
              </button>
              <button
                type="button"
                className="lens-agent-peek-icb is-no"
                aria-label="Deny"
                title="Deny"
                disabled={requestBusy || waitingRequest.submitting || !waitingRequest.deny}
                onClick={() => void runRequestAction(waitingRequest.deny)}
              >
                <X aria-hidden="true" />
              </button>
            </div>
          ) : waitingRequest?.kind === "question" ? (
            <button
              type="button"
              className="lens-agent-peek-req is-question"
              title="Question: expand to answer"
              onClick={handleExpandAndFocus}
            >
              <CircleHelp className="lens-agent-peek-req-icon" aria-hidden="true" />
              <span className="lens-agent-peek-req-ttl">{waitingRequest.title}</span>
              <span className="lens-agent-peek-icb" aria-hidden="true">
                <ChevronDown />
              </span>
            </button>
          ) : null}
          {requestError ? (
            <div className="lens-agent-peek-error" role="alert">
              {requestError}
            </div>
          ) : null}
        </>
      ) : (
        <>
          <div
            ref={listRef}
            className="lens-agent-peek-list"
            role="log"
            aria-label={`Conversation with ${name}`}
            onScroll={(event) => {
              const el = event.currentTarget;
              stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
            }}
          >
            {messages.length > 0 ? (
              visibleMessages.map((message: AgentPeekMessage) => message.aside ? (
                <p key={message.id} className="lens-agent-peek-aside">{message.body}</p>
              ) : (
                <div
                  key={message.id}
                  className={message.mine ? "lens-agent-peek-msg is-mine" : "lens-agent-peek-msg"}
                  data-streaming={message.streaming ? "true" : undefined}
                >
                  {!message.mine && (
                    <div className="lens-agent-peek-by">
                      <Identicon seed={message.author || name} />
                      <b>{message.author || displayName}</b>
                      {!phone && message.when ? <time>{clock(message.when)}</time> : null}
                    </div>
                  )}
                  <PeekMessageBody
                    content={message.body}
                    scope={target.scope}
                    mine={message.mine}
                    streaming={message.streaming}
                    alreadyDecoded
                    showCopy
                    whenLabel={message.mine && !phone && message.when ? clock(message.when) : undefined}
                  />
                </div>
              ))
            ) : (
              <div className="lens-agent-peek-empty">No messages yet.</div>
            )}
          </div>

          {settledNotice ? (
            <div className="lens-agent-peek-done" role="status">
              <Check aria-hidden="true" />
              <span>{settledNotice.text}</span>
            </div>
          ) : null}

          {waitingRequest?.kind === "permission" ? (
            <div className="lens-agent-peek-rq">
              <div className="lens-agent-peek-rq-h">
                <Terminal aria-hidden="true" />
                <span>Wants to run a command</span>
              </div>
              <pre className="lens-agent-peek-cmd">
                <span className="lens-agent-peek-cmd-pr">$ </span>
                {waitingRequest.command || waitingRequest.title}
              </pre>
              {waitingRequest.cwd ? (
                <div className="lens-agent-peek-cwd" title={`Runs in ${waitingRequest.cwd}`}>
                  <Folder aria-hidden="true" />
                  <span>{waitingRequest.cwd}</span>
                </div>
              ) : null}
              <div className="lens-agent-peek-acts">
                <button
                  type="button"
                  className="lens-agent-peek-btn is-primary"
                  disabled={requestBusy || waitingRequest.submitting || !waitingRequest.allowOnce}
                  onClick={() => void runRequestAction(waitingRequest.allowOnce)}
                >
                  Allow once
                </button>
                {waitingRequest.alwaysAllow && waitingRequest.alwaysLabel ? (
                  <button
                    type="button"
                    className="lens-agent-peek-btn"
                    title="Saves a Lens rule for this command in this project"
                    disabled={requestBusy || waitingRequest.submitting}
                    onClick={() => void runRequestAction(waitingRequest.alwaysAllow)}
                  >
                    <span>Always for</span>
                    <code>{waitingRequest.alwaysLabel}</code>
                  </button>
                ) : null}
                <button
                  type="button"
                  className="lens-agent-peek-btn is-danger"
                  disabled={requestBusy || waitingRequest.submitting || !waitingRequest.deny}
                  onClick={() => void runRequestAction(waitingRequest.deny)}
                >
                  Deny
                </button>
              </div>
              {requestError ? (
                <div className="lens-agent-peek-error" role="alert">
                  {requestError}
                </div>
              ) : null}
            </div>
          ) : waitingRequest?.kind === "question" ? (
            <div className="lens-agent-peek-rq">
              <div className="lens-agent-peek-rq-h">
                <CircleHelp aria-hidden="true" />
                <span>{waitingRequest.title}</span>
              </div>
              {waitingRequest.text ? <p className="lens-agent-peek-rq-p">{waitingRequest.text}</p> : null}
              {waitingRequest.options.length > 0 ? (
                <div className="lens-agent-peek-opts">
                  {waitingRequest.options.map((option, index) => (
                    <button
                      key={option.key}
                      type="button"
                      className="lens-agent-peek-opt"
                      disabled={requestBusy || waitingRequest.submitting || !waitingRequest.answer}
                      title={option.description ?? undefined}
                      onClick={() => void runRequestAction(() => waitingRequest.answer?.(option.key, false) ?? Promise.resolve())}
                    >
                      <i>{String.fromCharCode(65 + (index % 26))}</i>
                      <span>{option.label}</span>
                    </button>
                  ))}
                </div>
              ) : null}
              {waitingRequest.allowCustom !== false && waitingRequest.answer ? (
                <form className="lens-agent-peek-rp" onSubmit={submitCustomAnswer}>
                  <input
                    aria-label="Write your own answer"
                    placeholder="Something else"
                    value={customAnswer}
                    disabled={requestBusy || waitingRequest.submitting}
                    onChange={(event) => setCustomAnswer(event.target.value)}
                  />
                  <button
                    type="submit"
                    aria-label="Send answer"
                    title="Send answer"
                    disabled={!customAnswer.trim() || requestBusy || waitingRequest.submitting}
                  >
                    <SendHorizontal aria-hidden="true" />
                  </button>
                </form>
              ) : null}
              {requestError ? (
                <div className="lens-agent-peek-error" role="alert">
                  {requestError}
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </>
  );

  const foot = (
    <>
      {expanded ? (
        <>
          {sendError ? (
            <div className="lens-agent-peek-error" role="alert">
              {sendError}
            </div>
          ) : null}

          <form
            className="lens-agent-peek-comp"
            data-disabled={composerDisabled ? "true" : undefined}
            onSubmit={(event) => {
              event.preventDefault();
              void handleSend();
            }}
          >
            <textarea
              ref={inputRef}
              rows={1}
              data-agent-peek-input="true"
              aria-label={`Message ${name}`}
              placeholder={placeholder}
              value={draft}
              disabled={composerDisabled || sending}
              onChange={(event) => {
                setSendError(null);
                setAgentPeekDraft(peekKey, event.target.value);
              }}
              onKeyDown={handleInputKeyDown}
            />
            <button
              type="submit"
              className="lens-agent-peek-send"
              aria-label="Send"
              title={isOffline ? "Agent is offline" : "Send (Enter)"}
              disabled={composerDisabled || sending || !trimmedDraft}
            >
              <ArrowUp aria-hidden="true" />
            </button>
          </form>
        </>
      ) : null}

      {!phone && <button
        ref={chevronRef}
        type="button"
        className="lens-agent-peek-chevron"
        aria-expanded={expanded}
        aria-label={expandLabel}
        title={expandLabel}
        onClick={onExpand}
      >
        {expanded ? <ChevronUp aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}
      </button>}
      {phone && onOpenMain ? <button type="button" className="lens-phone-sheet-primary" onClick={triggerOpenMain}>Open chat</button> : null}
    </>
  );

  return (
    <PeekPlace
      place="peek.agent"
      title={displayName}
      parts={parts}
      className="lens-agent-peek"
      data-expanded={expanded ? "true" : "false"}
      data-has-req={expanded && waitingRequest ? "true" : undefined}
      nothing={!expanded && !lastMessage && !settledNotice && !waitingRequest && "No messages yet."}
      head={head}
      foot={foot}
    >
      {body}
    </PeekPlace>
  );
}
