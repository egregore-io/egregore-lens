// D5 "signal tile" — Operator's picked rendering for nexus BUS
// messages inside agent session lanes and for Action Board comments.
// A session turn carries bus traffic as <nexus from="…" kind="…"
// [thread="…"]>body</nexus> blocks; each block renders as a tinted tile with
// its message through AssistantMarkdown. Text around the blocks keeps its
// ordinary markdown rendering.
import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import type { ReactNode } from "react";
import {
  formatFileDiscussionBadge,
  isDecisionDiscussion,
  isFileDiscussion,
  discussionExtras,
  parseTaskDiscussion,
  type DiscussionMessage,
} from "./messageThread";
import { COMMENT_MESSAGE_PATTERN } from "@/threads/commentMessage";
import { SignalTileShell } from "./signalTileShell";
import { elementOpener, isElementDiscussion } from "./elementDiscussion";
import { CommentedLine } from "./CommentedLine";
import { ActionBoardCommentCard } from "./ActionBoardCommentCard";
import { useLensRuntimeOptional } from "@/runtime";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { openDiscussionReference } from "@/ui/features/references/openDiscussionReference";
import { relayedCommentOf } from "./actionBoardRelay";
import { CommentMore, useDiscussionPlace } from "./CommentMore";

export const NEXUS_SIGNAL_KIND = "nexus_signal";

// (?![\w-]) so <nexus-batch> wrappers do NOT match — otherwise the batch
// envelope swallows the first inner message and renders garbage attrs.
// Match a JSON body with its quoted strings intact: a comment can itself
// contain "</nexus>". Other bus messages end at the ordinary closing tag.
const NEXUS_BLOCK = new RegExp(String.raw`<nexus(?![\w-])([^>]*)>(\s*\{(?:[^"<]|"(?:[^"\\]|\\.)*")*?\}\s*|\s*` + COMMENT_MESSAGE_PATTERN + String.raw`\s*|[\s\S]*?)<\/nexus>`, "g");

/** One bus block starting exactly at `at` (sticky), or null. */
export function nexusBlockAt(content: string, at: number): RegExpExecArray | null {
  const sticky = new RegExp(NEXUS_BLOCK.source, "y");
  sticky.lastIndex = at;
  return sticky.exec(content);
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
  NEXUS_BLOCK.lastIndex = 0;
  // The paste envelope is removed before the row gets here (chatContract),
  // and only when well formed; anything left is the person's own text.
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
        scope: attrs.scope ?? "",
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
 * chat (Operator's "side chat" — inspect without leaving the current view). */
function sideChatTarget(
  block: NexusBlock,
  laneOwner: string | null,
): { mode: "thread" | "session" | "dm"; target: string; me?: string } {
  if (block.thread) return { mode: "thread", target: block.thread };
  // DMs and bare posts open the SYNTHETIC DM THREAD with the sender —
  // viewed AS the lane owner (author's lane + DM from editor => author<->editor).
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
type OpenFileTab = (filePath: string, threadRef: string) => void;

type TileProps = {
  sender: string;
  message: DiscussionMessage;
  openTask?: OpenTaskTab;
  openDecision?: OpenDecisionTab;
  openFile?: OpenFileTab;
  layoutWidth?: number;
};
function DiscussionTile(props: TileProps) {
  return props.message.quiet ? <CommentedLine author={props.sender} message={props.message} /> : <AnswerTile {...props} />;
}

/** An agent's answer on a task, a decision or a file: one tile, each opening its own discussion. */
function AnswerTile({ sender, message: written, openTask, openDecision, openFile, layoutWidth }: TileProps) {
  const layout = useLayoutPortOptional();
  const runtime = useLensRuntimeOptional();
  const { message, title: name } = useDiscussionPlace(written);
  const { threadRef, content } = message;
  let subjectRef: string;
  let open: (() => void) | undefined;
  let label: string;
  let title: string;
  let drifted = false;
  if (isFileDiscussion(message)) {
    const fileBadge = formatFileDiscussionBadge(message);
    subjectRef = fileBadge.label;
    open = isElementDiscussion(message) ? elementOpener(message)
      : openFile && message.filePath
        ? () => openFile(message.filePath!, threadRef)
        : layout ? () => void openDiscussionReference(threadRef, layout, undefined, runtime) : undefined;
    label = message.filePath ? `Open file ${fileBadge.title} in Files` : fileBadge.openLabel;
    title = fileBadge.title;
    drifted = Boolean(message.drifted);
  } else if (isDecisionDiscussion(message)) {
    subjectRef = message.decisionRef;
    open = openDecision && (() => openDecision(message.decisionRef, threadRef));
    label = `Open decision ${subjectRef} in a side tab`;
    title = name ?? label;
  } else {
    subjectRef = message.taskRef;
    open = openTask && (() => openTask(message.taskRef, threadRef));
    label = `Open task ${subjectRef} in a side tab`;
    title = name ?? label;
  }
  return (
    <SignalTileShell
      tone="post"
      glyph="⬡"
      summary={
        <SignalSummary sender={sender}>
          <span className="nx-signal-chan">{message.answer ? "· answer" : "· comment"}</span>
        </SignalSummary>
      }
      tag={
        <>
          {open ? (
            <button
              type="button"
              className="nx-signal-lane-link"
              aria-label={label}
              title={title}
              onClick={(event) => {
                event.stopPropagation();
                open();
              }}
            >
              {subjectRef}
            </button>
          ) : subjectRef}
          {drifted ? " · drifted" : null}
        </>
      }
      toggleLabel={`Nexus ${message.answer ? "answer" : "comment"} from ${sender}`}
      initiallyExpanded={content.length <= 260}
      body={() => <><AssistantMarkdown content={content} layoutWidth={layoutWidth} /><CommentMore message={message} layoutWidth={layoutWidth} /></>}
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
  openFile,
}: {
  openTask?: OpenTaskTab;
  openDecision?: OpenDecisionTab;
  openFile?: OpenFileTab;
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
        openFile={openFile}
        layoutWidth={layoutWidth}
      />
    );
  }
  // The head names the sender and the place; the message text always shows
  // under it, as a conversation row. The envelope details
  // (from, received) stay collapsed by default. The shell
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

/** The comment a projected row carries (`taskDiscussion`, `decisionDiscussion`, or `fileDiscussion`). */
export function discussionOf(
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
      ? { taskRef: ref, threadRef, content, ...discussionExtras(value) }
      : { decisionRef: ref, threadRef, content, ...discussionExtras(value) };
    return { sender: text(value, "sender") ?? "?", message };
  }
  const fileValue = metadata?.fileDiscussion;
  if (fileValue && typeof fileValue === "object") {
    const threadRef = text(fileValue, "threadRef");
    const rawKind = text(fileValue, "fileKind");
    const fileKind = rawKind === "file_mark" || rawKind === "element" ? rawKind : "file";
    if (threadRef) {
      const at = text(fileValue, "at") ?? undefined;
      const filePath = text(fileValue, "filePath") ?? undefined;
      const fileName = text(fileValue, "fileName") ?? undefined;
      const link = text(fileValue, "link") ?? undefined;
      const lines = text(fileValue, "lines") ?? undefined;
      const markLabel = text(fileValue, "markLabel") ?? undefined;
      const drifted = (fileValue as Record<string, unknown>).drifted === true ? true : undefined;
      return {
        sender: text(fileValue, "sender") ?? "?",
        message: {
          fileKind,
          threadRef,
          content,
          ...(at ? { at } : {}),
          ...(filePath ? { filePath } : {}),
          ...(fileName ? { fileName } : {}),
          ...(link ? { link } : {}),
          ...(lines ? { lines } : {}),
          ...(markLabel ? { markLabel } : {}),
          ...(drifted ? { drifted } : {}),
          ...discussionExtras(fileValue),
        },
      };
    }
  }
  return null;
}

function isDmRow(metadata: SpecialChatRowRendererProps["metadata"]): boolean {
  const nexus = metadata?.nexus;
  return Boolean(nexus && typeof nexus === "object" && (nexus as Record<string, unknown>).mode === "dm");
}

function messageIdOf(metadata: SpecialChatRowRendererProps["metadata"]): string | null {
  const id = (metadata?.nexus as { producerMessageId?: unknown } | undefined)?.producerMessageId;
  return typeof id === "string" ? id : null;
}

export function makeNexusSignalTurn(
  openSideChat?: (
    mode: "thread" | "session" | "dm",
    target: string,
    me?: string,
  ) => void,
  openTask?: OpenTaskTab,
  openDecision?: OpenDecisionTab,
  openFile?: OpenFileTab,
) {
  return function NexusSignalTurn({
    content,
    layoutWidth,
    timestamp,
    metadata,
  }: SpecialChatRowRendererProps) {
    const discussion = discussionOf(metadata, content);
    const comment = discussion && isDmRow(metadata) ? relayedCommentOf(discussion.message) : null;
    if (discussion && comment) {
      // an Action Board comment in a DM lane is the board relaying a
      // person's comment, drawn as the comment card the Brief's DM preview uses.
      return (
        <div className="nx-signal-turn u-stack u-min-w-0" data-testid="nexus-signal">
          <ActionBoardCommentCard
            author={discussion.sender}
            comment={comment}
            layoutWidth={layoutWidth}
            messageId={messageIdOf(metadata)}
            onOpenThread={
              "fileKind" in comment ? undefined
                : comment.subjectKind === "decision"
                ? openDecision && (() => openDecision(comment.subjectRef, comment.threadRef))
                : openTask && (() => openTask(comment.subjectRef, comment.threadRef))
            }
          />
        </div>
      );
    }
    if (discussion) {
      return (
        <div className="nx-signal-turn u-stack u-min-w-0" data-testid="nexus-signal">
          <DiscussionTile
            sender={discussion.sender}
            message={discussion.message}
            openTask={openTask}
            openDecision={openDecision}
            openFile={openFile}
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
              openFile={openFile}
            />
          ),
        )}
      </div>
    );
  };
}

/** Renderer without navigation — kept for registration fallbacks/tests. */
export const NexusSignalTurn = makeNexusSignalTurn();
