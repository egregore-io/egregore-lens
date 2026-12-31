// Harness notices in an agent session lane (background-task notifications
// and agent messages, alone or in a system reminder) render as the SAME
// D5 signal tile shell: collapsed by default. A subagent's report is folded
// too (D-45): its text is one click away, never an expanded block. A notice shares the shell, not broker provenance: an agent
// message's `from` is reported text (a plain monospace chip, no person
// chip, no lane link, no side chat). The complete original row is kept
// once, verbatim, in a `source` row.
import { humanAgentName } from "@/lib/humanLabels";
import { Fragment, useState } from "react";
import { StatusBadge, type StatusBadgeTone } from "@lens/plugin";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import {
  parseHarnessNotice,
  type HarnessAgentMessage,
  type HarnessTask,
  type NoticeChild,
} from "./harnessNoticeParser";
import { SETUP_STEP } from "./firstMessage";
import {
  parseInjectedSystemNotice,
  resolveSystemNoticeFromMetadata,
} from "./injectedSystemNotice";
import { summarizeStructuredNotice } from "./jobNotice";
import { SignalTileShell } from "./signalTileShell";

export const NEXUS_HARNESS_NOTICE_KIND = "nexus_harness_notice";

function statusTone(status: string): StatusBadgeTone {
  if (/^(complete|completed|done|success|succeeded|ok|passed)$/i.test(status)) return "good";
  if (/^(fail|failed|failure|error|errored|crashed|killed|timeout|timed[ _-]?out)$/i.test(status)) {
    return "danger";
  }
  return "default";
}

function shortId(id: string): string {
  return id.length > 24 ? `${id.slice(0, 12)}…${id.slice(-6)}` : id;
}

/** A child's value for the details list; a child holding only simple
 * elements reads "name value · name value". */
function childValue(child: NoticeChild): string {
  const body = child.body.trim();
  const parts = Array.from(body.matchAll(/<([A-Za-z_][\w.-]*)>([^<]*)<\/\1>/g));
  const flat = parts.length > 0 && body.replace(/<([A-Za-z_][\w.-]*)>[^<]*<\/\1>/g, "").trim() === "";
  const value = flat ? parts.map((part) => `${part[1]} ${part[2]!.trim()}`).join(" · ") : body;
  return child.attrs ? `${child.attrs} · ${value}` : value;
}

function SourceRow({ original }: { original: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <dt>source</dt>
      <dd>
        <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
          <summary className="lens-tool-envelope-sent">original</summary>
          {open ? <pre className="lens-raw-code">{original}</pre> : null}
        </details>
      </dd>
    </>
  );
}

function TrailingRows({
  context,
  contextLabel = "note",
  layoutWidth,
  original,
}: {
  context: string | null;
  contextLabel?: string;
  layoutWidth?: number;
  original: string | null;
}) {
  return (
    <>
      {context ? (
        <>
          <dt>{contextLabel}</dt>
          <dd className="lens-tool-envelope-msg">
            <AssistantMarkdown content={context} layoutWidth={layoutWidth} />
          </dd>
        </>
      ) : null}
      {original !== null ? <SourceRow original={original} /> : null}
    </>
  );
}

function TaskTile({
  context,
  layoutWidth,
  original,
  task,
  wrapped,
}: {
  context: string | null;
  layoutWidth?: number;
  original: string | null;
  task: HarnessTask;
  wrapped: boolean;
}) {
  const title = task.title ?? "task notification";
  return (
    <SignalTileShell
      tone="post"
      glyph="◷"
      tag="task"
      toggleLabel={`Task notification: ${title}${task.status ? `, ${task.status}` : ""}`}
      summary={
        <>
          <span className="u-min-w-0 u-truncate">{title}</span>
          {task.status ? (
            <StatusBadge className="u-shrink-0" tone={statusTone(task.status)}>
              {task.status}
            </StatusBadge>
          ) : null}
        </>
      }
      body={() => (
        <dl className="lens-tool-envelope" data-variant="notice">
          {task.result !== null ? (
            <>
              <dt>result</dt>
              <dd className="lens-tool-envelope-msg">
                <AssistantMarkdown content={task.result} layoutWidth={layoutWidth} />
              </dd>
            </>
          ) : null}
          {task.children
            .filter((child) => child.name.toLowerCase() !== "result")
            .map((child, index) => (
              <Fragment key={`${child.name}-${index}`}>
                <dt>{child.name}</dt>
                <dd className="lens-tool-envelope-sent">{childValue(child)}</dd>
              </Fragment>
            ))}
          <TrailingRows
            context={context}
            contextLabel={wrapped ? "reminder" : "note"}
            layoutWidth={layoutWidth}
            original={original}
          />
        </dl>
      )}
    />
  );
}

function noticeTime(timestamp: number | undefined): string | null {
  return typeof timestamp === "number" && timestamp > 0
    ? new Date(timestamp).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : null;
}

function AgentTile({
  agent,
  context,
  layoutWidth,
  original,
  when,
}: {
  agent: HarnessAgentMessage;
  context: string | null;
  layoutWidth?: number;
  original: string | null;
  when: string | null;
}) {
  // Reported sender: plain monospace text, not a person chip or a link.
  const senderLabel = humanAgentName(agent.from);
  const reported = (
    <StatusBadge className="u-min-w-0 lens-tool-envelope-sent" title={`reported sender ${senderLabel}`}>
      <span className="u-truncate">{shortId(senderLabel)}</span>
    </StatusBadge>
  );
  // D-45: "the pm makes the report". A subagent's report
  // is a quiet, folded row: which subagent, that it reported, when. Its text
  // is one click away; the parent agent's own message after it is what
  // reads as the report. Never drawn as the person's own text.
  return (
    <SignalTileShell
      tone="dm"
      glyph="◈"
      tag="agent"
      toggleLabel={`Agent message, reported sender ${senderLabel}`}
      summary={
        <>
          {/* Both shrink in a narrow pane; the full id stays in the title. */}
          <span className="u-min-w-0 u-truncate">subagent</span>
          {reported}
          <span className="u-shrink-0 nx-signal-chan">reported{when ? ` · ${when}` : ""}</span>
        </>
      }
      body={() => (
        <>
          <div className="nx-signal-preview" data-testid="nexus-subagent-report">
            <AssistantMarkdown content={agent.body.trim()} layoutWidth={layoutWidth} />
          </div>
          <dl className="lens-tool-envelope" data-variant="notice">
            <dt>reported</dt>
            <dd className="lens-tool-envelope-sent">{agent.attrs}</dd>
            <TrailingRows context={context} layoutWidth={layoutWidth} original={original} />
          </dl>
        </>
      )}
    />
  );
}

export function HarnessNoticeTurn({ content, layoutWidth, timestamp }: SpecialChatRowRendererProps) {
  const notice = parseHarnessNotice(content);
  if (!notice) {
    // Not a supported notice after all: readable markdown, never blank.
    return (
      <div className="nx-signal-turn u-stack u-min-w-0" data-testid="nexus-notice">
        <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
      </div>
    );
  }
  return (
    <div className="nx-signal-turn u-stack u-min-w-0" data-testid="nexus-notice">
      {notice.items.map((item, index) => {
        // The harness prose and the verbatim row ride the first tile once.
        const context = index === 0 && notice.context ? notice.context : null;
        const original = index === 0 ? content : null;
        return item.kind === "task" ? (
          <TaskTile
            key={`task-${index}`}
            context={context}
            layoutWidth={layoutWidth}
            original={original}
            task={item}
            wrapped={notice.wrapper !== null}
          />
        ) : (
          <AgentTile
            key={`agent-${index}`}
            agent={item}
            context={context}
            layoutWidth={layoutWidth}
            original={original}
            when={noticeTime(timestamp)}
          />
        );
      })}
    </div>
  );
}

export function SystemNoticeTurn({
  content,
  layoutWidth,
  metadata,
  timestamp,
}: SpecialChatRowRendererProps) {
  if (typeof metadata?.incomingSender === "string") {
    return <details className="nx-signal-turn">
      <summary>{metadata.incomingSender ? `${metadata.incomingSender} wrote` : "Notice"}</summary>
      <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{content}</div>
    </details>;
  }
  if (content === SETUP_STEP) return <p className="nx-setup-step">{content}</p>;
  const notice =
    parseInjectedSystemNotice(content) ??
    resolveSystemNoticeFromMetadata(content, metadata);
  if (!notice) {
    return (
      <div className="nx-signal-turn u-stack u-min-w-0" data-testid="nexus-system-notice">
        <AssistantMarkdown content={content} layoutWidth={layoutWidth} />
      </div>
    );
  }
  const when = noticeTime(timestamp);
  const structured = summarizeStructuredNotice(notice.body, 140);
  const wakeupSource =
    typeof metadata?.wakeupSource === "string" && metadata.wakeupSource.trim().length > 0
      ? metadata.wakeupSource.trim()
      : null;
  const glyph =
    notice.jobKind === "agent"
      ? "◈"
      : notice.jobKind === "watcher"
        ? "◎"
        : notice.jobKind === "reminder"
          ? "◷"
          : notice.jobKind === "routine"
            ? "↻"
            : "◉";
  const tag = notice.jobKind === "agent" ? "agent" : notice.jobKind;
  const senderLabel =
    notice.jobKind === "agent"
      ? `Agent notice from ${notice.sender}`
      : `Sent by ${notice.jobKind} ${notice.sender}`;
  const fullSenderLabel =
    wakeupSource && !notice.sender.includes(wakeupSource)
      ? `${senderLabel} (${wakeupSource})`
      : senderLabel;
  return (
    <div
      className="nx-signal-turn u-stack u-min-w-0"
      data-testid="nexus-system-notice"
      data-job-kind={notice.jobKind}
    >
      <SignalTileShell
        tone={notice.kind === "agent" ? "dm" : "post"}
        glyph={glyph}
        tag={tag}
        toggleLabel={fullSenderLabel}
        summary={
          <>
            <StatusBadge
              className="u-min-w-0 lens-tool-envelope-sent"
              title={fullSenderLabel}
            >
              <span className="u-truncate">{notice.sender}</span>
            </StatusBadge>
            <span className="u-min-w-0 u-truncate">{notice.summary}</span>
            {when ? <span className="u-shrink-0 nx-signal-chan">{when}</span> : null}
          </>
        }
        body={() =>
          structured ? (
            <dl className="lens-tool-envelope" data-variant="notice">
              {structured.fields.map((field) => (
                <Fragment key={`${field.label}:${field.value}`}>
                  <dt>{field.label}</dt>
                  <dd className="lens-tool-envelope-sent">{field.value}</dd>
                </Fragment>
              ))}
              {wakeupSource ? (
                <>
                  <dt>wakeup</dt>
                  <dd className="lens-tool-envelope-sent">{wakeupSource}</dd>
                </>
              ) : null}
              <SourceRow original={structured.rawJson} />
            </dl>
          ) : (
            <>
              <div className="nx-signal-preview">
                <AssistantMarkdown content={notice.body} layoutWidth={layoutWidth} />
              </div>
              {wakeupSource ? (
                <dl className="lens-tool-envelope" data-variant="notice">
                  <dt>wakeup</dt>
                  <dd className="lens-tool-envelope-sent">{wakeupSource}</dd>
                </dl>
              ) : null}
            </>
          )
        }
      />
    </div>
  );
}
