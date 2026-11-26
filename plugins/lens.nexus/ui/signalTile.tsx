// D5 "signal tile" — Earl's picked rendering (2026-07-05) for nexus BUS
// messages inside agent session lanes and for Action Board comments.
// A session turn carries bus traffic as <nexus from="…" kind="…"
// [thread="…"]>body</nexus> blocks; each block renders as a tinted tile with
// its message through AssistantMarkdown. Text around the blocks keeps its
// ordinary markdown rendering.
import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import type { ReactNode } from "react";
import { isDecisionDiscussion, parseTaskDiscussion, type DiscussionMessage } from "./messageThread";
import { SignalTileShell } from "./signalTileShell";

export const NEXUS_SIGNAL_KIND = "nexus_signal";

// Daemon openers use quoted attributes on one line. A partial opener cannot
// borrow the closing bracket of a later message.
const ATTRIBUTES = String.raw`(?:[ \t]+[\w-]+="[^"<\r\n]*")*[ \t]*`;
export const NEXUS_BATCH_OPEN = new RegExp(`^<nexus-batch${ATTRIBUTES}>`);
const BATCH_TAG = new RegExp(`<nexus-batch${ATTRIBUTES}>|</nexus-batch>`, "g");
const CHILD_OPEN = new RegExp(`<nexus(${ATTRIBUTES})>`, "g");
const CHILD_CLOSE = "</nexus>";
// Discussion payloads are JSON. Markup inside a JSON string belongs to the payload.
const JSON_BODY = /\s*\{(?:[^"<]|"(?:[^"\\]|\\.)*")*?\}\s*(?=<\/nexus>)/y;

/** Match each backtick run to the next run of the same width on its line.
 * Unmatched backticks are prose and cannot hide a missing message boundary. */
function codeSpanEnds(text: string, start: number, lineEnd: number): Map<number, number> {
  const runs = [...text.slice(start, lineEnd).matchAll(/`+|<\/nexus>[ \t]*(?=<\/?nexus(?:-batch)?[\s>])/g)];
  const next = new Map<number, number>();
  const ends = new Map<number, number>();
  for (const run of runs.reverse()) {
    if (run[0][0] === "<") {
      // Compact envelopes can put the next child or wrapper on this line.
      // A backtick from that next message cannot close this one's span.
      next.clear();
      continue;
    }
    const at = start + run.index!;
    const width = run[0].length;
    const end = next.get(width);
    if (end !== undefined) ends.set(at, end);
    next.set(width, at + width);
  }
  return ends;
}

function childClose(text: string, start: number): number {
  JSON_BODY.lastIndex = start;
  const json = JSON_BODY.exec(text);
  if (json) return JSON_BODY.lastIndex;

  const tokens = /`+|<\/nexus>|<nexus(?=[\s>])/g;
  tokens.lastIndex = start;
  let codeLineEnd = -1;
  let spans: Map<number, number> | undefined;
  for (let token; (token = tokens.exec(text)); ) {
    const at = token.index;
    if (token[0][0] === "`") {
      if (at >= codeLineEnd) {
        const newline = text.indexOf("\n", at);
        codeLineEnd = newline < 0 ? text.length : newline;
        spans = codeSpanEnds(text, at, codeLineEnd);
      }
      tokens.lastIndex = spans?.get(at) ?? tokens.lastIndex;
      continue;
    }
    if (token[0] === CHILD_CLOSE) return at;
    // Children start on their own framing lines. Reject even a bare or
    // line-broken second opener before the first child closes. An inline
    // attributed opener is also ambiguous unless the author quoted it.
    let before = at - 1;
    while (text[before] === " " || text[before] === "\t") before--;
    if (text[before] === "\n" || text[before] === "\r" || /[ \t]/.test(text[tokens.lastIndex]!)) return -1;
  }
  return -1;
}

function finishBlock(content: string, match: RegExpExecArray): RegExpExecArray | null {
  const start = match.index + match[0].length;
  const close = childClose(content, start);
  if (close < 0) return null;
  match[0] = content.slice(match.index, close + CHILD_CLOSE.length);
  match[2] = content.slice(start, close);
  return match;
}

/** One bus block starting exactly at `at`, with the verbatim body in group 2. */
export function nexusBlockAt(content: string, at: number): RegExpExecArray | null {
  const opener = new RegExp(CHILD_OPEN.source, "y");
  opener.lastIndex = at;
  const match = opener.exec(content);
  return match && finishBlock(content, match);
}

export function hasNexusTag(content: string): boolean {
  return /<nexus(?![\w-])[^>]*>[\s\S]*?<\/nexus>/.test(content);
}

export type NexusBlock = {
  from: string;
  kind: string;
  scope: string;
  thread: string | null;
  id: string | null;
  body: string;
};

export type NexusSegment =
  | { type: "nexus"; block: NexusBlock }
  | { type: "text"; text: string };

/** A turn's bus blocks and the text around them, in order. */
export function parseNexusSegments(content: string): NexusSegment[] {
  return parseSegments(content);
}

function parseSegments(content: string): NexusSegment[] {
  const segments: NexusSegment[] = [];
  let cursor = 0;
  const openers = new RegExp(CHILD_OPEN, "g");
  // The paste envelope is removed before the row gets here (chatContract),
  // and only when well formed; anything left is the person's own text.
  const stripWrapper = (text: string) =>
    text.replace(BATCH_TAG, "").trim();
  for (let candidate; (candidate = openers.exec(content)); ) {
    const index = candidate.index;
    const match = finishBlock(content, candidate);
    if (!match) continue;
    openers.lastIndex = index + match[0].length;
    const before = stripWrapper(content.slice(cursor, index));
    if (before) segments.push({ type: "text", text: before });
    const attrs: Record<string, string> = {};
    for (const attr of match[1]!.matchAll(/([\w-]+)="([^"]*)"/g)) {
      attrs[attr[1]!] = attr[2]!;
    }
    segments.push({
      type: "nexus",
      block: {
        from: attrs.from ?? "?",
        kind: attrs.kind ?? "",
        scope: attrs.scope ?? "",
        thread: attrs.thread ?? null,
        id: attrs.id ?? null,
        body: match[2]!,
      },
    });
    cursor = index + match[0]!.length;
  }
  const after = stripWrapper(content.slice(cursor));
  if (after) segments.push({ type: "text", text: after });
  return segments;
}

/** Where a bus block "lives": the thread channel, or (for DMs/posts) the
 * sender's session lane. Clicking the lane opens it as a right-rail side
 * chat (Earl's "side chat" — inspect without leaving the current view). */
function sideChatTarget(
  block: NexusBlock,
  laneOwner: string | null,
): { mode: "thread" | "session" | "dm"; target: string; me?: string } {
  if (block.thread) return { mode: "thread", target: block.thread };
  // DMs and bare posts open the SYNTHETIC DM THREAD with the sender —
  // viewed AS the lane owner (cara's lane + DM from hugo => cara<->hugo).
  return {
    mode: "dm",
    target: block.from,
    ...(laneOwner ? { me: laneOwner } : {}),
  };
}

function SignalSummary({ sender, children }: { sender: string; children: ReactNode }) {
  return (
    <>
      nexus{" "}{children}
      <span className="lens-tool-envelope-person">
        <span className="lens-tool-envelope-dot">{sender.slice(0, 2).toUpperCase()}</span>
        {sender}
      </span>
    </>
  );
}

type OpenTaskTab = (taskRef: string, threadRef: string) => void;
type OpenDecisionTab = (decisionRef: string, threadRef: string) => void;

/** A task's or a decision's comment: one tile, each opening its own discussion. */
function DiscussionTile({ sender, message, openTask, openDecision, layoutWidth }: {
  sender: string;
  message: DiscussionMessage;
  openTask?: OpenTaskTab;
  openDecision?: OpenDecisionTab;
  layoutWidth?: number;
}) {
  const { threadRef, content } = message;
  const decision = isDecisionDiscussion(message);
  const subjectRef = decision ? message.decisionRef : message.taskRef;
  const open = decision
    ? openDecision && (() => openDecision(message.decisionRef, threadRef))
    : openTask && (() => openTask(message.taskRef, threadRef));
  const label = `Open ${decision ? "decision" : "task"} ${subjectRef}, comment thread ${threadRef} in a side tab`;
  return (
    <SignalTileShell
      tone="post"
      glyph="⬡"
      summary={
        <SignalSummary sender={sender}>
          <span className="nx-signal-chan">· comment</span>
        </SignalSummary>
      }
      tag={
        <>
          {open ? (
            <button
              type="button"
              className="nx-signal-lane-link"
              aria-label={label}
              title={label}
              onClick={(event) => {
                event.stopPropagation();
                open();
              }}
            >
              {subjectRef}
            </button>
          ) : subjectRef}
          {" · "}{threadRef}
        </>
      }
      toggleLabel={`Nexus comment from ${sender}`}
      initiallyExpanded={content.length <= 260}
      body={() => <AssistantMarkdown content={content} layoutWidth={layoutWidth} />}
    />
  );
}

function SignalTile({
  block,
  when,
  layoutWidth,
  laneOwner,
  openSideChat,
  openTask,
  openDecision,
}: {
  openTask?: OpenTaskTab;
  openDecision?: OpenDecisionTab;
  block: NexusBlock;
  when: string | null;
  layoutWidth?: number;
  laneOwner: string | null;
  openSideChat?: (
    mode: "thread" | "session" | "dm",
    target: string,
    me?: string,
  ) => void;
}) {
  const discussion = parseTaskDiscussion(block.body);
  if (discussion) {
    return (
      <DiscussionTile
        sender={block.from}
        message={discussion}
        openTask={openTask}
        openDecision={openDecision}
        layoutWidth={layoutWidth}
      />
    );
  }
  // The head names the sender and the place; the message text always shows
  // under it, as a conversation row (Earl, 2026-11-25). The envelope details
  // (from, received) stay collapsed by default (Earl, 2026-11-22). The shell
  // (glyph, head toggle, caret button, body) is shared with the harness
  // notice tiles.
  // Today's bus marks a DM by scope="dm" (kind is the sender's kind).
  const isDm = (block.scope === "dm" || /\bdm\b/i.test(block.kind)) && !block.thread;
  const lane = block.thread ? `# ${block.thread}` : isDm ? "DM" : "post";
  const initials = block.from.slice(0, 2).toUpperCase();
  const received = [block.id, when].filter(Boolean).join(" · ");
  const jump = openSideChat
    ? () => {
        const { mode, target, me } = sideChatTarget(block, laneOwner);
        openSideChat(mode, target, me);
      }
    : undefined;
  return (
    <SignalTileShell
      tone={isDm ? "dm" : "post"}
      glyph={isDm ? "✉" : "⬡"}
      tag="nexus"
      toggleLabel={`Nexus message from ${block.from}`}
      summary={
        <SignalSummary sender={block.from}>
          <button
            type="button"
            className="nx-signal-chan nx-signal-lane-link"
            title={jump ? "Open as side chat" : undefined}
            onClick={(event) => {
              event.stopPropagation();
              jump?.();
            }}
          >
            · {lane}
          </button>
        </SignalSummary>
      }
      preview={<AssistantMarkdown content={block.body} layoutWidth={layoutWidth} />}
      // Same envelope rows as the opened send chip (O1), less the message
      // text, which the preview above already shows.
      body={() => (
        <dl className="lens-tool-envelope">
          <dt>from</dt>
          <dd>
            <span className="lens-tool-envelope-person">
              <span className="lens-tool-envelope-dot">{initials}</span>
              {block.from}
              <button
                type="button"
                className="lens-tool-envelope-via nx-signal-lane-link"
                title={jump ? "Open as side chat" : undefined}
                onClick={jump}
              >
                · {lane}
              </button>
            </span>
          </dd>
          {received ? (
            <>
              <dt>recvd</dt>
              <dd className="lens-tool-envelope-sent">{received}</dd>
            </>
          ) : null}
        </dl>
      )}
    />
  );
}

/** The comment a projected row carries (chatContract's `taskDiscussion` or `decisionDiscussion`). */
function discussionOf(
  metadata: SpecialChatRowRendererProps["metadata"],
  content: string,
): { sender: string; message: DiscussionMessage } | null {
  const text = (record: object, key: string) => {
    const value = (record as Record<string, unknown>)[key];
    return typeof value === "string" ? value : null;
  };
  for (const [key, refKey] of [["taskDiscussion", "taskRef"], ["decisionDiscussion", "decisionRef"]] as const) {
    const value = metadata?.[key];
    if (!value || typeof value !== "object") continue;
    const ref = text(value, refKey);
    const threadRef = text(value, "threadRef");
    if (!ref || !threadRef) continue;
    const message: DiscussionMessage = refKey === "taskRef"
      ? { taskRef: ref, threadRef, content }
      : { decisionRef: ref, threadRef, content };
    return { sender: text(value, "sender") ?? "?", message };
  }
  return null;
}

export function makeNexusSignalTurn(
  openSideChat?: (
    mode: "thread" | "session" | "dm",
    target: string,
    me?: string,
  ) => void,
  openTask?: OpenTaskTab,
  openDecision?: OpenDecisionTab,
) {
  return function NexusSignalTurn({
    content,
    layoutWidth,
    timestamp,
    metadata,
  }: SpecialChatRowRendererProps) {
    const discussion = discussionOf(metadata, content);
    if (discussion) {
      return (
        <div className="nx-signal-turn u-stack u-min-w-0" data-testid="nexus-signal">
          <DiscussionTile
            sender={discussion.sender}
            message={discussion.message}
            openTask={openTask}
            openDecision={openDecision}
            layoutWidth={layoutWidth}
          />
        </div>
      );
    }
    const segments = parseSegments(content);
    const laneOwner =
      typeof metadata?.laneOwner === "string" ? metadata.laneOwner : null;
    const when =
      typeof timestamp === "number"
        ? new Date(timestamp).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          })
        : null;
    return (
      <div className="nx-signal-turn u-stack u-min-w-0" data-testid="nexus-signal">
        {segments.map((segment, index) =>
          segment.type === "text" ? (
            <AssistantMarkdown
              key={`text-${index}`}
              content={segment.text}
              layoutWidth={layoutWidth}
            />
          ) : (
            <SignalTile
              key={`nexus-${index}`}
              block={segment.block}
              when={when}
              layoutWidth={layoutWidth}
              laneOwner={laneOwner}
              openSideChat={openSideChat}
              openTask={openTask}
              openDecision={openDecision}
            />
          ),
        )}
      </div>
    );
  };
}

/** Renderer without navigation — kept for registration fallbacks/tests. */
export const NexusSignalTurn = makeNexusSignalTurn();
