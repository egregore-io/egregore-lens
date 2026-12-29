import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent } from "react";
import { ArrowRight, ChevronDown, ChevronRight, ChevronUp, PanelRight, Pin, Plus, Settings, X, type LucideIcon } from "lucide-react";
import { withLookedAt } from "@/lib/lookedAt";
import type { AgentReach, ReachableAgent, UnsentWords } from "@/stores/workbench/agentReach";
import { Button, IconButton, Identicon } from "@/ui/design/primitives";
import { AttachmentTray, ComposerDraft, getAgentPeekDraft, PeekMessageBody, peekPreviewSnippet, revokeAttachmentPreview, setAgentPeekDraft, subscribeAgentPeekDraft, SUPPORTED_ATTACHMENT_TOOLTIP, useImageAttachment } from "@/ui/extensions/host";

/** What the person is looking at. It goes along with a message until it is taken away. */
export type LookedAt = Readonly<{ icon: LucideIcon; words: string; title: string; link: string }>;

/** The files of each agent's unsent words. Like the words, they stay when the chat closes. */
const unsentFiles = new Map<string, ComposerDraft>();
const scrollMemory = new Map<string, { scrollTop: number; atEnd: boolean }>();
const filesFor = (key: string) => {
  const known = unsentFiles.get(key);
  if (known) return known;
  const files = new ComposerDraft();
  unsentFiles.set(key, files);
  return files;
};

const nothing = () => () => {};

/**
 * A few lines to an agent over whatever one is doing. Folded, it is the last
 * line and the field; opened, the chat above it. The messages and the way to
 * send are the agent's live chat, the unsent words stay when it closes.
 */
export function SmallChat({ reach, agent, lookedAt, quiet = false, open, visible = true, setOpen, pin, others, back, somebodyElse, openChat, dock, docked = false }: {
  reach: AgentReach; agent: ReachableAgent; lookedAt: LookedAt | null;
  /** It came by itself: the person goes on with what they do. */
  quiet?: boolean;
  open: boolean;
  /** Whether the panel is currently shown (e.g. active right-drawer tab). */
  visible?: boolean;
  setOpen(open: boolean): void;
  /** Absent where there is nothing to hold it for. */
  pin?: Readonly<{ held: boolean; toggle(): void }>;
  /** How many things need the person, at the key that leads to the menu. Null: there is no menu. */
  others: number | null; back(): void; somebodyElse(): void; openChat(): void;
  /** Absent where the page keeps the right rail closed. */
  dock?(unsent: UnsentWords): boolean;
  /** Rendered inside the whole-screen right drawer (drawer header owns title & undock). */
  docked?: boolean;
}) {
  const session = useMemo(() => reach.openSession(agent.key), [reach, agent.key, agent.seat]);
  const read = useCallback(() => session?.getSnapshot() ?? null, [session]);
  const chat = useSyncExternalStore(session?.subscribe ?? nothing, read, read);
  const draftKey = `ease-of-access:${agent.key}`;
  const words = useSyncExternalStore(useCallback((changed) => subscribeAgentPeekDraft(draftKey, changed), [draftKey]), () => getAgentPeekDraft(draftKey));
  const files = filesFor(draftKey);
  const { attachments, attachmentError } = useSyncExternalStore(files.subscribe, files.getSnapshot, files.getSnapshot);
  const box = useImageAttachment({ canAttachImages: true, canAttachFiles: true, draftStore: files });
  const choose = useRef<HTMLInputElement>(null);
  // While files are being chosen in the window of the system, the chat does not step back.
  const [choosing, setChoosing] = useState(false);
  useEffect(() => {
    if (!choosing) return;
    const done = () => setChoosing(false);
    window.addEventListener("focus", done, { once: true });
    return () => window.removeEventListener("focus", done);
  }, [choosing]);
  const [without, setWithout] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [trouble, setTrouble] = useState<string | null>(null);
  const along = lookedAt && without !== lookedAt.link ? lookedAt : null;
  const field = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const { name } = agent;
  const messages = chat?.messages ?? [];
  const last = messages.at(-1);
  const working = chat?.turnActive ?? agent.working;
  const refused = !chat ? "Connecting…" : chat.canSend === false || !chat.send ? chat.cannotSendReason ?? "It takes no messages now" : null;

  useEffect(() => { if (!quiet && visible) field.current?.focus({ preventScroll: true }); }, [agent.key, open, quiet, refused, visible]);
  useLayoutEffect(() => {
    if (!open || !visible) return;
    const saved = scrollMemory.get(agent.key);
    atEnd.current = saved ? saved.atEnd : true;
    if (log.current) {
      if (saved && !saved.atEnd) {
        log.current.scrollTop = saved.scrollTop;
      } else {
        log.current.scrollTop = log.current.scrollHeight;
      }
    }
  }, [agent.key, open, visible]);
  useLayoutEffect(() => {
    if (open && visible && atEnd.current && log.current) {
      log.current.scrollTop = log.current.scrollHeight;
    }
  }, [agent.key, last?.body, last?.id, open, visible, working]);

  const send = async () => {
    const text = words.trim();
    if ((!text && !attachments.length) || sending || refused || !chat?.send) return;
    const outgoing = box.outgoingAttachments;
    const sent = files.takeAttachments(attachments.map(({ id }) => id));
    setSending(true);
    setTrouble(null);
    setAgentPeekDraft(draftKey, "");
    atEnd.current = true;
    try {
      await (outgoing.length ? chat.send(withLookedAt(text, along), outgoing) : chat.send(withLookedAt(text, along)));
      sent.forEach(revokeAttachmentPreview);
    } catch (error) {
      // Restore only the original words, even if the chat closed during delivery.
      files.restoreAttachments(sent);
      const newer = getAgentPeekDraft(draftKey);
      setAgentPeekDraft(draftKey, newer.trim() ? `${words}\n\n${newer}` : words);
      setTrouble(`Not sent: ${error instanceof Error && error.message ? error.message : "the agent could not be reached."}`);
    } finally {
      setSending(false);
      field.current?.focus({ preventScroll: true });
    }
  };
  const keyed = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void send();
  };
  const pinKey = pin && <IconButton variant="ghost" size="icon-sm" className="lens-access-pin" aria-pressed={pin.held} onClick={pin.toggle}
    aria-label={pin.held ? "Let go of this chat" : "Pin this chat"} title={pin.held ? "Pinned: this chat stays open. Press to let go." : "Pin: this chat stays open"}>
    <Pin aria-hidden="true" fill={pin.held ? "currentColor" : "none"} />
  </IconButton>;
  const Along = along?.icon;

  return <section className={`lens-access-chat${docked ? " is-docked" : ""}`} aria-label={`Chat with ${name}`} data-choosing={choosing || undefined} onPaste={box.handlePaste} onDragOver={box.handleDragOver} onDrop={box.handleDrop}>
    {open ? <>
      {!docked ? <header>
        <Identicon seed={agent.seed} /><h2>{name}</h2>
        <Button variant="ghost" size="sm" className="lens-access-to-chat" onClick={openChat}><span>Open chat</span><ChevronRight aria-hidden="true" /></Button>
        {dock && <IconButton variant="ghost" size="icon-sm" aria-label="Dock to right rail" title="Dock to right rail"
          onClick={() => { if (!dock({ text: words, files, clear: () => setAgentPeekDraft(draftKey, "") })) setTrouble(`The chat with ${name} cannot be opened there right now. Try again in a moment.`); }}><PanelRight aria-hidden="true" /></IconButton>}
        {pinKey}
        <IconButton variant="ghost" size="icon-sm" aria-label="Hide the chat" title="Hide the chat" onClick={() => setOpen(false)}><ChevronDown aria-hidden="true" /></IconButton>
      </header> : null}
      <div ref={log} className="lens-access-said" role="log" tabIndex={0} aria-label={`Messages with ${name}`}
        onScroll={({ currentTarget: at }) => {
          if (at.clientHeight === 0 && at.scrollHeight === 0) return;
          atEnd.current = at.scrollHeight - at.scrollTop - at.clientHeight < 28;
          scrollMemory.set(agent.key, { scrollTop: at.scrollTop, atEnd: atEnd.current });
        }}>
        {messages.map(({ id, mine, body, streaming, aside }) => aside ? <p key={id} className="lens-access-aside">{body}</p> : <div key={id} data-mine={mine || undefined}>
          <PeekMessageBody content={body} mine={mine} streaming={streaming} alreadyDecoded />
        </div>)}
        {!messages.length && chat && <p className="lens-access-first">Write the first message</p>}
        {working && <small role="status">Working</small>}
      </div>
    </> : <div className="lens-access-last">
      <button type="button" className="lens-access-who" aria-label={`Somebody else than ${name}`} title="Somebody else" onClick={somebodyElse}><Identicon seed={agent.seed} /></button>
      <button type="button" className="lens-access-line" title="Show the chat" aria-label={`Show the chat with ${name}`} onClick={() => setOpen(true)}>
        {working ? <small>Working</small> : last ? <span>{peekPreviewSnippet(last.body, 240, { alreadyDecoded: true })}</span>
          : <span data-first="">{chat ? "Write the first message" : ""}</span>}
        <ChevronUp aria-hidden="true" />
      </button>
      {pinKey}
    </div>}
    {attachments.length > 0 && <AttachmentTray attachments={attachments} onRemove={box.removeAttachment} />}
    {attachmentError && <p className="lens-access-trouble" role="alert">{attachmentError}</p>}
    {trouble && <p className="lens-access-trouble" role="alert">{trouble}</p>}
    <form className="lens-access-bar" onSubmit={(event: FormEvent) => { event.preventDefault(); void send(); }}>
      {others === null ? <span className="lens-access-gap" /> : <IconButton type="button" variant="ghost" size="icon-sm" aria-label={others ? `Menu, ${others} need you` : "Menu"} title="Menu: needs you, notifications, all agents" onClick={back}>
        <Settings aria-hidden="true" />{others > 0 && <b className="lens-access-count">{others}</b>}
      </IconButton>}
      <input ref={choose} type="file" multiple hidden aria-label="Choose files" onChange={async ({ currentTarget }) => {
        const chosen = [...currentTarget.files ?? []];
        currentTarget.value = "";
        for (const file of chosen) await box.attachImageFile(file);
      }} />
      <IconButton type="button" variant="ghost" size="icon-sm" aria-label="Attach a file" title={SUPPORTED_ATTACHMENT_TOOLTIP} disabled={!!refused} onClick={() => { setChoosing(true); choose.current?.click(); }}><Plus aria-hidden="true" /></IconButton>
      {docked ? (
        <div className="lens-access-field">
          {!words && <span className="lens-access-hint" aria-hidden="true">{refused ?? `Message ${name}`}</span>}
          <textarea ref={field} rows={1} aria-label={`Message ${name}`} placeholder={refused ?? `Message ${name}`} disabled={!!refused} value={words}
            onChange={(event) => { setTrouble(null); setAgentPeekDraft(draftKey, event.target.value); }} onKeyDown={keyed} />
        </div>
      ) : (
        <textarea ref={field} rows={1} aria-label={`Message ${name}`} placeholder={refused ?? `Message ${name}`} disabled={!!refused} value={words}
          onChange={(event) => { setTrouble(null); setAgentPeekDraft(draftKey, event.target.value); }} onKeyDown={keyed} />
      )}
      {along && Along && <button type="button" className="lens-access-along" title={`${name} is told what you are looking at: ${along.title}. Press to leave it out.`}
        aria-label={`Leave out ${along.words}`} onClick={() => { setWithout(along.link); field.current?.focus(); }}>
        <Along aria-hidden="true" />{along.words}<X aria-hidden="true" />
      </button>}
      <IconButton type="submit" variant="ghost" size="icon-sm" className="lens-access-send" aria-label="Send" title="Send" disabled={sending || !!refused || (!words.trim() && !attachments.length)}><ArrowRight aria-hidden="true" /></IconButton>
    </form>
  </section>;
}
