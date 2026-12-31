// What the rows of an agent's chat tell that are neither its words nor its steps. The
// rows themselves and their own tiles stay as they are; this is the same content for a
// chat that draws everything that comes by itself alike.
import type { ChatEvent, ChatEventKind, DescribeChatEvent } from "@/ui/features/chat/rendering/chatEvents";
import { completedCompactionTooltip } from "./components/CompactionTranscriptMarker";
import type { NexusSlashCommandPayload } from "./components/SlashCommandMarker";
import { SETUP_STEP } from "./firstMessage";
import { parseHarnessNotice, type HarnessTask } from "./harnessNoticeParser";
import { parseInjectedSystemNotice } from "./injectedSystemNotice";
import { summarizeStructuredNotice } from "./jobNotice";
import type { NexusCompactionEpisode } from "./sessionStreamStore";
import { discussionOf, parseNexusSegments } from "./signalTile";
import { formatFileDiscussionBadge, isDecisionDiscussion, isFileDiscussion } from "./messageThread";

const inside = (body: string, name: string) => new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`, "i").exec(body)?.[1];

/** A task by its own name, and how it went where that is worth a word. */
export function taskEvent(task: HarnessTask, source: string | undefined, starts: boolean): ChatEvent {
  const title = task.title ?? "";
  // `Agent "the name" finished`, `Background command "the name" failed with exit code 1`
  const [, lead = "", quoted = "", rest = ""] = /^([^"\n]{0,60}?)\s*"([\s\S]+)"\s*([^"]*)$/.exec(title) ?? [];
  const name = (quoted || title || "Background task").trim().split("\n", 1)[0]!;
  const went = rest.replace(/\s+/g, " ").replace(/^(?:was|has|is)\s+/i, "").replace(/\s*\(exit code 0\)$/i, "").replace(/\.$/, "").trim();
  const ended = `${task.status ?? ""} ${rest}`;
  // Its own words weigh more than the status: one that waits for its own work has not ended.
  const state = /\b(?:waiting|still|running|in progress|pending)\b/i.test(rest || (task.status ?? "")) ? "running" as const
    : /\b(?:kill|stop|cancel|interrupt)/i.test(ended) ? "stopped" as const
    : /\b(?:fail|error|crash|time(?:d[ _-]?|)out)/i.test(ended) || /exit code [1-9]/i.test(rest) ? "failed" as const : undefined;
  const plain = /^(?:completed|finished|done|succeeded|ended)?$/i.test(went);
  const usage = task.children.find((child) => child.name.toLowerCase() === "usage")?.body ?? "";
  const took = Number(inside(usage, "duration_ms") ?? inside(task.children.map((child) => `<${child.name}>${child.body}</${child.name}>`).join(""), "duration_ms"));
  // What is shown already, and ids: those stand in the text as it came.
  const shown = (name: string) => /^(?:summary|status|result|usage|note)$|(?:^|[-_])id$/i.test(name);
  return {
    kind: /command|shell|script/i.test(lead) ? "command" : /agent|helper|teammate/i.test(lead) ? "helper" : "task",
    name, starts,
    ...(state ? { state } : {}),
    ...(plain ? (state === "stopped" ? { says: "stopped" } : state === "failed" ? { says: "failed" } : {})
      : { says: state === "running" ? "still at work" : went }),
    ...(took > 0 ? { tookMs: took } : {}),
    ...(task.result ? { text: task.result } : {}),
    facts: [
      ...(title.includes("\n") ? [["what it ran", quoted || title] as const] : []),
      ...task.children.filter((child) => !shown(child.name) && child.body.trim() && !child.body.includes("<"))
        .map((child) => [child.name.replace(/[-_]/g, " "), child.body.trim()] as const),
    ],
    ...(source ? { source } : {}),
  };
}

export const describeHarnessNotice: DescribeChatEvent = ({ content }) => {
  const notice = parseHarnessNotice(content);
  if (!notice) return null;
  const starts = notice.wrapper === null;
  return notice.items.map((item, index): ChatEvent => item.kind === "task"
    ? taskEvent(item, index === 0 ? content : undefined, starts)
    : { kind: "message", name: "Report from a helper", text: item.body.trim(), starts, ...(index === 0 ? { source: content } : {}) });
};

const JOB_KINDS: Record<string, ChatEventKind> = { agent: "message", watcher: "watcher", reminder: "reminder", routine: "routine", notice: "notice" };

export const describeSystemNotice: DescribeChatEvent = ({ content, metadata }) => {
  if (typeof metadata?.incomingSender === "string") {
    const sender = metadata.incomingSender;
    const count = Number(metadata.incomingCount);
    return [{
      kind: sender ? "message" : "notice",
      name: sender ? `${sender} wrote${count > 1 ? ` ${count} messages` : ""}` : "Notice",
      says: content.trim().split("\n", 1)[0], text: content, plain: true,
    }];
  }
  if (content === SETUP_STEP) return [{ kind: "notice", name: content, own: true }];
  const notice = parseInjectedSystemNotice(content);
  if (!notice) {
    const trimmed = content.trim();
    if (!trimmed) return null;
    const metaSender = typeof metadata?.systemNoticeSender === "string" ? metadata.systemNoticeSender.trim() : "";
    const metaJobKind = typeof metadata?.systemNoticeJobKind === "string" ? metadata.systemNoticeJobKind.trim() : "";
    if (metaSender || metaJobKind) {
      const firstLine = trimmed.split("\n", 1)[0]!;
      const kind = JOB_KINDS[metaJobKind] ?? "notice";
      return [{
        kind,
        name: firstLine,
        ...(metaSender && metaSender !== firstLine ? { says: metaSender } : {}),
        ...(trimmed !== firstLine ? { text: trimmed } : {}),
        source: content,
        starts: true,
      }];
    }
    // Lens's own line in the course of a chat, or words nobody has a form for.
    return [{ kind: "notice", name: trimmed.split("\n", 1)[0]!, own: true, ...(trimmed.includes("\n") ? { text: content } : {}) }];
  }
  const structured = summarizeStructuredNotice(notice.body, 140);
  return [{
    kind: JOB_KINDS[notice.jobKind] ?? "notice",
    // A job that sends data has no sentence to put first, so its own name leads.
    name: notice.jobKind === "agent" ? `Message from ${notice.sender}` : structured ? notice.sender : notice.summary,
    ...(notice.jobKind === "agent" || structured ? { says: notice.summary } : { says: notice.sender === notice.summary ? undefined : notice.sender }),
    ...(structured ? { facts: structured.fields.map((field) => [field.label, field.value] as const), source: structured.rawJson }
      : notice.body.trim() !== notice.summary ? { text: notice.body, source: content } : { source: content }),
    starts: true,
  }];
};

export const describeCompaction: DescribeChatEvent = ({ metadata }) => {
  const episode = metadata?.compaction as Partial<NexusCompactionEpisode> | null | undefined;
  if (!episode || (episode.phase !== "started" && episode.phase !== "ended")) return null;
  const how = episode.trigger === "manual" ? "by hand" : episode.trigger === "auto" ? "by itself" : undefined;
  return [episode.phase === "started"
    ? { kind: "compaction", name: "Making room in the context", state: "running", says: how, own: true }
    : { kind: "compaction", name: "Context compacted", says: how, own: true, facts: [["when", completedCompactionTooltip(episode as NexusCompactionEpisode)]] }];
};

export const describeSlashCommand: DescribeChatEvent = ({ metadata }) => {
  const sent = metadata?.slashCommand as NexusSlashCommandPayload | null | undefined;
  const command = typeof sent?.command === "string" ? sent.command.trim().replace(/^\/+/, "").toLowerCase() : "";
  if (!sent || !command) return null;
  const { phase } = sent;
  const state = phase === "failed" ? "failed" as const : phase === "running" ? "running" as const : undefined;
  const says = phase === "failed" ? sent.detail || "did not work" : phase === "sent" ? (command === "model" ? "sent" : undefined) : sent.detail && sent.detail !== sent.args ? sent.detail : undefined;
  const [kind, name] = command === "model" ? ["model" as const, sent.args ? `Model: ${sent.args}` : "Model"]
    : command === "clear" ? ["clear" as const, state === "running" ? "Starting over" : phase === "sent" ? "Asked to start over" : phase === "failed" ? "Start over" : "Started over with an empty context"]
    : command === "compact" ? ["compaction" as const, state === "running" ? "Making room in the context" : phase === "sent" ? "Asked to make room in the context" : phase === "failed" ? "Make room in the context" : "Context compacted"]
    : ["notice" as const, `/${command}${sent.args ? ` ${sent.args}` : ""}`];
  return [{ kind, name, state, says, own: true }];
};

type Opens = {
  chat(mode: "thread" | "session" | "dm", target: string, me?: string): void;
  task(ref: string, thread: string): void;
  decision(ref: string, thread: string): void;
  file(path: string, thread: string): void;
};

/** Comments on a ticket, a decision or a file, and messages that came over the bus. */
export function makeDescribeSignal(opens: Opens): DescribeChatEvent {
  return ({ content, metadata }) => {
    // A chat between two keeps the card it has there.
    if ((metadata?.nexus as { mode?: unknown } | undefined)?.mode === "dm") return null;
    const found = discussionOf(metadata, content);
    if (found) {
      const { sender, message } = found;
      const [subject, run] = isFileDiscussion(message)
        ? [formatFileDiscussionBadge(message).label, message.filePath ? () => opens.file(message.filePath!, message.threadRef) : undefined] as const
        : isDecisionDiscussion(message)
          ? [message.decisionRef, () => opens.decision(message.decisionRef, message.threadRef)] as const
          : [message.taskRef, () => opens.task(message.taskRef, message.threadRef)] as const;
      if (message.quiet) {
        return [{ kind: "comment", name: run ? `${sender} commented` : `${sender} commented on ${subject}`, text: "", shown: false, starts: true, own: true,
          ...(run ? { goes: { label: subject, title: "Open the discussion", run } } : {}) }];
      }
      return [{
        kind: "comment", name: run ? `Comment from ${sender}` : `Comment from ${sender} on ${subject}`, text: message.content, shown: message.content.length <= 260, starts: true, own: true,
        says: isFileDiscussion(message) && message.drifted ? "the place has moved" : undefined,
        ...(run ? { goes: { label: subject, title: "Open the discussion", run } } : {}),
        ...(typeof metadata?.sourceText === "string" ? { source: metadata.sourceText } : {}),
      }];
    }
    const segments = parseNexusSegments(content);
    if (!segments.some((segment) => segment.type === "nexus")) return null;
    const me = typeof metadata?.laneOwner === "string" ? metadata.laneOwner : undefined;
    return segments.map((segment): ChatEvent => {
      if (segment.type === "text") return { kind: "message", name: segment.text.split("\n", 1)[0]!, text: segment.text, shown: true, starts: true, own: true };
      const { from, thread, body } = segment.block;
      return {
        kind: "message", name: `Message from ${from}`, text: body, shown: body.length <= 260, starts: true, own: true, source: content,
        goes: { label: thread ? `# ${thread}` : "Open the chat", run: () => (thread ? opens.chat("thread", thread) : opens.chat("dm", from, me)) },
      };
    });
  };
}
