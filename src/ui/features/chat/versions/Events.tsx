// What came by itself, told like a step: its name, how it went when it did not simply
// go well, and what matters under it on a press.
import { memo, useState, type ReactNode } from "react";
import { Archive, Bell, Bot, ChevronRight, CircleAlert, Clock, Eye, MessageCircle, MessagesSquare, RefreshCw, RotateCcw, SlidersHorizontal, Terminal } from "lucide-react";
import type { ChatEvent, ChatEventKind } from "../rendering/chatEvents";
import { DisclosureBody } from "../rows/tool-call/DisclosureBody";
import { lasted } from "./Steps";
import { plural } from "./stepWords";
import { InlineText } from "./tagCards";

const ICONS: Record<ChatEventKind, typeof Bell> = {
  task: Clock, command: Terminal, helper: Bot, message: MessageCircle, comment: MessagesSquare, notice: Bell, reminder: Bell,
  watcher: Eye, routine: RefreshCw, compaction: Archive, model: SlidersHorizontal, clear: RotateCcw,
};
const NOUNS: Record<ChatEventKind, [one: string, many: string]> = {
  task: ["background task", "background tasks"], command: ["background command", "background commands"], helper: ["helper", "helpers"],
  message: ["message", "messages"], comment: ["comment", "comments"], notice: ["notice", "notices"], reminder: ["reminder", "reminders"],
  watcher: ["alert", "alerts"], routine: ["notice", "notices"], compaction: ["compaction", "compactions"], model: ["model change", "model changes"],
  clear: ["new start", "new starts"],
};
const ENDS = new Set<ChatEventKind>(["task", "command", "helper"]);

export const failedEvents = (events: readonly ChatEvent[]) => events.filter((event) => event.state === "failed").length;

/** "3 helpers finished, 1 background command stopped". What failed is said beside it, as with steps. */
export function tellEvents(events: readonly ChatEvent[]): string {
  const groups = new Map<ChatEventKind, ChatEvent[]>();
  for (const event of events) groups.set(event.kind, [...(groups.get(event.kind) ?? []), event]);
  return Array.from(groups, ([kind, group]) => {
    const count = plural(group.length, ...NOUNS[kind]);
    if (!ENDS.has(kind)) return count;
    const stopped = group.filter((event) => event.state === "stopped").length;
    const on = group.filter((event) => event.state === "running").length;
    const rest = group.length - stopped - on - failedEvents(group);
    const parts = [rest && "finished", stopped && "stopped", on && (on === 1 ? "goes on" : "go on")].filter(Boolean);
    if (!parts.length) return count;
    if (parts.length === 1 && !failedEvents(group)) return `${count} ${parts[0]}`;
    return `${count} (${[rest && `${rest} finished`, stopped && `${stopped} stopped`, on && `${on} ${on === 1 ? "goes" : "go"} on`].filter(Boolean).join(", ")})`;
  }).join(", ");
}

const hasMore = (event: ChatEvent) => Boolean(event.text?.trim() || event.facts?.length || event.source);

function Went({ event }: { event: ChatEvent }) {
  const time = event.tookMs && event.tookMs >= 1000 ? lasted(event.tookMs) : "";
  return <>
    {event.says ? <span className="lens-chat-event-says" data-state={event.state}>{event.says}</span> : null}
    {time ? <em>{time}</em> : null}
  </>;
}

function Goes({ event, onInspect }: { event: ChatEvent; onInspect(session: string): void }) {
  const { goes, inspects } = event;
  if (goes) return <button type="button" className="lens-chat-quiet-button lens-chat-event-goes" title={goes.title} onClick={goes.run}>{goes.label}</button>;
  return inspects ? <button type="button" className="lens-chat-quiet-button lens-chat-event-goes" onClick={() => onInspect(inspects)}>Look inside</button> : null;
}

function More({ event }: { event: ChatEvent }) {
  const [raw, setRaw] = useState(false);
  if (event.originalNote) return <div className="lens-chat-event-more">
    <div className="lens-chat-step-words" style={{ whiteSpace: "pre-wrap" }}>{event.text}</div>
    {event.source && <details><summary>Show original</summary><pre className="lens-chat-raw">{event.source}</pre></details>}
  </div>;
  if (event.plain) return <div className="lens-chat-output-text lens-chat-event-text">{event.text}</div>;
  return (
    <div className="lens-chat-event-more">
      {raw ? <pre className="lens-chat-raw">{event.source}</pre> : <>
        {event.text?.trim() ? <div className="lens-chat-step-words"><InlineText text={event.text} /></div> : null}
        {event.facts?.length ? <dl>{event.facts.map(([label, value], index) => <div key={index}><dt>{label}</dt><dd>{value}</dd></div>)}</dl> : null}
      </>}
      {event.source ? <button type="button" className="lens-chat-quiet-button" aria-pressed={raw} title="The text as it came" onClick={() => setRaw(!raw)}>Raw</button> : null}
    </div>
  );
}

type DrawEvent = { event: ChatEvent; rowId?: string; onInspect(session: string): void };

/** An event as a row among steps. */
export function EventStep({ event, rowId, onInspect }: DrawEvent) {
  const [open, setOpen] = useState(false);
  const Icon = ICONS[event.kind];
  const words = <><b>{event.name}</b><Went event={event} /></>;
  return (
    <li className="lens-chat-step" data-kind="event" data-status={event.state === "failed" ? "error" : undefined} data-chat-row-id={rowId}>
      <Icon aria-hidden className="lens-chat-step-icon" />
      <div className="lens-chat-event-row">
        {hasMore(event) ? <button type="button" className="lens-chat-step-row" aria-expanded={open} onClick={() => setOpen(!open)}>{words}<ChevronRight aria-hidden className="lens-chat-chevron" /></button>
          : <div className="lens-chat-step-row">{words}</div>}
        <Goes event={event} onInspect={onInspect} />
      </div>
      {hasMore(event) ? <DisclosureBody open={open}><More event={event} /></DisclosureBody> : null}
    </li>
  );
}

/** Events that stand in the course of the chat: one by its name, several of a kind by how many they are. */
export const EventLine = memo(function EventLine({ events, onInspect }: {
  events: readonly { event: ChatEvent; rowId: string }[];
  onInspect(session: string): void;
}) {
  const { event, rowId } = events[0]!;
  const [open, setOpen] = useState(events.length === 1 && Boolean(event.shown));
  const several = events.length > 1;
  const failed = failedEvents(events.map((one) => one.event));
  const bad = failed > 0;
  const Icon = bad ? CircleAlert : ICONS[event.kind];
  const running = !several && event.state === "running";
  const more = several || hasMore(event);
  const words: ReactNode = <>
    {running ? <i className="lens-chat-pulse" aria-hidden /> : <Icon aria-hidden className="lens-chat-tools-icon" />}
    <span className="lens-chat-work-words">{several ? capital(tellEvents(events.map((one) => one.event))) : event.name}</span>
    {several ? failed ? <em data-failed="">{failed === events.length ? "failed" : `${failed} failed`}</em> : null : <Went event={event} />}
    {more ? <ChevronRight aria-hidden className="lens-chat-chevron" /> : null}
  </>;
  return (
    <div className="lens-chat-event" data-kind={event.kind} data-failed={bad || undefined} data-chat-row-id={several ? undefined : rowId}
      data-chat-row-ids={several ? events.map((one) => one.rowId).join(" ") : undefined}>
      <div className="lens-chat-event-row">
        {more ? <button type="button" className="lens-chat-work-line" aria-expanded={open} onClick={() => setOpen(!open)}>{words}</button>
          : <div className="lens-chat-work-line">{words}</div>}
        {several ? null : <Goes event={event} onInspect={onInspect} />}
      </div>
      {more ? <DisclosureBody open={open}>{several
        ? <ol className="lens-chat-steps">{events.map((one, index) => <EventStep key={index} {...one} onInspect={onInspect} />)}</ol>
        : <More event={event} />}</DisclosureBody> : null}
    </div>
  );
}, (before, after) => before.onInspect === after.onInspect && before.events.length === after.events.length &&
  before.events.every((one, index) => one.event === after.events[index]!.event));

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
