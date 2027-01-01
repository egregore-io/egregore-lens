// A turn as a version of the chat draws it. It is the turn of today with other parts:
// how steps, thoughts and tags look. Messages, their buttons, quoting and replies are
// the same ones.
import { useState, type ReactNode } from "react";
import { renderCodexTurn, type TurnParts } from "../history/CodexTurnRenderer";
import type { CodexTurn, CodexTurnItem, MessageItem } from "../history/types";
import type { ToolCallChip } from "@/lib/types";
import { chatEventsOf } from "../rendering/chatRenderRegistry";
import type { ChatVersion } from "./chatVersion";
import { EventLine } from "./Events";
import { Made } from "./Made";
import { drawTaggedText } from "./tagCards";
import { Thought } from "./Thought";
import { ToolLine, WorkLine } from "./WorkLine";
import { StepNote } from "./Steps";
import "./versions.css";

/** Agent rows that are nothing but tags; the text draws them. */
const TAGGED = new Set(["notification", "internal_thought", "peer_thought"]);

function renderKind(row: MessageItem): MessageItem["renderKind"] {
  if (row.role === "user") return row.renderKind ?? "user_message";
  return !row.renderKind || TAGGED.has(row.renderKind) ? "assistant_message" : row.renderKind;
}

function message(item: Extract<CodexTurnItem, { kind: "message" }>): ReactNode {
  const kind = item.item.renderKind;
  if (kind !== "provider_reasoning" && kind !== "provider_reasoning_opaque") return null;
  return <ol className="lens-chat-steps" data-alone=""><StepNote><Thought row={item.item} streaming={item.streaming} /></StepNote></ol>;
}

// The same steps give the same element, so a settled message is not drawn again.
const madeOf = new WeakMap<readonly ToolCallChip[], [shown: ReactNode, waiting: ReactNode]>();
function below({ made, making = false }: Extract<CodexTurn, { kind: "turn" }>): ReactNode {
  if (!made) return undefined;
  if (!madeOf.has(made)) madeOf.set(made, [<Made calls={made} waits={false} />, <Made calls={made} waits />]);
  return madeOf.get(made)![making ? 1 : 0];
}

const among = (ids: ReadonlySet<string>, calls: readonly ToolCallChip[]) =>
  calls.flatMap((call) => (ids.has(call.id) ? [call.id] : [])).join("\n");

const eventsOf = (item: CodexTurnItem) => (item.kind === "thinking" ? [] : chatEventsOf(item.item) ?? []);

type Options = Omit<Parameters<typeof renderCodexTurn>[0], "parts"> & { version: Exclude<ChatVersion, "today"> };

export function renderVersionTurn({ version, ...options }: Options): ReactNode {
  const { turn, toolLayout } = options;
  const parts: TurnParts = {
    renderKind, message, drawText: drawTaggedText,
    below: turn.kind === "turn" && !turn.work ? below(turn) : undefined,
    tools: (group) => (
      <ToolLine key={group.id} group={group} tagged={version === "detailed"} onInspect={options.onInspectAuxiliary}
        items={turn.kind === "turn" && turn.work ? turn.items : undefined}
        elapsed={turn.kind === "turn" && turn.work?.startedAt && turn.work.endedAt ? turn.work.endedAt - turn.work.startedAt : undefined} failed={turn.kind === "turn" && turn.failed && group.calls.includes(turn.failed) ? turn.failed : undefined} open={toolLayout.openGroups.has(group.id)}
        openCalls={among(toolLayout.openCalls, group.calls)} rawCalls={among(toolLayout.rawCalls, group.calls)}
        allOpen={options.isToolGroupFullyOpen?.(group) ?? false}
        onOpenChange={options.onToolGroupOpenChange} onToggleAll={options.onToggleAllToolGroups}
        onCallOpenChange={options.onToolCallOpenChange} onCallRawChange={options.onToolCallRawChange} />
    ),
  };
  if (turn.kind === "turn" && turn.work) {
    const calls = version === "detailed" ? turn.items.flatMap(item => item.kind === "tool-call-group" ? item.item.calls : []) : [];
    return (
      <div className="lens-chat-version" data-chat-version={version}>
        {calls.length ? parts.tools({ id: turn.work.id, kind: "tool_call_group", calls }) :
        <WorkLine turn={turn} open={toolLayout.openGroups.has(turn.work.id)} onOpenChange={options.onToolGroupOpenChange}
          onInspect={options.onInspectAuxiliary} />}
        {below(turn)}
      </div>
    );
  }
  if (turn.kind === "turn" && turn.events) {
    const at = turn.items.findIndex((item) => !eventsOf(item).length);
    const rest = at < 0 ? [] : turn.items.slice(at);
    const events = (at < 0 ? turn.items : turn.items.slice(0, at)).flatMap((item) => eventsOf(item).map((event) => ({ event, rowId: item.kind === "thinking" ? "" : item.item.id })));
    return (
      <div className="lens-chat-version" data-chat-version={version}>
        <EventLine events={events} onInspect={options.onInspectAuxiliary} />
        {rest.length ? renderCodexTurn({ ...options, parts, turn: { ...turn, items: rest } }) : null}
      </div>
    );
  }
  const first = turn.kind === "turn" && turn.items[0]?.kind === "message" ? turn.items[0].item : null;
  const source = first?.metadata?.sourceText;
  return (
    <div className="lens-chat-version" data-chat-version={version} data-between={(turn.kind === "turn" && turn.between) || undefined}>
      {first?.role === "user" && isLong(first.content)
        ? <LongWords>{renderCodexTurn({ ...options, parts })}</LongWords>
        : renderCodexTurn({ ...options, parts })}
      {typeof source === "string" ? <SourceText text={source} mine={first!.role === "user"} /> : null}
    </div>
  );
}

const isLong = (text: string) => text.length > 1800 || text.split("\n", 25).length > 24;

/** A long pasted text, by its beginning until it is opened. */
function LongWords({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="lens-chat-long" data-closed={open ? undefined : ""}>
      {children}
      <div className="lens-chat-long-end">
        <button type="button" className="lens-chat-quiet-button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all"}</button>
      </div>
    </div>
  );
}

/** For a message that is drawn from only a part of what came. */
function SourceText({ text, mine }: { text: string; mine: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="lens-chat-source" data-mine={mine || undefined}>
      <button type="button" className="lens-chat-quiet-button" aria-expanded={open} title="The message as it came" onClick={() => setOpen(!open)}>Raw</button>
      {open ? <pre className="lens-chat-raw">{text}</pre> : null}
    </div>
  );
}
