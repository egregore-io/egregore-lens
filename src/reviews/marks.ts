import { humanAgentName, isOpaqueInternalId } from "../lib/humanLabels";
import type { ReviewMark, ReviewRect } from "../runtime/types/reviews";
import type { FileReference } from "../files/identity";
import type { CommentEntry } from "../runtime/types/comments";
import { readDiscussion } from "../threads/storage/discussion";
import { entriesSnapshot } from "../threads/storage/entries";
import type { LensStoreTransport } from "../threads/storage/transport";
import { compareEntryAddresses } from "../threads/entryAddress";
import { check, type Reader, type StoredMark } from "./rows";

type MarkSubject = { version: number; page: number; rect: ReviewRect; key: string | null; quote: string | null; number: number };

/** The discussion of a pin, or of the file, with every comment in it. */
export async function discussion(db: Reader, subject: string, { fileId, path, projectId }: FileReference, threadId: string,
  kind: "file_mark" | "file" = "file_mark") {
  const store = db.store as LensStoreTransport;
  const scope = { subject, kind, key: fileId, path, projectId, subjectRef: null } as const;
  const { thread, entries, entries_before } = await readDiscussion(store, scope, threadId, 200);
  for (let before = entries_before; before !== null;) {
    const { page } = await entriesSnapshot(store, subject, thread, { before, limit: 200 });
    entries.unshift(...page.entries);
    before = page.before;
  }
  return { thread, entries };
}

/** As a person reads it: every answer below its message. Pages and the newest message still go by number. */
export const byAddress = (mark: ReviewMark): ReviewMark =>
  ({ ...mark, entries: [...mark.entries].sort((a, b) => compareEntryAddresses(a.address!, b.address!)) });

export const isRequest = (entry: CommentEntry) => entry.author.type === "user" && (entry.kind === "note" || entry.kind === "ask");

/** The pin as the page shows it: what was sent, who works on it and what came back. */
export async function readMark(db: Reader, subject: string, file: FileReference, mark: StoredMark): Promise<ReviewMark> {
  const { thread, entries } = await discussion(db, subject, file, mark.threadId);
  const latest = entries.findLast(isRequest);
  check(latest);
  const place = thread.subject as unknown as MarkSubject;
  check(place.number === mark.number && place.version === mark.version);
  // A receipt proves that it went out. Only an answer with a version makes a pin ready.
  const sent = latest.number > mark.repeatThrough && latest.recipients.length > 0
    && latest.recipients.every((item) => item.delivery?.state === "accepted_by_bus");
  const addressed = mark.addressedEntry !== null && latest.number > mark.addressedEntry ? null : mark.addressed;
  const reply = entries.findLast((entry) => entry.author.type === "agent" && entry.number > latest.number);
  const [recipient] = latest.recipients;
  return {
    number: mark.number, thread, entries, version: mark.version, page: place.page, rect: place.rect, key: place.key,
    quote: place.quote, kept_version: mark.kept, addressed_version: addressed, sent,
    resend: sent && addressed === null && thread.state === "open" && mark.resendEntry === latest.number,
    working: sent && addressed === null && thread.state === "open" && !reply,
    agent: reply
      ? humanAgentName(reply.author.label, isOpaqueInternalId(reply.author.id) ? reply.author.id : null)
      : recipient
        ? humanAgentName(
            recipient.label,
            isOpaqueInternalId(recipient.recipient.target_id) ? recipient.recipient.target_id : null,
          )
        : null,
  };
}
