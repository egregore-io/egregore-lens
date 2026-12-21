// The Needs you badge (badge Operator 12-16): one pill in the window's
// bottom-right corner for everything that waits on the person, oldest first,
// across projects. It opens up and left into the Projects "Needs you" panel
// and answers each item with the box Lens already draws for it: decisions with
// the Decisions card, live agent prompts and sign-ins with the chat composer's
// request row, an agent's AskUser questions with the chat's AskUser card (or,
// without a question set, a jump into its chat), and a command
// with the exact command, Copy and a checked Done. It replaces the waiting-agent toast:
// a new item shows on the pill for a few seconds instead.
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Copy,
  Diamond,
  FileText,
  Inbox,
  KeyRound,
  LocateFixed,
  MessageSquare,
  Pencil,
  Shield,
  TerminalSquare,
  X,
  type LucideIcon,
} from "lucide-react";
import type { WaitingAgentRequest } from "@/ports/attention";
import type { ControlRequestContract } from "@/ui/workbench/contracts/types";
import { LoadingPlaceholder, StatusBadge } from "@/ui/design/patterns";
import { Button, IconButton, Identicon } from "@/ui/design/primitives";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { requestPluginSurfaceOpen } from "@/plugin/registerManifestPlugins";
import {
  ASK_USER_ELEMENT_TYPE,
  askUserElementType,
  ChatRowRevealContext,
  fireUserAction,
  InteractiveElementCard,
  PhoneNotificationOptIn,
  useAskUserState,
  useHeldControlPressGuard,
  usePhoneNeedsYouPush,
  WaitingControlRequest,
  type AskUserElementPayload,
  type AskUserSet,
  type ChatRowReveal,
  type InteractiveElementInstance,
  type NeedsYouItem,
  type NeedsYouResolveResult,
} from "@/ui/extensions/host";
import { askUserSetOf, useNeedsYouAnswerDoor } from "./needsYouAskUser";
import { useNeedsYouQueue, type NeedsYouNotice, type NeedsYouQueue } from "./useNeedsYouQueue";
import "./projects-dashboard.css";
import "./needsYouBadge.css";

const DecisionOverlayCard = lazy(() =>
  import("./ProjectNeedsYouPanel").then((module) => ({ default: module.DecisionOverlayCard })),
);

/** How long a new item's title stays on the pill before the count returns. */
export const NEEDS_YOU_CUE_MS = 4000;

export type NeedsYouEntry =
  | Readonly<{ key: string; source: "item"; item: NeedsYouItem; openedAtMs: number }>
  | Readonly<{ key: string; source: "waiting"; request: WaitingAgentRequest; openedAtMs: number }>;

type Mark = Readonly<{ icon: LucideIcon; label: string }>;

const WAITING_MARKS: Record<WaitingAgentRequest["kind"], Mark> = {
  command: { icon: Shield, label: "Wants to run a command" },
  edit: { icon: Pencil, label: "Wants to edit a file" },
  permission: { icon: Shield, label: "Permission request" },
  question: { icon: CircleHelp, label: "Question" },
  form: { icon: FileText, label: "Form from an MCP server" },
  "sign-in": { icon: KeyRound, label: "Sign-in needed" },
};

function toMs(value: number): number {
  return value > 0 && value < 1e12 ? value * 1000 : value;
}

function entryMark(entry: NeedsYouEntry): Mark {
  if (entry.source === "waiting") return WAITING_MARKS[entry.request.kind];
  const { item } = entry;
  if (item.type === "decision") return { icon: Diamond, label: "Decision" };
  if (item.type === "conversation") return { icon: MessageSquare, label: "In a conversation" };
  if (item.action?.action_kind === "sign_in") return { icon: KeyRound, label: "Sign in" };
  return { icon: TerminalSquare, label: "Run a command" };
}

/** The one line a pill or a row says for an entry: who, then what. */
export function entryLabel(entry: NeedsYouEntry): string {
  if (entry.source === "waiting") {
    const { request } = entry;
    const what = request.control.presentation?.details?.command ?? request.title;
    return `${request.agent.name} · ${what}`;
  }
  const { item } = entry;
  if (item.type === "decision") return item.reason;
  return item.agent_name ? `${item.agent_name} · ${item.reason}` : item.reason;
}

/** Backend items and live agent prompts, one list, oldest first. */
export function mergeNeedsYouEntries(
  items: readonly NeedsYouItem[],
  requests: readonly WaitingAgentRequest[],
): NeedsYouEntry[] {
  const entries: NeedsYouEntry[] = [
    ...items.map((item) => ({ key: `item:${item.id}`, source: "item" as const, item, openedAtMs: toMs(item.created_at) })),
    ...requests.map((request) => ({ key: `waiting:${request.key}`, source: "waiting" as const, request, openedAtMs: request.openedAtMs })),
  ];
  return entries.sort((a, b) => a.openedAtMs - b.openedAtMs);
}

// Keep the sheet oldest-first. Select a blocking prompt, then the nearest
// expiring question, otherwise the oldest item. Ties retain queue order.
export function phoneLead(entries: readonly NeedsYouEntry[]) {
  let lead = entries[0];
  let earliest = Infinity;
  for (const entry of entries) {
    if (entry.source === "waiting") return entry;
    const expires = entry.item.conversation?.ask_user?.expires_at;
    if (expires && expires > 0 && toMs(expires) < earliest) {
      earliest = toMs(expires);
      lead = entry;
    }
  }
  return lead;
}

const facets = Array.from({ length: 24 }, (_, index) => {
  const t = index / 23;
  return `M ${187 + t * 140} -10 L ${288 + t * 32} ${48 - 54 * t} L 399 ${-15 + 97 * t}`;
}).join(" ");

function PhoneRequestStrip({ entry, total, now, onOpen }: {
  entry: NeedsYouEntry; total: number; now: number; onOpen(): void;
}) {
  const name = entry.source === "waiting" ? entry.request.agent.name : entry.item.agent_name;
  const title = entry.source === "waiting" ? entry.request.title : entry.item.reason;
  const age = shortAge(entry.openedAtMs, now);
  return (
    <button type="button" className="lens-request-strip" aria-haspopup="dialog"
      aria-label={`Needs you: ${total} · ${name ? name + " · " : ""}${title} · ${age}`} onClick={onOpen}>
      <svg className="lens-request-facets" aria-hidden="true" viewBox="0 0 390 44" preserveAspectRatio="none">
        <path d={facets} />
      </svg>
      <svg className="lens-request-sweep" aria-hidden="true">
        <rect x="0.8" y="0.8" width="100%" height="100%" pathLength="100" />
      </svg>
      <span className="lens-request-count"><b>{total}</b>{total === 1 ? "needs" : "need"} you</span>
      {name && <span className="lens-request-avatar" aria-hidden="true"><Identicon seed={name} /></span>}
      <span className="lens-request-summary">{name && <><b>{name}</b> · </>}{title}</span>
      <span className="lens-request-age">{age}</span>
      <ChevronDown size={15} aria-hidden="true" />
    </button>
  );
}

function useAgeClock(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const interval = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(interval);
  }, [active]);
  return now;
}

function shortAge(openedAtMs: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - openedAtMs) / 60_000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function KindMark({ mark }: { mark: Mark }) {
  const Icon = mark.icon;
  return (
    <span className="lens-waiting-kind" role="img" aria-label={mark.label} title={mark.label}>
      <Icon aria-hidden="true" />
    </span>
  );
}

/** The waiting row's head: kind mark, avatar and agent, title, age. */
function RowHead({ entry, item, title, mono, now }: {
  entry: NeedsYouEntry;
  item: NeedsYouItem;
  title: string;
  mono?: boolean;
  now: number;
}) {
  return (
    <div className="lens-needs-you-row-head">
      <KindMark mark={entryMark(entry)} />
      {item.agent_name ? (
        <span className="lens-needs-you-agent">
          <span className="lens-waiting-avatar" aria-hidden="true"><Identicon seed={item.agent_name} /></span>
          {item.agent_name}
        </span>
      ) : null}
      <span className="lens-waiting-title" data-mono={mono || undefined} title={title}>{title}</span>
      <span className="lens-waiting-age" title={formatRelativeTime(entry.openedAtMs)}>{shortAge(entry.openedAtMs, now)}</span>
    </div>
  );
}

function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="lens-needs-you-command">
      <code>{command}</code>
      <IconButton
        variant="ghost"
        size="icon-xs"
        aria-label={copied ? "Copied" : "Copy command"}
        title={copied ? "Copied" : "Copy command"}
        onClick={() => fireUserAction(async () => {
          await navigator.clipboard.writeText(command);
          setCopied(true);
        }, { area: "needs-you", action: "copy-command", message: "Could not copy the command." })}
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      </IconButton>
    </div>
  );
}

/** A cleared Done, shown on its row for a moment before the panel moves on. */
export const NEEDS_YOU_DONE_HOLD_MS = 1500;

type DoneOutcome = Readonly<{ entry: NeedsYouEntry; result: NeedsYouResolveResult }>;

function DoneResult({ result }: { result: NeedsYouResolveResult }) {
  const verified = result.verification?.status === "verified";
  const detail = verified ? result.verification?.detail?.trim() : "";
  return (
    <div className="lens-needs-you-done" role="status">
      <span className="lens-needs-you-done-line" data-verified={verified || undefined}>
        <Check aria-hidden="true" />
        {verified ? "Verified" : "Done, not verified"}
        {detail ? <span className="lens-needs-you-done-detail">{detail}</span> : null}
      </span>
      {!result.agent_notified && result.agent_notify_error ? (
        <span className="lens-needs-you-done-note">
          {result.agent_notify_error ? `Agent not notified: ${result.agent_notify_error}` : "Agent not notified"}
        </span>
      ) : null}
    </div>
  );
}

/**
 * A command (or a general ask) for the person: the exact command, Copy, Done.
 * Lens has no box for this (revision 4's row). Done is checked: a failed
 * check keeps the item, says why and offers "Mark done anyway".
 */
function ActionRow({ entry, item, queue, now, outcome, onCleared }: {
  entry: NeedsYouEntry;
  item: NeedsYouItem;
  queue: NeedsYouQueue;
  now: number;
  outcome: NeedsYouResolveResult | null;
  onCleared(outcome: DoneOutcome): void;
}) {
  const command = item.action?.command?.trim() || null;
  const cwd = item.action?.cwd?.trim() || null;
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const done = (force: boolean) => {
    if (!queue.resolve) return;
    setBusy(true);
    fireUserAction(async () => {
      try {
        const result = await queue.resolve!({ id: item.id, resolution_reason: "done", ...(force ? { force: true } : {}) });
        if (result.cleared) {
          onCleared({ entry, result });
        } else if (result.verification?.status === "failed") {
          setFailed(result.verification.detail?.trim() || "The check did not pass.");
        }
      } finally {
        setBusy(false);
      }
    }, { area: "needs-you", action: force ? "done-anyway" : "done", message: "Could not mark it done." });
  };
  return (
    <div className="lens-needs-you-row" data-kind={command ? "command" : "general"}>
      <RowHead entry={entry} item={item} title={item.reason} now={now} />
      <div className="lens-needs-you-row-detail">
        {item.detail && item.detail !== item.reason ? <p className="lens-needs-you-ask">{item.detail}</p> : null}
        {command ? <CopyCommand command={command} /> : null}
        {outcome ? <DoneResult result={outcome} /> : failed ? (
          <p className="lens-needs-you-check-failed" role="alert">
            <X aria-hidden="true" />
            <span>Not done yet: {failed}</span>
          </p>
        ) : null}
        {outcome ? null : (
          <div className="lens-needs-you-actions">
            {cwd ? (
              <span className="lens-waiting-parent-chip" title="Working folder"><span>{cwd}</span></span>
            ) : null}
            <span className="lens-waiting-spacer" />
            <span className="lens-needs-you-done-buttons">
              {queue.resolve && failed ? (
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={busy}
                  title="Clear it without the check; the agent is still told"
                  onClick={() => done(true)}
                >
                  Mark done anyway
                </Button>
              ) : null}
              {queue.resolve ? (
                <Button
                  variant="primary"
                  size="xs"
                  disabled={busy}
                  title={failed ? "Check again" : "Check it and mark it done; the agent is told"}
                  onClick={() => done(false)}
                >
                  {failed ? "Check again" : "Done"}
                </Button>
              ) : null}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

/** A backend sign-in ask, drawn by the chat composer's sign-in row. */
function signInControl(item: NeedsYouItem, queue: NeedsYouQueue): ControlRequestContract {
  return {
    id: `${item.id}:${item.revision}`,
    key: `needs-you:${item.id}`,
    purpose: "needs_you_sign_in",
    targetId: item.agent_id || null,
    sessionId: null,
    audience: "user",
    instructions: item.detail || item.reason,
    allowedActions: queue.resolve ? ["accept", "decline"] : [],
    metadata: {},
    placement: "dock",
    resolution: null,
    presentation: {
      kind: "sign-in",
      kicker: item.agent_name || "Sign in",
      title: item.reason,
      actionLabels: { accept: "Done", decline: "Cancel" },
      actionTones: { accept: "primary", decline: "danger" },
      ...(item.action?.sign_in_url ? { signInUrl: item.action.sign_in_url } : {}),
    },
    respond: async (action) => {
      await queue.resolve?.({
        id: item.id,
        ...(action === "decline" ? { dismiss: true, resolution_reason: "declined" } : { resolution_reason: "signed in" }),
      });
    },
  };
}

function SignInRow({ item, queue, onOpened }: { item: NeedsYouItem; queue: NeedsYouQueue; onOpened(): void }) {
  const pressGuard = useHeldControlPressGuard();
  const control = useMemo(() => signInControl(item, queue), [item, queue]);
  const canOpenSession = Boolean(resolveSignInSessionTarget(item));
  return (
    <div className="lens-needs-you-signin-card">
      <WaitingControlRequest request={control} pressGuard={pressGuard} layout="composer" />
      {canOpenSession ? (
        <div className="lens-needs-you-open-chat">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => jumpToConversation(item, onOpened)}
          >
            <LocateFixed aria-hidden="true" />
            Open session to sign in
          </Button>
        </div>
      ) : null}
    </div>
  );
}

let landing = 0;

function resolveSignInSessionTarget(item: NeedsYouItem): {
  agent: string;
  agentId: string | null;
  sessionId: string | null;
  gatewayUrl: string;
} | null {
  const meta = item.metadata ?? {};
  const metaAgentName = typeof meta.agentName === "string" ? meta.agentName.trim() : "";
  const metaAgentId = typeof meta.agentId === "string" ? meta.agentId.trim() : "";
  const metaSessionId = typeof meta.sessionId === "string" ? meta.sessionId.trim() : "";
  const agent = (item.conversation?.agent_name || metaAgentName || item.agent_name || "").trim();
  if (!agent) return null;
  const agentId = (item.conversation?.agent_id || metaAgentId || item.agent_id || "").trim() || null;
  const sessionId = (item.conversation?.session_id || metaSessionId || "").trim() || null;
  const gatewayUrl = (item.conversation?.gateway_url || item.action?.gateway_url || "").trim();
  return { agent, agentId, sessionId, gatewayUrl };
}

/** Open the agent's chat at the message that asked (it flashes there), or its session/DM. */
export function openConversationAt(item: NeedsYouItem): boolean {
  const conversation = item.conversation;
  const resolved = resolveSignInSessionTarget(item);
  if (!resolved) return false;
  const { agent, agentId, sessionId, gatewayUrl } = resolved;
  landing += 1;
  const focus = conversation?.message_id ? { focusMessage: conversation.message_id, focusLanding: landing } : {};
  // The item's own Gateway when it names one, never silently the connected one.
  const gateway = gatewayUrl ? { gatewayUrl } : {};
  const params = sessionId
    ? {
        mode: "session",
        target: agent,
        ...(agentId ? { agentId } : {}),
        sessionId,
        ...gateway,
        ...focus,
      }
    : { mode: "dm", target: agent, ...gateway, ...focus };
  return requestPluginSurfaceOpen("lens.nexus", "nexus-conversation", params, agent);
}

function OpenChatButton({ item, onOpened }: { item: NeedsYouItem; onOpened(): void }) {
  return (
    <div className="lens-needs-you-open-chat">
      <Button variant="ghost" size="xs" onClick={() => jumpToConversation(item, onOpened)}>
        <LocateFixed aria-hidden="true" />
        Open chat at this question
      </Button>
    </div>
  );
}

function jumpToConversation(item: NeedsYouItem, onOpened: () => void) {
  fireUserAction(() => {
    if (!openConversationAt(item)) throw new Error("The chat can't be opened in this window.");
    onOpened();
  }, { area: "needs-you", action: "open-chat", message: "Could not open the chat." });
}

/**
 * The agent's AskUser question set, drawn by the chat's own AskUser card in
 * its docked frame (badge C2). Answers go out as the direct chat's do; the
 * reply clears the item server-side. Without a reachable agent on the item's
 * Gateway the card is display only, says why, and the jump is the way to answer.
 */
function AskUserConversation({ item, set, queue, onOpened }: {
  item: NeedsYouItem;
  set: AskUserSet;
  queue: NeedsYouQueue;
  onOpened(): void;
}) {
  const door = useNeedsYouAnswerDoor(item);
  const agentName = item.conversation?.agent_name || item.agent_name || "Agent";
  const { refetch, resolve } = queue;
  const send = door.send;
  const instance = useMemo<InteractiveElementInstance<AskUserElementPayload>>(() => ({
    id: set.setId,
    type: ASK_USER_ELEMENT_TYPE,
    ownerKey: `needs-you:${item.id}`,
    rowId: item.conversation?.message_id || item.id,
    mode: set.mode,
    host: {
      ownerLabel: agentName,
      ...(send ? {
        sendPrompt: async (text: string) => {
          await send(text);
          refetch();
        },
      } : {}),
    },
    payload: { set, agentName, resolution: null },
  }), [agentName, item.conversation?.message_id, item.id, refetch, send, set]);
  const { phase } = useAskUserState(instance);
  // The card's own Dismiss is local, as in the chat; here it also takes the item off the list.
  useEffect(() => {
    if (phase !== "decline" || !resolve) return;
    fireUserAction(
      () => resolve({ id: item.id, dismiss: true, resolution_reason: "dismissed" }),
      { area: "needs-you", action: "dismiss-question", message: "Could not dismiss the question." },
    );
  }, [item.id, phase, resolve]);
  const reveal = useMemo<ChatRowReveal>(() => ({
    reveal: () => jumpToConversation(item, onOpened),
    subscribe: () => () => {},
  }), [item, onOpened]);
  return (
    <div className="lens-needs-you-askuser" data-kind="conversation">
      <ChatRowRevealContext.Provider value={reveal}>
        <InteractiveElementCard instance={instance} type={askUserElementType} />
      </ChatRowRevealContext.Provider>
      {door.reason && phase === "pending" ? (
        <p className="lens-needs-you-askuser-note" role="note">{door.reason} Open the chat to answer.</p>
      ) : null}
      <OpenChatButton item={item} onOpened={onOpened} />
    </div>
  );
}

function ConversationRow({ entry, item, queue, now, onOpened }: {
  entry: NeedsYouEntry;
  item: NeedsYouItem;
  queue: NeedsYouQueue;
  now: number;
  onOpened(): void;
}) {
  const set = useMemo(() => askUserSetOf(item.conversation?.ask_user), [item.conversation?.ask_user]);
  if (set) return <AskUserConversation item={item} set={set} queue={queue} onOpened={onOpened} />;
  // No question set (a plain message, or only a set id): the quoted ask and the jump.
  return (
    <div className="lens-needs-you-row" data-kind="conversation">
      <RowHead entry={entry} item={item} title={item.reason} now={now} />
      <div className="lens-needs-you-row-detail">
        {item.detail ? <p className="lens-needs-you-ask">“{item.detail}”</p> : null}
      </div>
      <OpenChatButton item={item} onOpened={onOpened} />
    </div>
  );
}

function WaitingRow({ request }: { request: WaitingAgentRequest }) {
  const pressGuard = useHeldControlPressGuard();
  return (
    <WaitingControlRequest
      request={request.control}
      pressGuard={pressGuard}
      layout="composer"
      approvalActions={request.quickActions}
      submitLabel={request.kind === "form" ? "Submit" : request.kind === "question" ? "Send" : undefined}
      answerSingleChoice={request.kind === "question"}
    />
  );
}

function EntryBody({ entry, queue, now, onOpened, outcome, onCleared }: {
  entry: NeedsYouEntry;
  queue: NeedsYouQueue;
  now: number;
  onOpened(): void;
  outcome: NeedsYouResolveResult | null;
  onCleared(outcome: DoneOutcome): void;
}) {
  if (entry.source === "waiting") return <WaitingRow key={entry.key} request={entry.request} />;
  const { item } = entry;
  if (item.type === "decision" && item.decision) {
    return (
      <Suspense fallback={<LoadingPlaceholder className="lens-projects-decisions-note" label={`Loading ${item.decision.ref}…`} />}>
        <DecisionOverlayCard key={entry.key} decisionRef={item.decision.ref} projectId={item.project_id} allPages showStates />
      </Suspense>
    );
  }
  if (item.type === "conversation") return <ConversationRow entry={entry} item={item} queue={queue} now={now} onOpened={onOpened} />;
  if (item.action?.action_kind === "sign_in") return <SignInRow key={entry.key} item={item} queue={queue} onOpened={onOpened} />;
  return <ActionRow key={entry.key} entry={entry} item={item} queue={queue} now={now} outcome={outcome} onCleared={onCleared} />;
}

function Switcher({ entries, index, onSelect }: {
  entries: readonly NeedsYouEntry[];
  index: number;
  onSelect(index: number): void;
}) {
  const total = entries.length;
  return (
    <div className="lens-needs-you-switcher">
      <IconButton variant="ghost" size="icon-xs" aria-label="Previous" title="Previous" onClick={() => onSelect((index - 1 + total) % total)}>
        <ChevronLeft aria-hidden="true" />
      </IconButton>
      <span className="lens-needs-you-position">{index + 1}/{total}</span>
      <IconButton variant="ghost" size="icon-xs" aria-label="Next" title="Next" onClick={() => onSelect((index + 1) % total)}>
        <ChevronRight aria-hidden="true" />
      </IconButton>
      <span className="lens-needs-you-marks">
        {entries.map((entry, at) => {
          const mark = entryMark(entry);
          const Icon = mark.icon;
          const label = `${mark.label}: ${entryLabel(entry)}`;
          return (
            <button
              key={entry.key}
              type="button"
              className="lens-needs-you-mark"
              aria-label={label}
              title={label}
              aria-pressed={at === index}
              onClick={() => onSelect(at)}
            >
              <Icon aria-hidden="true" />
            </button>
          );
        })}
      </span>
      <span className="lens-waiting-spacer" />
    </div>
  );
}

function PanelHeader({ count, onClose }: { count: number; onClose(): void }) {
  return (
    <header>
      <h2 id="lens-needs-you-title">Needs you</h2>
      <StatusBadge>{count}</StatusBadge>
      <span className="lens-needs-you-meta">oldest first</span>
      <span className="lens-waiting-spacer" />
      <IconButton variant="ghost" size="icon-xs" aria-label="Close" title="Close (Esc)" onClick={onClose}>
        <X aria-hidden="true" />
      </IconButton>
    </header>
  );
}

type Cue = Readonly<{ key: string | null; label: string; mark: Mark }>;

const CORNER_SELECTOR = ".lens-chat-shell-bottom-chrome-inner";
/** How close to the window's right and bottom edges a composer must be to sit under the pill. */
const CORNER_REACH = 48;

/**
 * The chat whose composer sits in the window's bottom-right corner keeps 28px
 * clear under it, always, so the pill never covers Send and nothing jumps when
 * items come and go. Desktop only. Phones reserve a row below the header.
 */
function useCornerComposerClearance(enabled: boolean) {
  useEffect(() => {
    if (!enabled || typeof ResizeObserver === "undefined") return;
    const mark = () => {
      for (const element of document.querySelectorAll<HTMLElement>(CORNER_SELECTOR)) {
        const rect = element.getBoundingClientRect();
        const corner = rect.width > 0
          && rect.right >= window.innerWidth - CORNER_REACH
          && rect.bottom >= window.innerHeight - CORNER_REACH;
        if (corner) element.dataset.needsYouCorner = "true";
        else delete element.dataset.needsYouCorner;
      }
    };
    const resize = new ResizeObserver(mark);
    const refresh = () => {
      resize.disconnect();
      resize.observe(document.body);
      for (const element of document.querySelectorAll(CORNER_SELECTOR)) resize.observe(element);
      mark();
    };
    const changes = new MutationObserver((records) => {
      if (records.some((record) => [...record.addedNodes, ...record.removedNodes].some(
        (node) => node instanceof Element && (node.matches(CORNER_SELECTOR) || node.querySelector(CORNER_SELECTOR)),
      ))) refresh();
    });
    changes.observe(document.body, { childList: true, subtree: true });
    window.addEventListener("resize", mark);
    refresh();
    return () => {
      changes.disconnect();
      resize.disconnect();
      window.removeEventListener("resize", mark);
      for (const element of document.querySelectorAll<HTMLElement>(CORNER_SELECTOR)) delete element.dataset.needsYouCorner;
    };
  }, [enabled]);
}

/**
 * The badge. `requests`: the live agent prompts the toast used to show (the
 * same presented stream); backend items come from `listNeedsYou`.
 */
export function NeedsYouBadge({ requests }: { requests: readonly WaitingAgentRequest[] }) {
  const phone = usePhoneLayout();
  useCornerComposerClearance(!phone);
  const [cue, setCue] = useState<Cue | null>(null);
  const cueTimer = useRef<number | null>(null);
  const entriesRef = useRef<readonly NeedsYouEntry[]>([]);
  const showCue = useCallback((next: Cue) => {
    if (cueTimer.current !== null) window.clearTimeout(cueTimer.current);
    setCue(next);
    cueTimer.current = window.setTimeout(() => {
      cueTimer.current = null;
      setCue(null);
    }, NEEDS_YOU_CUE_MS);
  }, []);
  useEffect(() => () => {
    if (cueTimer.current !== null) window.clearTimeout(cueTimer.current);
  }, []);

  const onNotify = useCallback((notice: NeedsYouNotice) => {
    const entry = entriesRef.current.find((candidate) => candidate.key === `item:${notice.id}`);
    if (entry) {
      showCue({ key: entry.key, label: entryLabel(entry), mark: entryMark(entry) });
      return;
    }
    if (!notice.reason) return;
    const icon = notice.type === "decision" ? Diamond : notice.type === "conversation" ? MessageSquare : TerminalSquare;
    showCue({ key: `item:${notice.id}`, label: notice.reason, mark: { icon, label: "New" } });
  }, [showCue]);

  const queue = useNeedsYouQueue(onNotify);
  const entries = useMemo(() => mergeNeedsYouEntries(queue.items, requests), [queue.items, requests]);
  useLayoutEffect(() => {
    entriesRef.current = entries;
  }, [entries]);

  // A live prompt has no notify event: its arrival is the cue (never on first sight).
  const seenWaiting = useRef<Set<string> | null>(null);
  useEffect(() => {
    const keys = new Set(requests.map((request) => request.key));
    const previous = seenWaiting.current;
    seenWaiting.current = keys;
    if (!previous) return;
    const arrived = requests.filter((request) => !previous.has(request.key)).pop();
    if (!arrived) return;
    const entry = entries.find((candidate) => candidate.key === `waiting:${arrived.key}`);
    if (entry) showCue({ key: entry.key, label: entryLabel(entry), mark: entryMark(entry) });
  }, [entries, requests, showCue]);

  const [open, setOpen] = useState(false);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const total = entries.length;
  const foundIndex = entries.findIndex((entry) => entry.key === activeKey);
  // The answered item leaves; the next one in line takes its place.
  const lastIndex = useRef(0);
  const index = foundIndex >= 0 ? foundIndex : Math.min(lastIndex.current, Math.max(0, total - 1));
  useLayoutEffect(() => {
    lastIndex.current = index;
  }, [index]);
  // A cleared Done stays on screen briefly with its result, then the next item shows.
  const [held, setHeld] = useState<DoneOutcome | null>(null);
  useEffect(() => {
    if (!held) return;
    const timer = window.setTimeout(() => setHeld(null), NEEDS_YOU_DONE_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [held]);
  const active = held?.entry ?? entries[index] ?? null;
  const now = useAgeClock(open || (phone && total > 0));

  const close = useCallback(() => {
    setHeld(null);
    setOpen(false);
  }, []);
  useEffect(() => {
    if (!open || phone) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close, open, phone]);

  // Everything answered while open: say so, then fold away.
  useEffect(() => {
    if (!open || total > 0 || held) return;
    const timer = window.setTimeout(close, 700);
    return () => window.clearTimeout(timer);
  }, [close, held, open, total]);

  const select = (at: number) => {
    setHeld(null);
    setActiveKey(entries[at]?.key ?? null);
  };
  const openPanelForItem = useCallback((itemId: string | null) => {
    const current = entriesRef.current;
    const requestedKey = itemId ? `item:${itemId}` : null;
    setActiveKey(requestedKey ?? current[0]?.key ?? null);
    setHeld(null);
    setCue(null);
    setOpen(true);
  }, []);
  usePhoneNeedsYouPush(
    phone,
    total,
    queue.state === "ready",
    openPanelForItem,
    queue.refetch,
  );
  const lead = phone ? phoneLead(entries) : undefined;
  const openPanel = () => {
    const cued = cue?.key ? entries.find((entry) => entry.key === cue.key) : undefined;
    setActiveKey((lead ?? cued ?? entries[0])?.key ?? null);
    setCue(null);
    setOpen(true);
  };


  if (queue.state === "unavailable" && requests.length === 0) return null;
  if (!open && total === 0) return null;

  const body: ReactNode = !active || (total === 0 && !held) ? (
    <p className="lens-needs-you-clear" role="status">All clear</p>
  ) : (
    <div className="lens-needs-you-body">
      <EntryBody
        key={active.key}
        entry={active}
        queue={queue}
        now={now}
        onOpened={close}
        outcome={held && held.entry.key === active.key ? held.result : null}
        onCleared={setHeld}
      />
    </div>
  );
  const switcher = total > 1 ? <Switcher entries={entries} index={index} onSelect={select} /> : null;

  if (phone) {
    return (
      <>
        {lead && <PhoneRequestStrip entry={lead} total={total} now={now} onOpen={openPanel} />}
        {open && (
          <PhoneSheet label="Needs you" subtitle={`${total} · oldest first`} onClose={close}>
            <div className="lens-needs-you-sheet">
              {body}
              {switcher}
              <PhoneNotificationOptIn />
            </div>
          </PhoneSheet>
        )}
      </>
    );
  }
  if (open) {
    return (
      <section
        className="lens-projects-home-panel lens-needs-you-panel"
        role="dialog"
        aria-labelledby="lens-needs-you-title"
      >
        <PanelHeader count={total} onClose={close} />
        {body}
        {switcher}
      </section>
    );
  }

  const solo = cue ?? (total === 1 && entries[0] ? { key: entries[0].key, label: entryLabel(entries[0]), mark: entryMark(entries[0]) } : null);
  const SoloIcon = solo?.mark.icon;
  return (
    <button
      type="button"
      className="lens-needs-you-pill"
      data-solo={solo ? "true" : undefined}
      aria-label={solo ? `Needs you: ${solo.label}` : `Needs you: ${total} items`}
      aria-haspopup="dialog"
      onClick={openPanel}
    >
      {solo && SoloIcon ? (
        <>
          <SoloIcon aria-hidden="true" />
          <span className="lens-needs-you-pill-label">{solo.label}</span>
        </>
      ) : (
        <>
          <Inbox aria-hidden="true" />
          <span className="lens-needs-you-pill-label">Needs you</span>
          <StatusBadge tone="strong">{total}</StatusBadge>
        </>
      )}
    </button>
  );
}
