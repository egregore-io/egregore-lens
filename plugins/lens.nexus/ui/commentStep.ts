// What an agent does with a comment, among the steps of its chat: the command that sends an answer
// or asks for earlier messages. Read from what the step holds, never from which program ran it.
import { discussionPlaceName, objectEnd, parseTaskDiscussion, type DiscussionMessage } from "./messageThread";

export type CommentStep = Readonly<{ title: string; text: string }>;
/** Whether Nexus has taken what a step sent: it runs still, it has, or nothing says so. */
export type StepOutcome = "open" | "sent" | "unproven";

// Nexus answers a sent message with its ID, Lens's own command with the message as it stands in the discussion.
const TAKEN = /\bm_[0-9a-f]{32}\b|"ref"\s*:\s*"(?:[TD]-\d+\/)?TH-\d+#/;

/** A result that was left out says nothing by itself: only `accepted`, kept in its place, does. */
export function stepOutcome(tool: { status: string; result?: string; accepted?: boolean }): StepOutcome {
  if (tool.status === "running" || tool.status === "unknown") return "open";
  if (tool.status === "error") return "unproven";
  return tool.accepted || TAKEN.test(tool.result ?? "") ? "sent" : "unproven";
}
const ANSWER: Record<StepOutcome, string> = {
  open: "Answering your comment", sent: "Answered your comment", unproven: "Wrote an answer to your comment",
};

const COMMANDS = ["command", "cmd", "CommandLine", "script"];
const PATHS = ["path", "file_path", "filePath", "filename", "target_file", "TargetFile", "notebook_path"];
/** A step that changes a file. What it writes there may well look like an answer, but it sends nothing. */
function changesFile(params: Record<string, unknown>): boolean {
  let given = params;
  if (typeof params.args === "string") {
    try { given = { ...params, ...JSON.parse(params.args) as object }; } catch { /* Cut off, or no JSON: read as it is. */ }
  }
  return PATHS.some((key) => typeof given[key] === "string") && !COMMANDS.some((key) => key in given);
}

const HEADER = /\{\s*\\*"type\\*"\s*:\s*\\*"message-thread\\*"/;
// Lens's own command for agents, by any name it has had.
const OWN_COMMAND = /(?:\blens(?:-cmd)?(?:\.\w+)?["']?(?:\s+--home\s+(?:"[^"]*"|'(?:[^']|'"'"')*'|\S+))?\s+thread|\blens_thread\.py["']?(?:\s+--home\s+(?:"[^"]*"|'[^']*'|\S+))?)\s+(reply|history)\s+["']?((?:[TD]-[1-9]\d*\/)?TH-[1-9]\d*)(?:#[\d.]+|(?::[0-9a-f]{3})+)?["']?/;

const DM = /\bnexus(?:\.\w+)?["']?\s+dm\b|(?:^|_)dm$/;
const DM_TO_PERSON = /\bnexus(?:\.\w+)?["']?\s+dm\s+["']?h_[0-9a-f]{32}\b/;
// Where Lens leaves what was said before, for agents without its command.
const EARLIER_FILE = /\bdiscussions[\\/]+(TH-[1-9]\d*)\.txt\b/;

function* strings(value: unknown, depth = 0): Generator<string> {
  if (typeof value === "string") yield value;
  else if (value && typeof value === "object" && depth < 4) for (const inner of Object.values(value)) yield* strings(inner, depth + 1);
}

/** The text after the header, without what the shell needed around it. */
function afterHeader(rest: string, escaped: boolean): string {
  let text = escaped ? rest.replace(/\\n/g, "\n").replace(/\\(["'\\])/g, "$1") : rest;
  // `printf '%s\n' '{…}' 'the text' | nexus dm …`: the text is a word of its own.
  const word = /^["']\s+(["'])([\s\S]*?)\1\s*(?:\||$)/.exec(text);
  if (word) return word[2]!.trim();
  // A here-document or a here-string ends on a line of its own; what follows is the command again.
  text = text.replace(/\r\n/g, "\n").replace(/^["']?\n/, "");
  // An answer may hold such a line too ("OK"), so the last one counts.
  const end = /\n["']@[ \t]*(?:\n|\||;|$)/.exec(text) ?? [...text.matchAll(/\n(?:["']|[A-Z][A-Z0-9_]*)[ \t]*(?=\n|\||;|$)/g)].at(-1);
  if (end) text = text.slice(0, end.index);
  return text.replace(/["']\s*\|\s*[^\n]*$/, "").trim();
}

const words = (does: string, message: DiscussionMessage | null) =>
  `${does} on ${message ? discussionPlaceName(message) : "a file"}`;

function fromHeader(text: string, outcome: StepOutcome): CommentStep | null {
  const found = HEADER.exec(text);
  if (!found) return null;
  // A shell may have needed a backslash before every quote.
  const escaped = found[0].includes("\\");
  const plain = escaped ? text.slice(found.index).replace(/\\"/g, '"') : text.slice(found.index);
  const end = objectEnd(plain);
  const header = end < 0 ? plain : plain.slice(0, end);
  // Nothing before the header: a message as it was handed to a tool, with no shell around it.
  const written = end < 0 ? "" : text.slice(0, found.index).trim() ? afterHeader(plain.slice(end), escaped) : plain.slice(end).replace(/\r\n/g, "\n").trim();
  const message = parseTaskDiscussion(end < 0 || /"content"\s*:/.test(header) ? header : `${header}\n${written || " "}`);
  if (!message?.answer) return null;
  return { title: words(ANSWER[outcome], message), text: message.content.trim() };
}

/** A discussion that is only named. */
function named(ref: string): DiscussionMessage | null {
  const board = /^[TD]-/.test(ref);
  return parseTaskDiscussion(JSON.stringify({ type: "message-thread", source: board ? "action-board" : "file-reader",
    payload: { id: ref, type: board ? "task" : "file", content: "" } }));
}

function fromOwnCommand(text: string, outcome: StepOutcome): CommentStep | null {
  const found = OWN_COMMAND.exec(text);
  if (!found) return null;
  const [, verb, ref] = found;
  const message = named(ref!);
  if (verb === "history") return { title: words("Read the earlier messages", message), text: "" };
  const rest = text.slice(found.index + found[0].length).trim();
  const quoted = /^"((?:[^"\\]|\\[\s\S])*)"|^'((?:[^']|'"'"'|'\\'')*)'/.exec(rest);
  const said = quoted ? quoted[1]?.replace(/\\(["\\$`])/g, "$1") ?? quoted[2]!.replace(/'"'"'|'\\''/g, "'")
    : /^(?:<<|-\s|\||<)/.test(rest) ? afterHeader(rest.replace(/^[^\n]*\n/, "\n"), false) : "";
  return { title: words(ANSWER[outcome], message), text: said.trim() };
}

/** The step in words, or null when it has nothing to do with a comment. */
export function commentStep(name: string, params: Record<string, unknown>, outcome: StepOutcome): CommentStep | null {
  if (changesFile(params)) return null;
  const all = [name, ...strings(params)];
  const sent = all.some((text) => DM.test(text));
  for (const text of all) {
    if (!text.includes("TH-")) continue;
    const step = fromHeader(text, sent ? outcome : "unproven") ?? fromOwnCommand(text, outcome);
    if (step) return step;
    const file = EARLIER_FILE.exec(text);
    if (file) return { title: words("Read the earlier messages", named(file[1]!)), text: "" };
  }
  // The answer was written to a file first, and only that file is named here.
  return all.some((text) => DM_TO_PERSON.test(text)) ? { title: { open: "Sending you an answer", sent: "Sent you an answer", unproven: "Wrote you an answer" }[outcome], text: "" } : null;
}
