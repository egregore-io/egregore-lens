import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactElement,
} from "react";
import { ArrowUp, PanelRight, SquareArrowOutUpRight } from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import { useCommentMentions } from "@/ui/features/comments/CommentMentions";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import {
  openScopedChannelPeekSession,
  scopedPeekKey,
  subscribeScopedReferences,
  type ChannelPeekSession,
  type ReferencePeekMessage,
  type ReferenceScope as ReferenceScopeValue,
} from "../references";
import {
  clearAgentPeekDraft,
  getAgentPeekDraft,
  setAgentPeekDraft,
  subscribeAgentPeekDraft,
} from "./agentPeekDrafts";
import { ChannelMark } from "./ReferenceChip";
import { PeekFoot as Foot } from "./PeekFoot";
import { PeekShell } from "./PeekShell";
import { PeekMessageBody } from "./PeekMessageBody";
import { decodePeekMessageText } from "./peekMessageContent";
import type { PeekActions, PeekTarget } from "./ReferencePeek";

function clock(when: number | null | undefined): string {
  if (!when) return "";
  const ms = when < 1e12 ? when * 1000 : when;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  if (Date.now() - ms > 24 * 60 * 60 * 1000) return formatRelativeTime(ms);
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function ChannelMessageRow({
  message,
  expanded,
  scope,
}: {
  message: ReferencePeekMessage;
  expanded: boolean;
  scope: ReferenceScopeValue | null;
}) {
  return (
    <div className="lens-peek-row">
      <span className="lens-peek-lead" data-lead="avatar"><Identicon seed={message.from} /></span>
      <div className="lens-peek-main">
        <div className="lens-peek-l1">
          <span className="lens-peek-who" data-quiet="true">{message.from}</span>
          <span className="lens-peek-when">{clock(message.when)}</span>
        </div>
        <div className="lens-peek-text">
          <PeekMessageBody
            content={message.text}
            scope={scope}
            compact={!expanded}
            showCopy={expanded}
            alreadyDecoded={message.decoded === true}
          />
        </div>
      </div>
    </div>
  );
}

export function ChannelPeekCard({
  target,
  actions,
  expanded,
  onExpand,
  onClose,
  channelFrame,
}: {
  target: Extract<PeekTarget, { kind: "scoped" }> & { style: "channel" };
  actions: PeekActions;
  expanded: boolean;
  onExpand: () => void;
  onClose?: () => void;
  channelFrame?: (body: ReactElement) => ReactElement;
}) {
  const phone = usePhoneLayout();
  const currentKey = () => scopedPeekKey(target.reference.kind, target.entry);
  const peekKey = useSyncExternalStore(subscribeScopedReferences, currentKey, currentKey);
  const [session, setSession] = useState<ChannelPeekSession | null>(null);

  useEffect(() => {
    const opened = openScopedChannelPeekSession(target.reference, target.entry, target.scope);
    opened?.setExpanded?.(expanded);
    setSession(opened);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.reference, target.entry, target.scope, peekKey]);

  useEffect(() => {
    session?.setExpanded?.(expanded);
  }, [session, expanded]);

  const subscribeSession = useCallback(
    (listener: () => void) => (session ? session.subscribe(listener) : () => undefined),
    [session],
  );
  const readSessionSnapshot = useCallback(
    () => (session ? session.getSnapshot() : null),
    [session],
  );
  const data = useSyncExternalStore(subscribeSession, readSessionSnapshot, readSessionSnapshot);

  const subscribeDraft = useCallback(
    (listener: () => void) => subscribeAgentPeekDraft(peekKey, listener),
    [peekKey],
  );
  const readDraft = useCallback(() => getAgentPeekDraft(peekKey), [peekKey]);
  const draft = useSyncExternalStore(subscribeDraft, readDraft, readDraft);

  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const composerDisabled = data?.canSend === false || !data?.send;
  const updateDraft = (text: string) => {
    setSendError(null);
    setAgentPeekDraft(peekKey, text);
  };
  const mentions = useCommentMentions({
    control: data?.mentions,
    value: draft,
    onChange: updateDraft,
    fieldRef: inputRef,
    disabled: composerDisabled || sending,
  });

  const name = target.reference.value;
  if (!data || data.name !== name || data.members == null) return null;

  const trimmedDraft = draft.trim();
  const placeholder = composerDisabled
    ? (data.cannotSendReason ?? "Channel unavailable")
    : `Message #${data.name}…`;

  const handleSend = async () => {
    const sendFn = data.send;
    if (!trimmedDraft || !sendFn || sending || composerDisabled) return;
    const text = trimmedDraft;
    const capturedKey = peekKey;
    setSending(true);
    setSendError(null);
    clearAgentPeekDraft(capturedKey);
    try {
      await sendFn(text);
    } catch (error) {
      if (!getAgentPeekDraft(capturedKey)) setAgentPeekDraft(capturedKey, text);
      setSendError(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
      inputRef.current?.focus({ preventScroll: true });
    }
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentions.handleKeyDown(event)) return;
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void handleSend();
    }
  };

  const visibleMessages = data.messages.flatMap((message) => {
    const decoded = message.decoded ? message.text : decodePeekMessageText(message.text);
    if (!decoded || !decoded.trim()) return [];
    return decoded === message.text && message.decoded
      ? [message]
      : [{ ...message, text: decoded, decoded: true }];
  });
  const last = visibleMessages[visibleMessages.length - 1];
  const senders = [...new Set(visibleMessages.map((message) => message.from))];
  const avatarSeeds = (data.memberNames?.length ? data.memberNames : senders).slice(0, 3);
  const onOpenMain = data.openMain ?? actions.openMain ?? actions.open;
  const onOpenRail = phone ? undefined : data.openRail ?? actions.openRail;
  const card = (
    <PeekShell head={
      <div className="lens-peek-row">
        <span className="lens-peek-lead" data-lead="channel"><ChannelMark /></span>
        <div className="lens-peek-main">
          <div className="lens-peek-l1">
            <span className="lens-peek-who">{data.name}</span>
            <span className="lens-peek-scope">channel</span>
            {last ? <span className="lens-peek-when">{clock(last.when)}</span> : null}
            {onOpenMain || onOpenRail ? (
              <span className="lens-peek-head-actions">
                {onOpenMain ? (
                  <button
                    type="button"
                    className="lens-agent-peek-icb"
                    aria-label="Open in main area"
                    title="Open in main area"
                    onClick={() => { if (phone) onClose?.(); onOpenMain(); }}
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
                    onClick={onOpenRail}
                  >
                    <PanelRight aria-hidden="true" />
                  </button>
                ) : null}
              </span>
            ) : null}
          </div>
          {avatarSeeds.length || data.members != null ? (
            <div className="lens-peek-meta">
              {avatarSeeds.length ? <span className="lens-peek-stack" aria-hidden="true">{avatarSeeds.map((who) => <Identicon key={who} seed={who} />)}</span> : null}
              <span>{data.members} {data.members === 1 ? "member" : "members"}</span>
            </div>
          ) : null}
        </div>
      </div>
    } foot={<>
      {sendError ? (
        <div className="lens-agent-peek-error" role="alert">
          {sendError}
        </div>
      ) : null}
      <form
        className="lens-agent-peek-comp lens-channel-peek-comp"
        data-disabled={composerDisabled ? "true" : undefined}
        onSubmit={(event) => {
          event.preventDefault();
          void handleSend();
        }}
      >
        {mentions.list(<textarea
          {...mentions.fieldProps}
          ref={inputRef}
          rows={1}
          data-channel-peek-input="true"
          aria-label={`Message #${data.name}`}
          placeholder={placeholder}
          value={draft}
          disabled={composerDisabled || sending}
          onChange={(event) => {
            updateDraft(event.target.value);
            mentions.handleChange(event);
          }}
          onKeyDown={handleInputKeyDown}
        />)}
        <button
          type="submit"
          className="lens-agent-peek-send"
          aria-label="Send"
          title={composerDisabled ? (data.cannotSendReason ?? "Channel unavailable") : "Send (Enter)"}
          disabled={composerDisabled || sending || !trimmedDraft}
        >
          <ArrowUp aria-hidden="true" />
        </button>
      </form>
      <Foot actions={phone ? { ...actions, open: onOpenMain } : actions} expanded={expanded} onExpand={onExpand} onClose={onClose} />
    </>}>
      {visibleMessages.length ? (
        <div className="lens-peek-msgs">
          {visibleMessages.map((message, index) => (
            <ChannelMessageRow
              expanded={expanded}
              key={`${message.from}:${message.when ?? index}:${index}`}
              message={message}
              scope={target.scope}
            />
          ))}
        </div>
      ) : (
        <div className="lens-peek-note">No messages yet.</div>
      )}
    </PeekShell>
  );
  return channelFrame ? channelFrame(card) : card;
}
