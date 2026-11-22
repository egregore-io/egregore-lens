// D5 "signal tile" — Earl's picked rendering (2026-07-05) for nexus BUS
// messages inside AGENT SESSION lanes only (threads keep ChannelMessageTurn).
// A session turn carries bus traffic as <nexus from="…" kind="…"
// [thread="…"]>body</nexus> blocks; each block renders as a tinted tile with
// the FULL body through AssistantMarkdown (code renders for real). NO action
// buttons — the tile is only the rendering. Non-tag remainder text renders as
// plain markdown so nothing in the turn is swallowed.
import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import { MessageSquare } from "lucide-react";
import { parseTaskDiscussion, type TaskDiscussionMessage } from "./messageThread";
import { SignalTileShell } from "./signalTileShell";

export const NEXUS_SIGNAL_KIND = "nexus_signal";

// (?![\w-]) so <nexus-batch> wrappers do NOT match — otherwise the batch
// envelope swallows the first inner message and renders garbage attrs.
const NEXUS_BLOCK = /<nexus(?![\w-])([^>]*)>([\s\S]*?)<\/nexus>/g;

export function hasNexusTag(content: string): boolean {
  return /<nexus(?![\w-])[^>]*>[\s\S]*?<\/nexus>/.test(content);
}

type NexusBlock = {
  from: string;
  kind: string;
  thread: string | null;
  id: string | null;
  body: string;
};

type Segment =
  | { type: "nexus"; block: NexusBlock }
  | { type: "text"; text: string };

function parseSegments(content: string): Segment[] {
  const segments: Segment[] = [];
  let cursor = 0;
  NEXUS_BLOCK.lastIndex = 0;
  const stripWrapper = (text: string) =>
    text.replace(/<\/?nexus-batch[^>]*>/g, "").trim();
  for (const match of content.matchAll(NEXUS_BLOCK)) {
    const index = match.index ?? 0;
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
        thread: attrs.thread ?? null,
        id: attrs.id ?? null,
        body: match[2]!.trim(),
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

function DiscussionTile({ message, openTask, layoutWidth }: {
  message: TaskDiscussionMessage;
  openTask: (ref: string) => void;
  layoutWidth?: number;
}) {
  return (
    <SignalTileShell
      tone="dm"
      glyph={<MessageSquare size={14} />}
      summary={message.taskRef}
      tag={message.threadRef}
      toggleLabel={`Open task ${message.taskRef}, discussion ${message.threadRef}`}
      onOpen={() => openTask(message.taskRef)}
      body={() => <AssistantMarkdown content={message.content} layoutWidth={layoutWidth} />}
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
}: {
  openTask?: (ref: string) => void;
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
  if (discussion && openTask) return <DiscussionTile message={discussion} openTask={openTask} layoutWidth={layoutWidth} />;
  // Collapsed by default (Earl, 2026-11-22): the head names the sender.
  // The shell (glyph, head toggle, caret button, body) is shared with the
  // harness notice tiles.
  const isDm = /\bdm\b/i.test(block.kind) && !block.thread;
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
        <>
          nexus{" "}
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
          <span className="lens-tool-envelope-person">
            <span className="lens-tool-envelope-dot">{initials}</span>
            {block.from}
          </span>
        </>
      }
      // Same envelope rows as the opened send chip (O1).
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
          <dt>msg</dt>
          <dd className="lens-tool-envelope-msg">
            <AssistantMarkdown content={block.body} layoutWidth={layoutWidth} />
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

export function makeNexusSignalTurn(
  openSideChat?: (
    mode: "thread" | "session" | "dm",
    target: string,
    me?: string,
  ) => void,
  openTask?: (ref: string) => void,
) {
  return function NexusSignalTurn({
    content,
    layoutWidth,
    timestamp,
    metadata,
  }: SpecialChatRowRendererProps) {
    const discussion = metadata?.taskDiscussion;
    if (discussion && typeof discussion === "object" && "taskRef" in discussion && typeof discussion.taskRef === "string" &&
        "threadRef" in discussion && typeof discussion.threadRef === "string" && openTask) {
      return <div className="nx-signal-turn u-stack u-min-w-0">
        <DiscussionTile message={{ taskRef: discussion.taskRef, threadRef: discussion.threadRef, content }} openTask={openTask} layoutWidth={layoutWidth} />
      </div>;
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
            />
          ),
        )}
      </div>
    );
  };
}

/** Renderer without navigation — kept for registration fallbacks/tests. */
export const NexusSignalTurn = makeNexusSignalTurn();
