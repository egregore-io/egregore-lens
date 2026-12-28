// Needs you on the phone: one strip under the head for everything that waits
// on the person, across projects. It opens a sheet that answers each item with
// the box Lens already draws for it: decisions with the Decisions card, live
// agent prompts and sign-ins with the chat composer's request row, an agent's
// AskUser questions with the chat's AskUser card (or, without a question set, a
// jump into its chat), and a command with the exact command, Copy and a checked
// Done. In a window on the computer the ease of access button does this.
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Diamond,
  FileText,
  KeyRound,
  MessageSquare,
  Pencil,
  Shield,
  TerminalSquare,
  X,
  type LucideIcon,
} from "lucide-react";
import type { WaitingAgentRequest } from "@/ports/attention";
import { LoadingPlaceholder } from "@/ui/design/patterns";
import { Button, IconButton, Identicon } from "@/ui/design/primitives";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import {
  fireUserAction,
  PhoneNotificationOptIn,
  useHeldControlPressGuard,
  usePhoneNeedsYouPush,
  WaitingControlRequest,
  type NeedsYouItem,
  type NeedsYouResolveResult,
} from "@/ui/extensions/host";
import { AboutChange, linkedChangeOf } from "./AboutChange";
import { AskUserConversation, CopyCommand, OpenChatButton, SignInRow } from "./NeedsYouAnswers";
import { askUserSetOf } from "./needsYouAskUser";
import { ANSWERED_IN_CHAT, answeredInWords, decidedOnBoard, requestSubject, signInAccount, systemRequester, toMs, wroteToAsker } from "./needsYouRequest";
import { useNeedsYouQueue, type NeedsYouQueue } from "./useNeedsYouQueue";
import "./projects-dashboard.css";
import "./needsYouBadge.css";

const DecisionOverlayCard = lazy(() =>
  import("./ProjectNeedsYouPanel").then((module) => ({ default: module.DecisionOverlayCard })),
);

export type NeedsYouEntry =
  | Readonly<{ key: string; source: "item"; item: NeedsYouItem; openedAtMs: number }>
  | Readonly<{ key: string; source: "waiting"; request: WaitingAgentRequest; openedAtMs: number }>;

export { openConversationAt } from "./needsYouRequest";

type Mark = Readonly<{ icon: LucideIcon; label: string; system?: boolean }>;

const WAITING_MARKS: Record<WaitingAgentRequest["kind"], Mark> = {
  command: { icon: Shield, label: "Wants to run a command" },
  edit: { icon: Pencil, label: "Wants to edit a file" },
  permission: { icon: Shield, label: "Permission request" },
  question: { icon: CircleHelp, label: "Question" },
  form: { icon: FileText, label: "Form from an MCP server" },
  "sign-in": { icon: KeyRound, label: "Sign-in needed" },
};

function entryMark(entry: NeedsYouEntry): Mark {
  if (entry.source === "waiting") return WAITING_MARKS[entry.request.kind];
  const { item } = entry;
  if (systemRequester(item)) return { icon: Shield, label: "System", system: true };
  if (item.type === "decision") return { icon: Diamond, label: "Decision" };
  if (item.type === "conversation") return { icon: MessageSquare, label: "In a conversation" };
  if (item.action?.action_kind === "sign_in") return { icon: KeyRound, label: "Sign in" };
  return { icon: TerminalSquare, label: "Run a command" };
}

/** The one line a row says for an entry: who, then what. */
export function entryLabel(entry: NeedsYouEntry): string {
  if (entry.source === "waiting") {
    const { request } = entry;
    const what = request.control.presentation?.details?.command ?? request.title;
    return `${request.agent.name} · ${what}`;
  }
  const { item } = entry;
  if (systemRequester(item)) return `System · ${requestSubject(item)}`;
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
  const system = entry.source === "item" && systemRequester(entry.item);
  const name = entry.source === "waiting" ? entry.request.agent.name : system ? "System" : entry.item.agent_name;
  const title = entry.source === "waiting" ? entry.request.title : requestSubject(entry.item);
  const account = system && entry.item.action?.action_kind === "sign_in" ? signInAccount(entry.item) : null;
  const age = shortAge(entry.openedAtMs, now);
  return (
    <button type="button" className="lens-request-strip" data-system={system || undefined} aria-haspopup="dialog"
      aria-label={`Needs you: ${total} · ${name ? name + " · " : ""}${title} · ${age}`} onClick={onOpen}>
      <svg className="lens-request-facets" aria-hidden="true" viewBox="0 0 390 44" preserveAspectRatio="none">
        <path d={facets} />
      </svg>
      <svg className="lens-request-sweep" aria-hidden="true">
        <rect x="0.8" y="0.8" width="100%" height="100%" pathLength="100" />
      </svg>
      <span className="lens-request-count"><b>{total}</b>{total === 1 ? "needs" : "need"} you</span>
      {system ? <Shield size={18} aria-hidden="true" /> : name && <span className="lens-request-avatar" aria-hidden="true"><Identicon seed={name} /></span>}
      <span className="lens-request-summary">
        {system ? <b>{account ? "System · Sign in" : "System"}</b> : name && <><b>{name}</b> · </>}
        {account ?? title}
      </span>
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
      {systemRequester(item) ? <span className="lens-needs-you-agent">System</span> : item.agent_name ? (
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
function ActionRow({ entry, item, queue, now, outcome, onCleared, onOpened }: {
  entry: NeedsYouEntry;
  item: NeedsYouItem;
  queue: NeedsYouQueue;
  now: number;
  outcome: NeedsYouResolveResult | null;
  onCleared(outcome: DoneOutcome): void;
  onOpened(): void;
}) {
  const command = item.action?.command?.trim() || null;
  const cwd = item.action?.cwd?.trim() || null;
  const linkedChange = useMemo(() => linkedChangeOf({ item }), [item]);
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
            {linkedChange ? (
              <AboutChange target={linkedChange} size="xs" onOpened={onOpened} />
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

function ConversationRow({ entry, item, queue, now, onOpened }: {
  entry: NeedsYouEntry;
  item: NeedsYouItem;
  queue: NeedsYouQueue;
  now: number;
  onOpened(): void;
}) {
  const set = useMemo(() => askUserSetOf(item.conversation?.ask_user), [item.conversation?.ask_user]);
  const linkedChange = useMemo(() => linkedChangeOf({ item }), [item]);
  const wrote = queue.resolve ? wroteToAsker(item, item.agent_name || "the agent", now) : null;
  const answered = wrote && (
    <div className="lens-needs-you-actions">
      <span>{wrote}</span>
      <span className="lens-waiting-spacer" />
      <Button variant="outline" size="xs" title="That was the answer. It leaves the list." onClick={() => fireUserAction(
        () => queue.resolve!({ id: item.id, resolution_reason: ANSWERED_IN_CHAT }),
        { area: "needs-you", action: "answered-in-chat", message: "Could not take it off the list." },
      )}>Answered</Button>
    </div>
  );
  if (set) return <><AskUserConversation item={item} set={set} queue={queue} onOpened={onOpened} />{answered}</>;
  // No question set (a plain message, or only a set id): the quoted ask and the jump.
  return (
    <div className="lens-needs-you-row" data-kind="conversation">
      <RowHead entry={entry} item={item} title={item.reason} now={now} />
      <div className="lens-needs-you-row-detail">
        {item.detail ? <p className="lens-needs-you-ask">“{item.detail}”</p> : null}
      </div>
      {linkedChange ? (
        <div className="lens-needs-you-actions">
          <AboutChange target={linkedChange} size="xs" onOpened={onOpened} />
        </div>
      ) : null}
      {answered}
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
  if (item.decision && decidedOnBoard(item)) {
    return (
      <Suspense fallback={<LoadingPlaceholder className="lens-projects-decisions-note" label={`Loading ${item.decision.ref}…`} />}>
        <DecisionOverlayCard key={entry.key} decisionRef={item.decision.ref} projectId={item.project_id} allPages showStates />
      </Suspense>
    );
  }
  if (answeredInWords(item)) return <ConversationRow entry={entry} item={item} queue={queue} now={now} onOpened={onOpened} />;
  if (item.action?.action_kind === "sign_in") return <SignInRow key={entry.key} item={item} queue={queue} onOpened={onOpened} />;
  return <ActionRow key={entry.key} entry={entry} item={item} queue={queue} now={now} outcome={outcome} onCleared={onCleared} onOpened={onOpened} />;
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

/**
 * `requests`: the live agent prompts; what was asked for outside a chat comes
 * from `listNeedsYou`.
 */
export function NeedsYouBadge({ requests }: { requests: readonly WaitingAgentRequest[] }) {
  const queue = useNeedsYouQueue();
  const entries = useMemo(() => mergeNeedsYouEntries(queue.items, requests), [queue.items, requests]);
  const entriesRef = useRef<readonly NeedsYouEntry[]>([]);
  useLayoutEffect(() => {
    entriesRef.current = entries;
  }, [entries]);

  const [open, setOpen] = useState(false);
  const available = queue.state !== "unavailable" || requests.length > 0;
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
  const now = useAgeClock(open || total > 0);

  const close = useCallback(() => {
    setHeld(null);
    setOpen(false);
  }, []);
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
    setOpen(true);
  }, []);
  usePhoneNeedsYouPush(
    true,
    total,
    queue.state === "ready",
    openPanelForItem,
    queue.refetch,
  );
  const lead = phoneLead(entries);
  const openPanel = () => {
    setActiveKey(lead?.key ?? null);
    setOpen(true);
  };

  if (!available) return null;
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
