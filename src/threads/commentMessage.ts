// The message that an agent gets for something a person wrote on a place in Lens. Three lines, the same for every place:
// who and where, the words, and how to go on. Everything else is saved with the discussion, where the agent can look it up.
// Whatever writes to an agent about a place uses this, and whatever shows such a message in a chat reads it here.
import type { CommentThread } from "../runtime/types/comments";
import { splitLines } from "./fileAnchors";

/** Where a discussion on a file is at this moment. */
export type PlaceNow = {
  path: string; lines?: { start: number; end: number }; section?: string[]; marked?: string; note?: string;
  page?: number; version?: number; mark?: number;
  revision?: { commit: string; branch?: string }; worktreePath?: string | null;
};
/**
 * How one kind of place names itself to an agent. It is declared with the place, beside who owns its discussions: another kind
 * brings its own, and nothing here changes. `more`: how to look it up, when that is not the discussion alone.
 * `about`: what was stored of the place when the discussion began.
 */
export type DescribePlace = (now: () => Promise<PlaceNow>, about?: CommentThread["subject"]) => Promise<{ on: string; more?: string }>;
export type CommentMessage = {
  author: string;
  on: string;
  /** The discussion, `TH-<n>`. */
  thread: string;
  comment: string;
  /** By where each one is, for an agent on this computer. */
  attachments?: readonly { name: string }[];
  /** Where to find what is not in here. */
  more: string;
  /** The comment's address, which the answer names. */
  address: string;
  /** Agents have Lens's command on this computer. */
  command?: boolean;
  /** Optional custom reply command and instruction line (from Lens settings). */
  replyInstruction?: Partial<ReplyInstructionConfig> | null;
};

export type ReplyInstructionConfig = {
  command: string;
  line: string;
};

export const DEFAULT_REPLY_COMMAND = "lens thread reply";
export const DEFAULT_REPLY_LINE =
  'Answer with: {command} {address} "your answer" (without that command: a message to the person that begins with {address})';

/** Check whether a reply instruction still names a way that works for agents to answer. */
export function validateReplyInstruction(
  config: Partial<ReplyInstructionConfig> | null | undefined,
): { valid: boolean; warning: string | null } {
  const command = (config?.command ?? DEFAULT_REPLY_COMMAND).replace(/\s+/g, " ").trim();
  const line = (config?.line ?? DEFAULT_REPLY_LINE).replace(/\s+/g, " ").trim();
  if (!line) {
    return {
      valid: false,
      warning: "The reply line is empty, so agents will not be told how to answer.",
    };
  }
  if (!line.includes("{address}")) {
    return {
      valid: false,
      warning: "Include {address} so agents know which comment to answer.",
    };
  }
  if (line.includes("{command}") && !command) {
    return {
      valid: false,
      warning: "The reply line uses {command}, but the reply command or tool is empty.",
    };
  }
  const hasCommand = (line.includes("{command}") && command.length > 0) || /\blens\s+thread\s+reply\b/i.test(line);
  const hasDirectReply = /\b(?:begins?\s+with|start(?:s|ing)?\s+with|prefix(?:ed)?\s+with)\s+\{address\}/i.test(line);
  if (!hasCommand && !hasDirectReply) {
    return {
      valid: false,
      warning:
        "This text no longer names a working way to answer. Include {command} or tell agents to begin their message with {address}.",
    };
  }
  return { valid: true, warning: null };
}

/**
 * How an agent answers, in one line. The command works for every agent on this computer, also for one whose words in its own
 * chat reach nobody. An agent elsewhere writes a message instead. The only place with these words.
 */
export function renderReplyLine(
  address: string,
  config?: Partial<ReplyInstructionConfig> | null,
  allowCommand = true,
): string {
  if (!allowCommand) {
    return `Answer with: a message to the person that begins with ${address}`;
  }
  const useCustom = config != null && validateReplyInstruction(config).valid;
  const command = useCustom
    ? (config.command ?? DEFAULT_REPLY_COMMAND).replace(/\s+/g, " ").trim()
    : DEFAULT_REPLY_COMMAND;
  const template = useCustom
    ? (config.line ?? DEFAULT_REPLY_LINE).replace(/\s+/g, " ").trim()
    : DEFAULT_REPLY_LINE;
  return template.replaceAll("{command}", command).replaceAll("{address}", address);
}

export const howToAnswer = (address: string, command = true) => renderReplyLine(address, null, command);
export const historyCommand = (thread: string) => "lens thread history " + thread;
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
/** Words for a first line: on one line, short, and without quotes of their own. */
export function inWords(text: string, most = 60) {
  const chars = Array.from(oneLine(text).replaceAll('"', "'"));
  return chars.length > most ? chars.slice(0, most - 1).join("") + "…" : chars.join("");
}

export const describeFile: DescribePlace = async now => {
  const { path, lines, revision, marked, worktreePath } = await now();
  const span = lines ? ":" + lines.start + (lines.end === lines.start ? "" : "-" + lines.end) : "";
  if (revision) {
    const short = revision.commit.slice(0, 9);
    const tag = revision.branch ? `${revision.branch} @ ${short}` : short;
    if (worktreePath) return { on: `${worktreePath}${span} (${tag})` };
    const quote = marked ? ` — "${inWords(marked)}"` : "";
    return { on: `${path}${span} (${tag})${quote}` };
  }
  return { on: path + span };
};
/** A mark on a page: what stands there, in the words that are marked. */
export const describeMark: DescribePlace = async now => {
  const { path, page, marked } = await now();
  return { on: path + ", " + (marked ? `"${inWords(marked)}"` : "page " + page) };
};
/** Something that a plugin shows: by its title, and the link that leads there. */
export const describeElement: DescribePlace = async (_now, about) => {
  const { title, link } = (about ?? {}) as { title?: unknown; link?: unknown };
  if (typeof title !== "string" || typeof link !== "string") throw new Error("Element subject changed");
  return { on: `"${inWords(title, 120)}", ${link}` };
};
const ELEMENT = /^"([^"]+)", ([a-z][a-z0-9+.-]*:\/\/\S+)$/;

/** So long may one message to an agent be. A single comment (8000 characters at most) always fits; the rest is read with the command at its end. */
export const MOST_MESSAGE = 12_000;
const lengthOf = (text: string) => Array.from(text).length;
/** The page or file alone, without the part of it that a comment is on. */
const wholePlace = (on: string) => ELEMENT.test(on) ? on : on.replace(/(?:, (?:"[^"]*"|page \d+)|:\d+(?:-\d+)?)$/, "");

/**
 * The message for comments that go to one agent together, in this order. The first line says how many there are, each has
 * its own address to answer, and the last line is the command that opens all of it, also what did not fit.
 */
export function writeCommentMessages(comments: readonly CommentMessage[]): string {
  const [first] = comments;
  if (!first) throw new Error("A message needs a comment");
  const threads = [...new Set(comments.map(({ thread }) => thread))];
  const places = [...new Set(comments.map(({ on }) => wholePlace(oneLine(on))))];
  const more = "More: " + [...new Set(comments.map(({ more }) => more))].join(", ");
  const one = ({ on, thread, comment, attachments, address, command, replyInstruction }: CommentMessage, words = comment.trim()) => [
    ...(threads.length > 1 ? [`On ${oneLine(on)} (${thread}):`] : []),
    `"${words}"`,
    ...(attachments?.length ? ["Attached: " + attachments.map(({ name }) => name).join(", ")] : []),
    renderReplyLine(address, replyInstruction, command).replace(/\.$/, "") + ".",
  ].join("\n");
  const write = (shown: number, words?: string) => {
    const count = comments.length === 1 ? "" : `${comments.length} comments${shown < comments.length ? `, ${shown} shown here,` : ""} `;
    const on = threads.length > 1 && places.length === 1 ? places[0]! : oneLine(first.on);
    return `${oneLine(first.author)}, ${count}on ${on} (${threads.join(", ")}):\n`
      + (shown === 1 ? one(first, words) : comments.slice(0, shown).map((comment) => one(comment)).join("\n\n"))
      + (comments.length === 1 ? " " : "\n") + more;
  };
  let shown = comments.length;
  while (shown > 1 && lengthOf(write(shown)) > MOST_MESSAGE) shown--;
  const whole = write(shown);
  const over = shown === 1 ? lengthOf(whole) - MOST_MESSAGE : 0;
  // Even one alone is too long: its beginning, and the command for all of it.
  return over > 0 ? write(1, Array.from(first.comment.trim()).slice(0, -over - 1).join("") + "…") : whole;
}

export const writeCommentMessage = (comment: CommentMessage): string => writeCommentMessages([comment]);

/**
 * Every discussion that such a message has words of or points to: the list that ends its first line. A number anywhere
 * else, as in the title of the place, is only text.
 */
export const discussionsIn = (message: string): string[] =>
  / \((TH-[1-9]\d*(?:, TH-[1-9]\d*)*)\):[ \t\r]*$/.exec(message.split("\n", 1)[0]!)?.[1]!.split(", ") ?? [];

const REFS = String.raw`\(TH-[1-9]\d*(?:, TH-[1-9]\d*)*\):\s+`;
/** How such a message begins, up to the first words of the person. */
export const COMMENT_MESSAGE_START = String.raw`[^\n:<]{1,120}?, (?:[1-9]\d* comments(?:, [1-9]\d* shown here,)? )?on [^\n]+? ${REFS}(?:On [^\n]+? ${REFS})?"`;
const HEAD = new RegExp(String.raw`^\s*[^\n:]{1,120}?, (?:[1-9]\d* comments(?:, [1-9]\d* shown here,)? )?on ("[^"\n]+", [a-z][a-z0-9+.-]*:\/\/\S+|[^\n]+?) \((TH-[1-9]\d*)(?:, TH-[1-9]\d*)*\):\s+(?:On [^\n]+? ${REFS})?"`);
// Messages of before said "Reply here"; standard and customized reply lines carry a comment address (TH-n:xxx) before ". More: ".
const HOW = String.raw`(?:Reply here(?:, beginning with \S+)?|[^\n<]*?\bTH-[1-9]\d*(?::[0-9a-f]{3})+[^\n<]*?)\.\s+More: `;
const TAIL = new RegExp(String.raw`"\s+(?:Attached: ([^\n]*?)\s+)?` + HOW + String.raw`([^\n]*)\s*$`);

/** One whole message as a pattern, for whoever finds it between other text: the words in it may look like anything, its end does not. */
export const COMMENT_MESSAGE_PATTERN = COMMENT_MESSAGE_START + String.raw`[\s\S]*?"\s+(?:Attached: [^\n]*?\s+)?` + HOW + String.raw`[^\n<]*`;
/** Between two comments of one message: how to answer the first, and where the second is. */
const NEXT = new RegExp(String.raw`"\s+(?:Attached: [^\n]*\s+)?[^\n<]*?\bTH-[1-9]\d*(?::[0-9a-f]{3})+[^\n<]*\n\n(?:On [^\n]+? ${REFS})?"`, "g");

type Read = { type: "message-thread"; source: string; payload: Record<string, unknown> };
/**
 * Such a message in the shape of the former one, for the chat. A list may hand over only its beginning, or all of it on one
 * line: what is there counts. Null for any other text.
 */
export function readCommentMessage(body: string): Read | null {
  const head = HEAD.exec(body);
  if (!head) return null;
  const [whole, on, thread] = head;
  const rest = body.slice(whole.length);
  const tail = TAIL.exec(rest);
  const ref = /^([TD])-[1-9]\d*(?= )/.exec(on!);
  const element = ELEMENT.exec(on!);
  const content = (tail ? rest.slice(0, tail.index) : rest).replace(NEXT, "\n\n");
  const attachments = tail?.[1] ? { attachments: tail[1].split(", ").map(file => ({ name: file.split(/[\\/]/).at(-1)! })) } : {};
  if (element) {
    return { type: "message-thread", source: "element", payload: { id: thread, type: "element", seq: 0, content, title: element[1], link: element[2], ...attachments } };
  }
  const mark = /^(.+), (?:"[^"]*"|page \d+)$/.exec(on!);
  const type = ref ? (ref[1] === "T" ? "task" : "decision") : mark ? "file_mark" : "file";
  return { type: "message-thread", source: ref ? "action-board" : "file-reader", payload: {
    id: (ref ? ref[0] + "/" : "") + thread, type, seq: 0, content,
    ...(ref ? {} : { at: mark ? mark[1] : on }),
    ...attachments,
  } };
}

/** The address that an answer begins with, however an agent sets it off, and the answer itself. */
export function readBegunWith(body: string): { address: string; content: string } | null {
  const found = /^[\s\ufeff>*_`"'([]*(?:[TD]-[1-9]\d*\/)?(TH-[1-9]\d*(?::[0-9a-f]{3})+)[*_`"')\]]*[\s:.,–—-]*/.exec(body);
  const content = found && body.slice(found[0].length).trim();
  return found && content ? { address: found[1]!, content } : null;
}

/** The headings above a line of Markdown, from the top down. A code block or the page's own data holds none. */
export function sectionOf(lines: readonly string[], start: number): string[] {
  const path: { level: number; text: string }[] = [];
  let fence: string | null = null;
  let at = 0;
  if (lines[0]?.trim() === "---") {
    const end = lines.findIndex((text, index) => index > 0 && text.trim() === "---");
    if (end > 0) at = end + 1;
  }
  for (; at < Math.min(start, lines.length); at++) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(lines[at]!)?.[1];
    if (marker) {
      if (fence === null) fence = marker[0]!;
      else if (marker[0] === fence) fence = null;
      continue;
    }
    const heading = fence === null ? /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[at]!) : null;
    if (!heading) continue;
    const level = heading[1]!.length;
    while (path.length && path.at(-1)!.level >= level) path.pop();
    path.push({ level, text: heading[2]! });
  }
  return path.map(({ text }) => text);
}
export const sectionIn = (path: string, text: string, start: number) =>
  /\.(md|markdown|mdx)$/i.test(path) ? sectionOf(splitLines(text), start) : [];
