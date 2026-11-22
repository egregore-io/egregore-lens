// D5 "signal tile" — Earl's picked rendering (2026-07-05) for nexus BUS
// messages inside AGENT SESSION lanes only (threads keep ChannelMessageTurn).
// A session turn carries bus traffic as <nexus from="…" kind="…"
// [thread="…"]>body</nexus> blocks; each block renders as a tinted tile with
// the FULL body through AssistantMarkdown (code renders for real). NO action
// buttons — the tile is only the rendering. Non-tag remainder text renders as
// plain markdown so nothing in the turn is swallowed.
import { useId, useState } from "react";
import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";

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

function SignalTile({
  block,
  when,
  layoutWidth,
  laneOwner,
  openSideChat,
}: {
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
  // Collapsible like every other chip — header toggles the envelope.
  // Collapsed by default (Earl, 2026-11-22): the head names the sender.
  const [collapsed, setCollapsed] = useState(true);
  const bodyId = useId();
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
    <div className="nx-signal-tile" data-tone={isDm ? "dm" : "post"}>
      <div
        className="nx-signal-head"
        data-clickable="true"
        onClick={() => setCollapsed((previous) => !previous)}
      >
        <span className="nx-signal-glyph" aria-hidden="true">
          {isDm ? "✉" : "⬡"}
        </span>
        <span className="nx-signal-sum">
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
        </span>
        <span className="nx-signal-tag">nexus</span>
        <button
          type="button"
          className="nx-signal-lane-link"
          aria-controls={bodyId}
          aria-expanded={!collapsed}
          aria-label={`Nexus message from ${block.from}`}
          onClick={(event) => {
            event.stopPropagation();
            setCollapsed((previous) => !previous);
          }}
        >
          <span className="nx-signal-caret" data-open={collapsed ? "false" : "true"}>
            ⌄
          </span>
        </button>
      </div>
      {/* Same envelope rows as the opened send chip (O1). */}
      {!collapsed ? (
        <div className="nx-signal-body" id={bodyId}>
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
        </div>
      ) : null}
    </div>
  );
}

export function makeNexusSignalTurn(
  openSideChat?: (
    mode: "thread" | "session" | "dm",
    target: string,
    me?: string,
  ) => void,
) {
  return function NexusSignalTurn({
    content,
    layoutWidth,
    timestamp,
    metadata,
  }: SpecialChatRowRendererProps) {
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
            />
          ),
        )}
      </div>
    );
  };
}

/** Renderer without navigation — kept for registration fallbacks/tests. */
export const NexusSignalTurn = makeNexusSignalTurn();
