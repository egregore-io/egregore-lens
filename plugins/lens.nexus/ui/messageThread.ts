import { defineLensCommand, readLensCommandOfType } from "./lensCommands";

/** Presentation projection of an ordinary Action Board message. Sender and
 * delivery authority never come from this object. */
export interface TaskDiscussionMessage {
  taskRef: string;
  threadRef: string;
  content: string;
}

const PAYLOAD_KEYS = ["type", "id", "seq", "content", "reply", "history"];

/**
 * The first registered Lens command: an Action Board discussion message
 * (`message-thread`, source `action-board`). Its content is in the payload,
 * or follows the object on the next lines (a long reply); never both.
 */
export const MESSAGE_THREAD_COMMAND = defineLensCommand<TaskDiscussionMessage>({
  type: "message-thread",
  description: "A comment on an Action Board task's discussion (drawn as a comment tile).",
  allowsTrailingText: true,
  read({ source, payload, trailingText }) {
    if (source !== "action-board") return null;
    if (payload.type !== "task" ||
        Object.keys(payload).some((key) => !PAYLOAD_KEYS.includes(key)) ||
        ("seq" in payload && (typeof payload.seq !== "number" || !Number.isSafeInteger(payload.seq) || payload.seq < 0)) ||
        ("reply" in payload && typeof payload.reply !== "string") ||
        ("history" in payload && typeof payload.history !== "string")) return null;
    const match = /^(T-[1-9]\d*)\/(TH-[1-9]\d*)$/.exec(String(payload.id));
    if (!match || (trailingText !== null && "content" in payload)) return null;
    const content = trailingText ?? payload.content;
    return typeof content === "string" ? { taskRef: match[1]!, threadRef: match[2]!, content } : null;
  },
});

export function parseTaskDiscussion(body: string): TaskDiscussionMessage | null {
  return readLensCommandOfType(MESSAGE_THREAD_COMMAND, body, { when: 0 });
}
