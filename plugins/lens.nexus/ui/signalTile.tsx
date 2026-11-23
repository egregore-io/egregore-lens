// D5 "signal tile" — Owner's picked rendering (2026-07-05) for nexus BUS
// messages inside agent session lanes and for Action Board comments.
// A session turn carries bus traffic as <nexus from="…" kind="…"
// [thread="…"]>body</nexus> blocks; each block renders as a tinted tile with
// its message through AssistantMarkdown. Text around the blocks keeps its
// ordinary markdown rendering.
import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import type { ReactNode } from "react";
import { parseTaskDiscussion, type TaskDiscussionMessage } from "./messageThread";
import { SignalTileShell } from "./signalTileShell";

export const NEXUS_SIGNAL_KIND = "nexus_signal";

// (?![\w-]) so <nexus-batch> wrappers do NOT match — otherwise the batch
// envelope swallows the first inner message and renders garbage attrs.
// Match a JSON body with its quoted strings intact: a comment can itself
// contain "</nexus>". Other bus messages end at the ordinary closing tag.
const NEXUS_BLOCK = /<nexus(?![\w-])([^>]*)>(\s*\{(?:[^"<]|"(?:[^"\\]|\\.)*")*?\}\s*|[\s\S]*?)<\/nexus>/g;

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
 * chat (Owner's "side chat" — inspect without leaving the current view). */
function sideChatTarget(
  block: NexusBlock,
  laneOwner: string | null,
): { mode: "thread" | "session" | "dm"; target: string; me?: string } {
  if (block.thread) return { mode: "thread", target: block.thread };
  // DMs and bare posts open the SYNTHETIC DM THREAD with the sender —
  // viewed AS the lane owner (cara's lane + DM from harbor => cara<->harbor).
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

function DiscussionTile({ sender, message, openTask, layoutWidth }: {
  sender: string;
  message: TaskDiscussionMessage;
  openTask?: OpenTaskTab;
  layoutWidth?: number;
}) {
  const { taskRef, threadRef, content } = message;
  const label = `Open task ${taskRef}, comment thread ${threadRef} in a side tab`;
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
          {openTask ? (
            <button
              type="button"
              className="nx-signal-lane-link"
              aria-label={label}
              title={label}
              onClick={(event) => {
                event.stopPropagation();
                openTask(taskRef, threadRef);
              }}
            >
              {taskRef}
            </button>
          ) : taskRef}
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
}: {
  openTask?: OpenTaskTab;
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
    return <DiscussionTile sender={block.from} message={discussion} openTask={openTask} layoutWidth={layoutWidth} />;
  }
  // Collapsed by default (Owner, 2026-11-22): the head names the sender.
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
  openTask?: OpenTaskTab,
) {
  return function NexusSignalTurn({
    content,
    layoutWidth,
    timestamp,
    metadata,
  }: SpecialChatRowRendererProps) {
    const discussion = metadata?.taskDiscussion;
    if (
      discussion && typeof discussion === "object" &&
      "taskRef" in discussion && typeof discussion.taskRef === "string" &&
      "threadRef" in discussion && typeof discussion.threadRef === "string"
    ) {
      const sender = "sender" in discussion && typeof discussion.sender === "string" ? discussion.sender : "?";
      return (
        <div className="nx-signal-turn u-stack u-min-w-0" data-testid="nexus-signal">
          <DiscussionTile
            sender={sender}
            message={{ taskRef: discussion.taskRef, threadRef: discussion.threadRef, content }}
            openTask={openTask}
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
            />
          ),
        )}
      </div>
    );
  };
}

/** Renderer without navigation — kept for registration fallbacks/tests. */
export const NexusSignalTurn = makeNexusSignalTurn();
