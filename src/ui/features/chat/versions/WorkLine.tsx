// The work of an exchange. Sleek tells it as one line that opens into the course of it,
// Detailed as a quiet line for each run of steps, whose rows open to their output.
import { memo, useRef } from "react";
import { ChevronRight, CircleAlert, CircleCheck, CircleHelp } from "lucide-react";
import type { ToolCallChip } from "@/lib/types";
import { Light } from "@/ui/design/motion/Light";
import { Rises } from "@/ui/design/motion/Rises";
import { Swaps } from "@/ui/design/motion/Swaps";
import type { CodexTurn, CodexTurnItem, ToolGroupItem } from "../history/types";
import { chatEventsOf } from "../rendering/chatRenderRegistry";
import type { ChatEvent } from "../rendering/chatEvents";
import { DisclosureBody } from "../rows/tool-call/DisclosureBody";
import { EventStep, failedEvents, tellEvents } from "./Events";
import { lasted, Lines, OpenStep, outputOf, Step, StepNote } from "./Steps";
import { plural, stepText, summarize, totalLines } from "./stepWords";
import { Thought } from "./Thought";

type WorkTurn = Extract<CodexTurn, { kind: "turn" }>;

function callsOf(items: readonly CodexTurnItem[]): ToolCallChip[] {
  return items.flatMap((item) => (item.kind === "tool-call-group" ? item.item.calls : []));
}

const eventsOf = (item: CodexTurnItem): readonly ChatEvent[] => (item.kind === "thinking" ? [] : chatEventsOf(item.item) ?? []);

const counted = (event: ChatEvent) => ["task", "command", "helper"].includes(event.kind);

/** The step the agent is at. */
function stepNow(items: readonly CodexTurnItem[]): ToolCallChip | undefined {
  const last = items.findLast(item => !eventsOf(item).length);
  return last?.kind === "tool-call-group"
    ? last.item.calls.findLast((one) => one.status === "running") ?? last.item.calls.at(-1) : undefined;
}

/** What the agent is at, in a few words. */
function doing(call: ToolCallChip | undefined): string {
  if (!call) return "Thinking";
  if (call.words) return call.words.title;
  const text = stepText(call);
  const where = text.file ? text.where.slice(text.where.search(/[^\\/]*$/)) : text.where;
  return where ? `${text.doing} ${where}` : text.doing;
}

function failures(calls: readonly ToolCallChip[], events: readonly ChatEvent[] = []): string {
  const failed = calls.filter((call) => call.status === "error").length + failedEvents(events);
  const all = calls.length + events.length;
  if (!failed) return "";
  return failed < all ? `${failed} failed` : all === 1 ? "failed" : all === 2 ? "both failed" : `all ${failed} failed`;
}

export const WorkLine = memo(function WorkLine({ turn, open, onOpenChange, onInspect }: {
  turn: WorkTurn;
  open: boolean;
  onOpenChange(id: string, open: boolean): void;
  onInspect(session: string): void;
}) {
  const steps = useRef<HTMLOListElement>(null);
  const { items } = turn;
  const { failed } = turn;
  const { id, live, startedAt, endedAt } = turn.work!;
  const calls = callsOf(items);
  const events = items.flatMap(eventsOf).filter(counted);
  const bad = failures(calls, events);
  const did = [summarize(calls, true), tellEvents(events)].filter(Boolean).join(", ");
  const step = live ? stepNow(items) : undefined;
  const now = live ? doing(step) : "";
  const time = startedAt && endedAt && endedAt - startedAt >= 1000 ? lasted(endedAt - startedAt) : "";
  const stopped = calls.some((call) => call.status === "stopped") ? "stopped" : "";
  const unknown = calls.some((call) => call.status === "unknown") ? "result unavailable" : "";
  return (
    <div className="lens-chat-work" data-open={open || undefined}
      data-chat-row-ids={items.flatMap((item) => (item.kind === "message" ? [item.item.id] : [])).join(" ") || undefined}>
      <button type="button" className="lens-chat-work-line" data-chat-fold="" aria-expanded={open} onClick={() => onOpenChange(id, !open)}>
        <Swaps name={live ? "works" : "ended"} way="fades" className="lens-chat-work-now">
          {live ? <i className="lens-chat-pulse" aria-hidden /> : <ChevronRight aria-hidden className="lens-chat-chevron" />}
          {live ? <Light className="lens-chat-work-words" data-live="">{now}</Light>
            : <span className="lens-chat-work-words">{did ? did.charAt(0).toUpperCase() + did.slice(1) : "Thought"}</span>}
        </Swaps>
        {bad ? <em data-failed="">{bad}</em> : stopped ? <em>{stopped}</em> : unknown ? <em>{unknown}</em> : null}
        {!live && time ? <em>{time}</em> : null}
      </button>
      <DisclosureBody open={open}>
        <ol ref={steps} className="lens-chat-steps">{items.map((item) => <WorkItem key={item.key} item={item} onInspect={onInspect} />)}</ol>
        <Rises within={steps} open={open} />
      </DisclosureBody>
      {failed && !open ? <Result chip={failed} /> : failed ? <Reason chip={failed} /> : null}
    </div>
  );
}, (before, after) => before.turn === after.turn && before.open === after.open && before.onOpenChange === after.onOpenChange);

/** The failed step that a turn ended on. It stays in sight while the others are folded. */
const Result = ({ chip }: { chip: ToolCallChip }) => <ol className="lens-chat-steps" data-result=""><Step chip={chip}><Reason chip={chip} /></Step></ol>;

/** Why the last step failed: the end of what it said, where programs put the reason. */
function Reason({ chip }: { chip: ToolCallChip }) {
  return <pre className="lens-chat-output-text" data-failed="">{outputOf(chip).trimEnd().split("\n").slice(-8).join("\n")}</pre>;
}

function WorkItem({ item, onInspect, drawCall }: { item: CodexTurnItem; onInspect(session: string): void; drawCall?: (chip: ToolCallChip) => React.ReactNode }) {
  const events = eventsOf(item);
  if (events.length && item.kind !== "thinking") return <>{events.map((event, index) => <EventStep key={index} event={event} rowId={item.item.id} onInspect={onInspect} />)}</>;
  if (item.kind === "tool-call-group") return <>{item.item.calls.map((call) => drawCall ? drawCall(call) : <Step key={call.id} chip={call} />)}</>;
  if (item.kind !== "message") return null;
  const row = item.item;
  if (row.renderKind === "provider_reasoning" || row.renderKind === "provider_reasoning_opaque") {
    return <StepNote rowId={row.id}><Thought row={row} streaming={item.streaming} /></StepNote>;
  }
  return null;
}

/** Steps that followed each other. */
export const ToolLine = memo(function ToolLine({ group, tagged, items, onInspect, elapsed, failed, open, openCalls, rawCalls, allOpen, onOpenChange, onToggleAll, onCallOpenChange, onCallRawChange }: {
  group: ToolGroupItem;
  tagged: boolean;
  items?: readonly CodexTurnItem[];
  onInspect(session: string): void;
  elapsed?: number;
  failed?: ToolCallChip;
  open: boolean;
  /** The open ones of its own calls, so a call opened elsewhere draws nothing here. */
  openCalls: string;
  rawCalls: string;
  allOpen: boolean;
  onOpenChange(id: string, open: boolean): void;
  onToggleAll?(group: ToolGroupItem): void;
  onCallOpenChange(id: string, open: boolean): void;
  onCallRawChange(id: string, raw: boolean): void;
}) {
  const steps = useRef<HTMLOListElement>(null);
  const { calls } = group;
  const events = items?.flatMap(eventsOf).filter(counted) ?? [];
  const bad = failures(calls, events);
  const summary = [summarize(calls), tellEvents(events)].filter(Boolean).join(", ");
  const running = calls.some((call) => call.status === "running");
  const stopped = calls.some((call) => call.status === "stopped");
  const unknown = calls.some((call) => call.status === "unknown");
  const lines = totalLines(calls);
  const names = [...new Set(calls.flatMap((call) => (call.words ? [] : [call.name])))].join(", ");
  const Icon = bad ? CircleAlert : unknown ? CircleHelp : CircleCheck;
  const opened = new Set(openCalls.split("\n"));
  const raw = new Set(rawCalls.split("\n"));
  const drawCall = (call: ToolCallChip) => <OpenStep key={call.id} chip={call} tagged={tagged} open={opened.has(call.id)} raw={raw.has(call.id)} onOpenChange={onCallOpenChange} onRawChange={onCallRawChange} />;
  return (
    <div className="lens-chat-tools" data-chat-row-ids={items?.flatMap(item => item.kind === "message" ? [item.item.id] : []).join(" ") || undefined} data-failed={bad ? "" : undefined}>
      <button type="button" className="lens-chat-work-line" data-chat-fold="" aria-expanded={open} onClick={() => onOpenChange(group.id, !open)}>
        <Swaps name={running ? "runs" : "ended"} way="drawn">{running ? <i className="lens-chat-pulse" aria-hidden /> : <Icon aria-hidden className="lens-chat-tools-icon" />}</Swaps>
        {running ? <Light className="lens-chat-work-words">{summary}</Light> : <span className="lens-chat-work-words">{summary}</span>}
        <span className="lens-chat-tools-names">{names}</span>
        {bad ? <em data-failed="">{bad}</em> : stopped ? <em>stopped</em> : unknown ? <em>result unavailable</em> : lines ? <em><Lines lines={lines} /></em> : null}
        {elapsed && elapsed >= 1000 ? <em>{lasted(elapsed)}</em> : null}
        <ChevronRight aria-hidden className="lens-chat-chevron" />
      </button>
      {onToggleAll && calls.some((call) => !call.words) ? (
        <button type="button" className="lens-chat-quiet-button lens-chat-tools-all" onClick={() => onToggleAll(group)}>{allOpen ? "Collapse all" : "Expand all"}</button>
      ) : null}
      <DisclosureBody open={open}>
        <ol ref={steps} className="lens-chat-steps" aria-label={plural(calls.length, "step")}>
          {items ? items.map(item => <WorkItem key={item.key} item={item} onInspect={onInspect} drawCall={drawCall} />) : calls.map(drawCall)}
        </ol>
        <Rises within={steps} open={open} />
      </DisclosureBody>
      {failed && !open ? <Result chip={failed} /> : null}
    </div>
  );
});
