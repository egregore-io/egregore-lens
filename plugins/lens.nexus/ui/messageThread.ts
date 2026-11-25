import { defineLensCommand, readLensCommandOfType } from "./lensCommands";

/** Presentation projection of an ordinary Action Board message. Sender and
 * delivery authority never come from this object. */
export interface TaskDiscussionMessage {
  taskRef: string;
  threadRef: string;
  content: string;
}

/** The same projection for a decision's comment thread (`D-<n>/TH-<m>`). */
export interface DecisionDiscussionMessage {
  decisionRef: string;
  threadRef: string;
  content: string;
}

export type DiscussionMessage = TaskDiscussionMessage | DecisionDiscussionMessage;

const PAYLOAD_KEYS = ["type", "id", "seq", "content", "reply", "history"];

/** Each subject type names its discussion by its own alias only. */
const DISCUSSION_IDS: Record<string, RegExp> = {
  task: /^(T-[1-9]\d*)\/(TH-[1-9]\d*)$/,
  decision: /^(D-[1-9]\d*)\/(TH-[1-9]\d*)$/,
};

/**
 * The first registered Lens command: an Action Board discussion message
 * (`message-thread`, source `action-board`) about a task or a decision. Its
 * content is in the payload, or follows the object on the next lines (a long
 * reply); never both.
 */
export const MESSAGE_THREAD_COMMAND = defineLensCommand<DiscussionMessage>({
  type: "message-thread",
  description: "A comment on an Action Board task's or decision's discussion (drawn as a comment tile).",
  allowsTrailingText: true,
  read({ source, payload, trailingText }) {
    if (source !== "action-board") return null;
    const subjectType = typeof payload.type === "string" ? payload.type : "";
    const ids = subjectType === "task" || subjectType === "decision" ? DISCUSSION_IDS[subjectType] : undefined;
    if (!ids ||
        Object.keys(payload).some((key) => !PAYLOAD_KEYS.includes(key)) ||
        ("seq" in payload && (typeof payload.seq !== "number" || !Number.isSafeInteger(payload.seq) || payload.seq < 0)) ||
        ("reply" in payload && typeof payload.reply !== "string") ||
        ("history" in payload && typeof payload.history !== "string")) return null;
    const match = ids.exec(String(payload.id));
    if (!match || (trailingText !== null && "content" in payload)) return null;
    const content = trailingText ?? payload.content;
    if (typeof content !== "string") return null;
    return subjectType === "decision"
      ? { decisionRef: match[1]!, threadRef: match[2]!, content }
      : { taskRef: match[1]!, threadRef: match[2]!, content };
  },
});

export function parseTaskDiscussion(body: string): DiscussionMessage | null {
  return readLensCommandOfType(MESSAGE_THREAD_COMMAND, body, { when: 0 });
}

export function isDecisionDiscussion(message: DiscussionMessage): message is DecisionDiscussionMessage {
  return "decisionRef" in message;
}
