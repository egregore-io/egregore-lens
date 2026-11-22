// The user's draft answers for ask-user question sets (C44), kept across a
// Lens restart. Only explicit user actions can turn
// a pending set into an answered or dismissed one. The newest 64 sets
// are kept.
import { createBoundedLocalRecords, useBoundedLocalRecord } from "../interactive/boundedLocalRecords";
import {
  MAX_OTHER_CHARS,
  MAX_REPLY_CHARS,
  type AskUserAnswers,
  type AskUserQuestionDraft,
} from "./askUserModel";

export const ASK_USER_DRAFTS_STORAGE_KEY = "lens.interactive-elements.ask-user.v1";

export type AskUserOutcome = {
  status: "accept" | "decline";
  at: number;
  answers: AskUserAnswers;
};

export type AskUserDraftRecord = {
  questions: Record<string, AskUserQuestionDraft>;
  /** Unsent text of each question's thread reply box. */
  threads: Record<string, string>;
  /** Local outcome after dismissal or a successful post. */
  outcome: AskUserOutcome | null;
};

const MAX_LABELS = 4;
const MAX_KEYS = 4;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readQuestion(value: unknown): AskUserQuestionDraft | null {
  if (!isRecord(value)) return null;
  const { selected, other, skipped } = value;
  if (!Array.isArray(selected) || !selected.every((label) => typeof label === "string")) return null;
  if (other !== null && typeof other !== "string") return null;
  if (typeof skipped !== "boolean") return null;
  return {
    selected: (selected as string[]).slice(0, MAX_LABELS),
    other: other === null ? null : other.slice(0, MAX_OTHER_CHARS),
    skipped,
  };
}

function readAnswers(value: unknown): AskUserAnswers | null {
  if (!isRecord(value)) return null;
  const answers: AskUserAnswers = Object.create(null);
  for (const [key, entry] of Object.entries(value).slice(0, MAX_KEYS)) {
    if (typeof entry === "string") answers[key] = entry;
    else if (Array.isArray(entry) && entry.every((item) => typeof item === "string")) answers[key] = entry as string[];
    else return null;
  }
  return answers;
}

export function readAskUserDraftRecord(value: unknown): AskUserDraftRecord | null {
  if (!isRecord(value) || !isRecord(value.questions) || !isRecord(value.threads)) return null;
  const questions: Record<string, AskUserQuestionDraft> = Object.create(null);
  for (const [key, entry] of Object.entries(value.questions).slice(0, MAX_KEYS)) {
    const draft = readQuestion(entry);
    if (draft) questions[key] = draft;
  }
  const threads: Record<string, string> = Object.create(null);
  for (const [key, entry] of Object.entries(value.threads).slice(0, MAX_KEYS)) {
    if (typeof entry === "string" && entry) threads[key] = entry.slice(0, MAX_REPLY_CHARS);
  }
  let outcome: AskUserOutcome | null = null;
  if (isRecord(value.outcome)) {
    const { status, at } = value.outcome;
    const answers = readAnswers(value.outcome.answers);
    if ((status === "accept" || status === "decline") && typeof at === "number" && answers) {
      outcome = { status, at, answers };
    }
  }
  return { questions, threads, outcome };
}

export const askUserDrafts = createBoundedLocalRecords<AskUserDraftRecord>({
  storageKey: ASK_USER_DRAFTS_STORAGE_KEY,
  maxRecords: 64,
  read: readAskUserDraftRecord,
});

export function askUserDraftKey(ownerKey: string, setId: string): string {
  return `${ownerKey}\u0000${setId}`;
}

const EMPTY: AskUserDraftRecord = { questions: {}, threads: {}, outcome: null };

export function updateAskUserDraft(key: string, updater: (previous: AskUserDraftRecord) => AskUserDraftRecord): void {
  askUserDrafts.update(key, (previous) => updater(previous ?? EMPTY));
}

export function setAskUserQuestionDraft(key: string, questionId: string, draft: AskUserQuestionDraft): void {
  updateAskUserDraft(key, (previous) => ({
    ...previous,
    questions: {
      ...previous.questions,
      [questionId]: {
        selected: draft.selected.slice(0, MAX_LABELS),
        other: draft.other === null ? null : draft.other.slice(0, MAX_OTHER_CHARS),
        skipped: draft.skipped,
      },
    },
  }));
}

export function setAskUserThreadDraft(key: string, questionId: string, text: string): void {
  updateAskUserDraft(key, (previous) => {
    const threads = { ...previous.threads };
    if (text) return { ...previous, threads: { ...threads, [questionId]: text.slice(0, MAX_REPLY_CHARS) } };
    delete threads[questionId];
    return { ...previous, threads };
  });
}

export function setAskUserOutcome(key: string, outcome: AskUserOutcome): void {
  updateAskUserDraft(key, (previous) => ({ ...previous, outcome }));
}

export function useAskUserDraft(key: string): AskUserDraftRecord {
  return useBoundedLocalRecord(askUserDrafts, key) ?? EMPTY;
}
