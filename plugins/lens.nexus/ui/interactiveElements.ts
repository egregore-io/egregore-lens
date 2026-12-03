// Project an agent-session transcript. Answers and discussion arrive through
// ordinary chat messages, so replay reconstructs the same card and threads.
import {
  decodeToolJson,
  isAskUserToolName,
  isReplyToQuestionToolName,
  MAX_OTHER_CHARS,
  parseAskUserMarker,
  questionValue,
  readAskUserToolCall,
  readAskUserTranscriptSet,
  validateReplyToQuestionInput,
  type AskUserAnswers,
  type AskUserMarker,
  type AskUserSet,
} from "@/ui/features/chat/askUser/askUserModel";
import type { AskUserResolution, AskUserThreadEntry } from "@/ui/features/chat/askUser/AskUserElement";
import { ASK_USER_COMMAND } from "./askUserCommand";
import type { NexusConversationRow } from "./chatContract";
import { readLensCommandOfType } from "./lensCommands";
import type { ConversationMode } from "./runtime";

export const NEXUS_INTERACTIVE_ELEMENT_KIND = "nexus_interactive_element";
export const NEXUS_INTERACTIVE_REFERENCE_KIND = "nexus_interactive_reference";

export type NexusAskElement = {
  id: string;
  rowKey: string;
  /** The author of the row that asked (in a channel, the agent; not the channel). */
  askedBy: string;
  set: AskUserSet;
  threads: Record<string, AskUserThreadEntry[]>;
  resolution: AskUserResolution | null;
};

export type NexusInteractiveRowRole =
  | { kind: "element"; elementId: string; fallbackText: string }
  | { kind: "reference"; elementId: string; label: string };

export type NexusInteractiveProjection = {
  elements: NexusAskElement[];
  rowRoles: ReadonlyMap<string, NexusInteractiveRowRole>;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** MCP transports may retain the TextContent array or the entire result envelope. */
function readReceipt(raw: unknown): Record<string, unknown> | null {
  const result = decodeToolJson(raw);
  if (record(result) && result.isError === true) return null;
  const blocks = record(result) ? result.content : result;
  if (!Array.isArray(blocks)) return record(result) ? result : null;
  const [block] = blocks;
  if (blocks.length !== 1 || !record(block) || block.type !== "text") return null;
  const payload = decodeToolJson(block.text);
  return record(payload) ? payload : null;
}

function readTool(tool: NonNullable<NexusConversationRow["tool"]>): AskUserSet | AskUserMarker | null {
  if (!["done", "completed", "success"].includes(tool.status) || typeof tool.name !== "string") return null;
  const anonymous = tool.name === "" || tool.name === "tool";
  if (!anonymous && !isAskUserToolName(tool.name) && !isReplyToQuestionToolName(tool.name)) return null;
  const result = readReceipt(tool.result);
  if (!result) return null;
  // Some harnesses report the name as "tool". Our server names its tool in
  // the receipt as well, so those rows can still be identified explicitly.
  const name = anonymous ? result.tool : tool.name;
  if (typeof name !== "string") return null;
  if (isAskUserToolName(name)) return readAskUserToolCall({ args: tool.args, result, status: "done" });
  if (!isReplyToQuestionToolName(name) || result.status !== "shown") return null;
  try {
    const reply = validateReplyToQuestionInput(decodeToolJson(tool.args));
    if (reply.setId !== result.set_id || reply.questionId !== result.question_id) return null;
    return { kind: "thread", ...reply };
  } catch {
    return null;
  }
}

// Nexus occurrence keys can include separators or exceed the marker's id
// length. Preserve ordinary message ids and give the other keys stable ids.
function rowSetId(row: NexusConversationRow): string {
  const key = row.messageId || row.key;
  if (/^[A-Za-z0-9_-]{1,64}$/.test(key)) return key;
  let hash = 14695981039346656037n;
  for (let i = 0; i < key.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(key.charCodeAt(i))) * 1099511628211n);
  }
  return `ask_row_${hash.toString(16)}`;
}

function readRow(row: NexusConversationRow, mode: ConversationMode): AskUserSet | AskUserMarker | null {
  if (
    row.evidence ||
    row.channel === "reasoning" ||
    row.channel === "compaction" ||
    row.channel === "command"
  ) return null;
  if (row.tool) return row.mine ? null : readTool(row.tool);
  if (typeof row.body !== "string") return null;
  if (row.body.trimStart().startsWith("{")) {
    // The operator's own messages never become a card, however they look.
    if (row.mine) return null;
    // An ask-user Lens command, sent as an ordinary message in any conversation.
    const command = readLensCommandOfType(ASK_USER_COMMAND, row.body, { when: row.when });
    if (command || mode !== "session") return command;
    // In an agent's own session transcript, its bare tool arguments as a row.
    const payload = decodeToolJson(row.body);
    if (!record(payload) || "type" in payload) return null;
    const { set_id = rowSetId(row), ...args } = payload;
    return typeof set_id === "string" ? readAskUserTranscriptSet(args, set_id, row.when) : null;
  }
  const marker = parseAskUserMarker(row.body);
  return marker?.kind === "answers" && !row.mine ? null : marker;
}

/**
 * Who may add to a set's card. In an agent's session transcript, the same
 * session. In a direct conversation or a channel, the operator, or the agent
 * that asked (same author, and same session when both rows name one).
 */
function sameAsker(asker: NexusConversationRow, row: NexusConversationRow, mode: ConversationMode): boolean {
  if (mode === "session") return asker.sessionId === row.sessionId;
  if (row.mine) return true;
  if (row.author !== asker.author) return false;
  return !asker.sessionId || !row.sessionId || asker.sessionId === row.sessionId;
}

function knownAnswers(set: AskUserSet, answers: AskUserAnswers): AskUserAnswers | null {
  const known: AskUserAnswers = Object.create(null);
  for (const question of set.questions) {
    const value = questionValue(answers, question.id);
    if (value === undefined) continue;
    if (Array.isArray(value) !== question.multiSelect) return null;
    const choices = Array.isArray(value) ? value : [value];
    if (choices.length === 0 || choices.length > question.options.length + 1 ||
        choices.some(text => !text.trim() || text.length > MAX_OTHER_CHARS)) return null;
    known[question.id] = value;
  }
  return known;
}

export function projectNexusInteractive(
  rows: readonly NexusConversationRow[],
  { mode = "session" }: { mode?: ConversationMode } = {},
): NexusInteractiveProjection {
  const elements: NexusAskElement[] = [];
  const bySet = new Map<string, { element: NexusAskElement; asker: NexusConversationRow }>();
  const rowRoles = new Map<string, NexusInteractiveRowRole>();
  for (const row of rows) {
    const item = readRow(row, mode);
    if (!item || rowRoles.has(row.key)) continue;
    if ("questions" in item) {
      if (bySet.has(item.setId)) continue;
      const element: NexusAskElement = {
        id: item.setId, rowKey: row.key, askedBy: row.author, set: item, threads: Object.create(null), resolution: null,
      };
      elements.push(element);
      bySet.set(item.setId, { element, asker: row });
      rowRoles.set(row.key, {
        kind: "element",
        elementId: item.setId,
        fallbackText: item.questions.map((question) => `${question.header}: ${question.question}`).join("\n"),
      });
      continue;
    }
    const found = bySet.get(item.setId);
    if (!found || !sameAsker(found.asker, row, mode)) continue;
    const { element } = found;
    let label: string;
    if (item.kind === "thread") {
      const question = element.set.questions.find(q => q.id === item.questionId);
      if (!question) continue;
      const thread = element.threads[question.id] ??= [];
      thread.push({ rowKey: row.key, mine: row.mine, text: item.text });
      label = `Discussion · ${question.header}`;
    } else {
      if (element.resolution) continue;
      const answers = knownAnswers(element.set, item.answers);
      if (!answers || (item.status === "accept") !== (Object.keys(answers).length > 0)) continue;
      element.resolution = { status: item.status, answers, at: row.when };
      label = item.status === "accept" ? "Answers sent" : "Questions dismissed";
    }
    rowRoles.set(row.key, { kind: "reference", elementId: element.id, label });
  }
  return { elements, rowRoles };
}
