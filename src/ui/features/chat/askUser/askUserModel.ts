// The Lens ask-user model (C44): the question set an agent sends with the
// `lens_ask_user` tool, the user's draft answers, and the plain-text messages
// that carry answers and per-question discussion back to the agent.
//
// The agent's tool call row is the record of the questions; the user's
// answers and thread messages travel the ordinary chat send path as text
// whose FIRST LINE is a marker Lens can read back from the transcript:
//
//   [lens_ask_user <set id> · answers]        answers (status accept)
//   [lens_ask_user <set id> · declined]       dismissed (status decline)
//   [lens_ask_user <set id> · question <id>]  a message about one question
//
// Validation mirrors lens/mcp/ask_user.py; both read the shared cases in
// src/testing/fixtures/askUser/ask-user-cases.json.

import type { InteractiveElementMode } from "../interactive/interactiveElementRegistry";

export const ASK_USER_TOOL = "lens_ask_user";
export const REPLY_TO_QUESTION_TOOL = "lens_reply_to_question";

const MAX_QUESTIONS = 4;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 4;
const MAX_QUESTION_CHARS = 300;
const MAX_HEADER_CHARS = 12;
const MAX_LABEL_CHARS = 60;
const MAX_DESCRIPTION_CHARS = 160;
export const MAX_REPLY_CHARS = 2000;
export const MAX_OTHER_CHARS = 500;
const MIN_EXPIRY_SECONDS = 30;
const MAX_EXPIRY_SECONDS = 86_400;

const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const SET_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HTML_RE = /<\/?[A-Za-z!]/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const RECOMMENDED_RE = /\s*\(recommended\)\s*$/i;
const RESERVED_LABELS = new Set(["other", "other…", "other..."]);
const ASK_KEYS = new Set(["questions", "expires_in_seconds", "mode"]);
const QUESTION_KEYS = new Set(["question", "header", "options", "multiSelect", "id"]);
const OPTION_KEYS = new Set(["label", "description"]);
const REPLY_KEYS = new Set(["set_id", "question_id", "text"]);

const MARKER_RE = /^\[lens_ask_user ([A-Za-z0-9_-]{1,64}) · (answers|declined|question ([A-Za-z0-9_-]{1,32}))\]$/;
const ANSWERS_BLOCK_RE = /^```answers\n([^\n]+)\n```$/m;

export type AskUserOption = {
  label: string;
  description: string | null;
  recommended: boolean;
};

export type AskUserQuestion = {
  id: string;
  header: string;
  question: string;
  multiSelect: boolean;
  options: AskUserOption[];
};

export type AskUserCall = {
  mode: InteractiveElementMode;
  questions: AskUserQuestion[];
  expiresInSeconds: number | null;
};

/** One validated question set, as read from a completed tool call row. */
export type AskUserSet = {
  mode: InteractiveElementMode;
  setId: string;
  questions: AskUserQuestion[];
  /** Epoch ms; null = waits until answered or dismissed. */
  expiresAt: number | null;
};

export type AskUserAnswerValue = string | string[];
export type AskUserAnswers = Record<string, AskUserAnswerValue>;
/** MCP/ACP vocabulary. Lens sends accept or decline; cancel = expired. */
export type AskUserStatus = "accept" | "decline" | "cancel";

/** The user's draft for one question. `other` null = Other not chosen. */
export type AskUserQuestionDraft = {
  selected: string[];
  other: string | null;
  skipped: boolean;
};

export type AskUserMarker =
  | { kind: "answers"; setId: string; status: "accept" | "decline"; answers: AskUserAnswers }
  | { kind: "thread"; setId: string; questionId: string; text: string };

export class AskUserInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AskUserInputError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function refuseUnknown(value: Record<string, unknown>, allowed: Set<string>, where: string) {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key)).sort();
  if (unknown.length) throw new AskUserInputError(`${where}: unknown field(s) ${unknown.join(", ")}`);
}

function text(
  value: unknown,
  where: string,
  { limit, multiline, required = true }: { limit: number; multiline: boolean; required?: boolean },
): string {
  if (typeof value !== "string") throw new AskUserInputError(`${where}: must be a string`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new AskUserInputError(`${where}: must not be empty`);
  if (Array.from(trimmed).length > limit) throw new AskUserInputError(`${where}: at most ${limit} characters`);
  if (HTML_RE.test(trimmed)) throw new AskUserInputError(`${where}: HTML is not allowed; write plain text`);
  if (!multiline && /[\r\n]/.test(trimmed)) throw new AskUserInputError(`${where}: must be one line`);
  if (CONTROL_RE.test(trimmed)) throw new AskUserInputError(`${where}: control characters are not allowed`);
  return trimmed;
}

function option(value: unknown, where: string): AskUserOption {
  if (!isRecord(value)) throw new AskUserInputError(`${where}: must be an object with a label`);
  refuseUnknown(value, OPTION_KEYS, where);
  const raw = value.label;
  if (typeof raw !== "string") throw new AskUserInputError(`${where}.label: must be a string`);
  const recommended = RECOMMENDED_RE.test(raw);
  const label = text(raw.replace(RECOMMENDED_RE, ""), `${where}.label`, { limit: MAX_LABEL_CHARS, multiline: false });
  if (RESERVED_LABELS.has(label.toLowerCase())) {
    throw new AskUserInputError(`${where}.label: Lens adds the Other choice itself; do not include it`);
  }
  let description: string | null = null;
  if (value.description !== undefined && value.description !== null) {
    description =
      text(value.description, `${where}.description`, {
        limit: MAX_DESCRIPTION_CHARS,
        multiline: false,
        required: false,
      }) || null;
  }
  return { label, description, recommended };
}

/** Validate `lens_ask_user` input exactly as the tool does, or throw. */
export function validateAskUserInput(args: unknown): AskUserCall {
  if (!isRecord(args)) throw new AskUserInputError("arguments: must be an object with questions");
  refuseUnknown(args, ASK_KEYS, "arguments");
  const mode = args.mode === undefined ? "interactive" : args.mode;
  if (mode !== "interactive" && mode !== "sterile") {
    throw new AskUserInputError("mode: must be interactive or sterile");
  }
  const rawQuestions = args.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length < 1 || rawQuestions.length > MAX_QUESTIONS) {
    throw new AskUserInputError(`questions: between 1 and ${MAX_QUESTIONS} questions`);
  }
  const parsed: Array<Omit<AskUserQuestion, "id"> & { id: string | null }> = [];
  const seenText = new Set<string>();
  rawQuestions.forEach((raw, index) => {
    const where = `questions[${index}]`;
    if (!isRecord(raw)) throw new AskUserInputError(`${where}: must be an object`);
    refuseUnknown(raw, QUESTION_KEYS, where);
    const question = text(raw.question, `${where}.question`, { limit: MAX_QUESTION_CHARS, multiline: true });
    const header = text(raw.header, `${where}.header`, { limit: MAX_HEADER_CHARS, multiline: false });
    const multi = raw.multiSelect === undefined ? false : raw.multiSelect;
    if (typeof multi !== "boolean") throw new AskUserInputError(`${where}.multiSelect: must be true or false`);
    const id = raw.id ?? null;
    if (id !== null && (typeof id !== "string" || !ID_RE.test(id))) {
      throw new AskUserInputError(`${where}.id: 1-32 letters, digits, '_' or '-'`);
    }
    const rawOptions = raw.options;
    if (!Array.isArray(rawOptions) || rawOptions.length < MIN_OPTIONS || rawOptions.length > MAX_OPTIONS) {
      throw new AskUserInputError(`${where}.options: between ${MIN_OPTIONS} and ${MAX_OPTIONS} options`);
    }
    const options = rawOptions.map((entry, n) => option(entry, `${where}.options[${n}]`));
    const labels = options.map((entry) => entry.label.toLowerCase());
    if (new Set(labels).size !== labels.length) {
      throw new AskUserInputError(`${where}.options: labels must be unique`);
    }
    if (!multi && options.filter((entry) => entry.recommended).length > 1) {
      throw new AskUserInputError(`${where}.options: at most one (Recommended) option on a single-choice question`);
    }
    const key = question.toLowerCase();
    if (seenText.has(key)) throw new AskUserInputError(`${where}.question: questions must be unique`);
    seenText.add(key);
    parsed.push({ id: id as string | null, header, question, multiSelect: multi, options });
  });
  const given = parsed.map((entry) => entry.id).filter((id): id is string => id !== null);
  if (new Set(given).size !== given.length) throw new AskUserInputError("questions: each id must be unique");
  const used = new Set(given);
  const questions = parsed.map((entry) => {
    let id = entry.id;
    if (id === null) {
      let n = 1;
      while (used.has(`q${n}`)) n += 1;
      id = `q${n}`;
      used.add(id);
    }
    return { ...entry, id };
  });
  const expires = args.expires_in_seconds;
  if (expires !== undefined && expires !== null) {
    if (
      typeof expires !== "number" ||
      !Number.isInteger(expires) ||
      expires < MIN_EXPIRY_SECONDS ||
      expires > MAX_EXPIRY_SECONDS
    ) {
      throw new AskUserInputError(
        `expires_in_seconds: a whole number from ${MIN_EXPIRY_SECONDS} to ${MAX_EXPIRY_SECONDS}`,
      );
    }
  }
  return { mode, questions, expiresInSeconds: typeof expires === "number" ? expires : null };
}

/** Validate `lens_reply_to_question` input exactly as the tool does, or throw. */
export function validateReplyToQuestionInput(args: unknown): { setId: string; questionId: string; text: string } {
  if (!isRecord(args)) throw new AskUserInputError("arguments: must be an object with set_id, question_id and text");
  refuseUnknown(args, REPLY_KEYS, "arguments");
  if (typeof args.set_id !== "string" || !SET_ID_RE.test(args.set_id)) {
    throw new AskUserInputError("set_id: the set_id returned by lens_ask_user");
  }
  if (typeof args.question_id !== "string" || !ID_RE.test(args.question_id)) {
    throw new AskUserInputError("question_id: one of the question_ids returned by lens_ask_user");
  }
  return {
    setId: args.set_id,
    questionId: args.question_id,
    text: text(args.text, "text", { limit: MAX_REPLY_CHARS, multiline: true }),
  };
}

function toolNameIs(name: string, tool: string): boolean {
  return name === tool || name.endsWith(`__${tool}`) || name.endsWith(`/${tool}`);
}

/** `lens_ask_user` as Claude (`mcp__<server>__…`), Codex (`<server>/…`) or bare. */
export function isAskUserToolName(name: string): boolean {
  return toolNameIs(name, ASK_USER_TOOL);
}

export function isReplyToQuestionToolName(name: string): boolean {
  return toolNameIs(name, REPLY_TO_QUESTION_TOOL);
}

/** Tool args/results arrive JSON-encoded, sometimes twice; objects pass through. */
export function decodeToolJson(raw: unknown): unknown {
  let value = raw;
  for (let pass = 0; pass < 2 && typeof value === "string"; pass += 1) {
    try {
      value = JSON.parse(value);
    } catch {
      return pass === 0 ? undefined : value;
    }
  }
  return value;
}

/**
 * The question set of one completed `lens_ask_user` row, or null. The row is
 * untrusted (any server can name a tool this way): the arguments are
 * validated again here and must agree with the tool's pending result.
 */
export function readAskUserToolCall(row: { args: unknown; result: unknown; status: string }): AskUserSet | null {
  if (row.status !== "done") return null;
  let call: AskUserCall;
  try {
    call = validateAskUserInput(decodeToolJson(row.args));
  } catch {
    return null;
  }
  const result = decodeToolJson(row.result);
  if (!isRecord(result) || result.status !== "pending") return null;
  if (result.mode !== undefined && result.mode !== call.mode) return null;
  if (result.tool !== undefined && result.tool !== ASK_USER_TOOL) return null;
  if (typeof result.set_id !== "string" || !SET_ID_RE.test(result.set_id)) return null;
  const ids = call.questions.map((question) => question.id);
  if (
    !Array.isArray(result.question_ids) ||
    result.question_ids.length !== ids.length ||
    result.question_ids.some((id, index) => id !== ids[index])
  ) {
    return null;
  }
  let expiresAt: number | null = null;
  if (result.expires_at != null) {
    if (typeof result.expires_at !== "string") return null;
    expiresAt = Date.parse(result.expires_at);
    if (!Number.isFinite(expiresAt)) return null;
  }
  return { mode: call.mode, setId: result.set_id, questions: call.questions, expiresAt };
}

/** Validate the same call schema when an assistant posts it as a transcript row. */
export function readAskUserTranscriptSet(args: unknown, setId: string, timestamp: number): AskUserSet | null {
  if (typeof setId !== "string" || !SET_ID_RE.test(setId) || !Number.isFinite(timestamp)) return null;
  try {
    const { mode, questions, expiresInSeconds } = validateAskUserInput(args);
    return { mode, setId, questions, expiresAt: expiresInSeconds === null ? null : timestamp + 1000 * expiresInSeconds };
  } catch {
    return null;
  }
}

export function askUserExpired(set: AskUserSet, now = Date.now()): boolean {
  return set.expiresAt !== null && now >= set.expiresAt;
}

/** A question id may also be an inherited property such as "constructor". */
export function questionValue<T>(record: Readonly<Record<string, T>> | undefined, id: string): T | undefined {
  return record && Object.prototype.hasOwnProperty.call(record, id) ? record[id] : undefined;
}

export function initialQuestionDraft(): AskUserQuestionDraft {
  return {
    selected: [],
    other: null,
    skipped: false,
  };
}

/** The answer one draft gives, or undefined (skipped / nothing chosen). */
export function answerFor(question: AskUserQuestion, draft: AskUserQuestionDraft): AskUserAnswerValue | undefined {
  if (draft.skipped) return undefined;
  const other = draft.other?.trim().slice(0, MAX_OTHER_CHARS) || null;
  const chosen = question.options.map((entry) => entry.label).filter((label) => draft.selected.includes(label));
  if (!question.multiSelect) {
    if (other) return other;
    return chosen[0];
  }
  const values = other ? [...chosen, other] : chosen;
  return values.length ? values : undefined;
}

/** Every answered question's value, keyed by question id. Skipped = absent. */
export function collectAnswers(
  set: AskUserSet,
  drafts: Readonly<Record<string, AskUserQuestionDraft | undefined>>,
): AskUserAnswers {
  const answers: AskUserAnswers = Object.create(null);
  for (const question of set.questions) {
    const value = answerFor(question, questionValue(drafts, question.id) ?? initialQuestionDraft());
    if (value !== undefined) answers[question.id] = value;
  }
  return answers;
}

export function answerText(value: AskUserAnswerValue): string {
  return Array.isArray(value) ? value.join(", ") : value;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** The answers message: marker, one `Header: answer` line each, then JSON. */
export function formatAnswersMessage(set: AskUserSet, answers: AskUserAnswers): string {
  const lines = [`[${ASK_USER_TOOL} ${set.setId} · answers]`];
  for (const question of set.questions) {
    const value = questionValue(answers, question.id);
    if (value === undefined) continue;
    lines.push(`${question.header}: ${oneLine(answerText(value))}`);
  }
  lines.push("```answers", JSON.stringify({ status: "accept", answers }), "```");
  return lines.join("\n");
}

export function formatDeclineMessage(set: AskUserSet): string {
  return [
    `[${ASK_USER_TOOL} ${set.setId} · declined]`,
    "The user dismissed these questions without answering.",
    "```answers",
    JSON.stringify({ status: "decline", answers: {} }),
    "```",
  ].join("\n");
}

/** A message about ONE question: self-contained for the agent, then the text. */
export function formatQuestionThreadMessage(set: AskUserSet, question: AskUserQuestion, message: string): string {
  return [
    `[${ASK_USER_TOOL} ${set.setId} · question ${question.id}]`,
    `About "${question.header}": ${oneLine(question.question)}`,
    "",
    message.trim(),
  ].join("\n");
}

function readAnswers(value: unknown): AskUserAnswers | null {
  if (!isRecord(value)) return null;
  const answers: AskUserAnswers = Object.create(null);
  for (const [key, entry] of Object.entries(value)) {
    if (!ID_RE.test(key)) return null;
    if (typeof entry === "string") answers[key] = entry;
    else if (Array.isArray(entry) && entry.every((item) => typeof item === "string")) answers[key] = entry as string[];
    else return null;
  }
  return answers;
}

/** Read a marker message back from the transcript, or null for anything else. */
export function parseAskUserMarker(body: string): AskUserMarker | null {
  const normalized = body.replace(/\r\n/g, "\n");
  const newline = normalized.indexOf("\n");
  const first = newline === -1 ? normalized : normalized.slice(0, newline);
  const match = MARKER_RE.exec(first.trim());
  if (!match) return null;
  const setId = match[1]!;
  if (match[3]) {
    const rest = newline === -1 ? "" : normalized.slice(newline + 1);
    // Lens' reply box adds one context line. Agents may post the marker
    // followed directly by their message, including several paragraphs.
    const message = rest.replace(/^About "[^\n]+": [^\n]*\n\n/, "").trim();
    if (!message || message.length > MAX_REPLY_CHARS) return null;
    return { kind: "thread", setId, questionId: match[3], text: message };
  }
  const block = ANSWERS_BLOCK_RE.exec(normalized);
  if (!block) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(block[1]!);
  } catch {
    return null;
  }
  if (!isRecord(payload)) return null;
  const status = match[2] === "answers" ? "accept" : "decline";
  if (payload.status !== status) return null;
  const answers = readAnswers(payload.answers);
  if (!answers) return null;
  return { kind: "answers", setId, status, answers };
}
