import { createContext, useContext, type ReactNode } from "react";
import { X } from "lucide-react";
import type { CommentEntryView } from "@/ports/comments/CommentsPort";
import { compareEntryAddresses, parseEntryAddress } from "@/threads/entryAddress";
import { fullTime, UNKNOWN_AUTHOR_NAME } from "./commentFormat";

/**
 * Which message answers which one. The address says it; it is never shown.
 * A store without addresses has no answers, and offers no reply to one message.
 */
type Answers = {
  entries: readonly CommentEntryView[];
  reply?: (entry: CommentEntryView) => void;
  /** These rows call the reader "You". Elsewhere everybody has their stored name. */
  readerIsYou?: boolean;
};
const AnswersContext = createContext<Answers>({ entries: [] });

export function CommentAnswers({ children, ...answers }: Answers & { children: ReactNode }) {
  return <AnswersContext.Provider value={answers}>{children}</AnswersContext.Provider>;
}

/** Every answer below what it answers, one flat list. */
export function inAnswerOrder(entries: readonly CommentEntryView[]): readonly CommentEntryView[] {
  if (!entries.every((entry) => entry.address)) return entries;
  return [...entries].sort((a, b) => compareEntryAddresses(a.address!, b.address!));
}

export function authorName(author: CommentEntryView["author"]): string {
  return author.kind === "unrecognised" ? UNKNOWN_AUTHOR_NAME : author.label;
}

/** `TH-1#2`, or null where answers stand below what they answer and the numbers would jump. */
export const shownNumber = (entry: CommentEntryView) => entry.address ? null : entry.alias;

/** What a comment is called where it is not seen: its number, else who wrote it and when. */
export function commentName(entry: CommentEntryView): string {
  const number = shownNumber(entry);
  if (number !== null) return number;
  const when = fullTime(entry.createdAt);
  const who = entry.author.kind === "user" ? "you" : authorName(entry.author);
  return `by ${who}${when ? `, ${when}` : ""}`;
}

const isYou = (entry: CommentEntryView, readerIsYou?: boolean) => Boolean(readerIsYou && entry.author.kind === "user");

/** "answers Peer", for a message that is not at the top level of its discussion. */
export function AnswersWhom({ entry }: { entry: CommentEntryView }) {
  const { entries, readerIsYou } = useContext(AnswersContext);
  if (!entry.address) return null;
  const { parent, parts } = parseEntryAddress(entry.address);
  if (parts.length < 2) return null;
  const answered = entries.find((candidate) => candidate.address === parent);
  const whom = !answered ? "an earlier message" : isYou(answered, readerIsYou) ? "you" : authorName(answered.author);
  return <span className="lens-comments-answers" title={`answers ${whom}`}>answers {whom}</span>;
}

export function ReplyToMessage({ entry }: { entry: CommentEntryView }) {
  const { reply, readerIsYou } = useContext(AnswersContext);
  if (!reply || !entry.address) return null;
  return (
    <button type="button" className="lens-comments-card-link lens-comments-reply-one" aria-label={`Reply to ${isYou(entry, readerIsYou) ? "your comment" : authorName(entry.author)}`}
      onClick={() => reply(entry)}>Reply</button>
  );
}

/** Above the composer: whom the next comment answers, until it is sent or taken back. */
export function AnsweringLine({ entry, readerIsYou, onCancel }: {
  entry: CommentEntryView | undefined; readerIsYou?: boolean; onCancel: () => void;
}) {
  if (!entry) return null;
  return (
    <p className="lens-comments-answering">
      <span>Answering {isYou(entry, readerIsYou) ? "your comment" : authorName(entry.author)}</span>
      <button type="button" className="lens-comments-card-link" aria-label="Do not answer one message" title="Do not answer one message"
        onClick={onCancel}><X aria-hidden="true" className="lens-comments-mark-icon" /></button>
    </p>
  );
}
