import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { AttachmentRef } from "@/ports/attachments/AttachmentStore";
import type { CommentEntryView, CommentMentionView, CommentsPort } from "@/ports/comments/CommentsPort";
import type { AttachmentDraft } from "@/ui/features/chat/attachments/useAttachments";
import type { StoredMention } from "@/ui/features/mentions";
import { AttachmentStoreProvider } from "./CommentAttachments";
import { CommentAnswers, inAnswerOrder } from "./commentAnswers";
import { readCommentDraft, readDraftFiles, settleCommentDraft, settleDraftFiles, writeDraftFiles, editCommentDraft } from "./commentDrafts";
import type { CommentMentionControl, MentionCandidate } from "./CommentMentions";
import { CommentPanelUiSeat, keptCommentSeat } from "./commentPanelState";
import { CommentCardEntry, CommentPeopleProvider, CommentReplyLine, CommentThreadScope } from "./CommentThreadParts";
import "./comment-threads.css";
import "./discussion.css";

/**
 * One discussion, for every surface that has one: what was said, and the box to write in. A surface
 * says what it is about, where it stands and what it leaves out. Nothing else draws a comment.
 */
export type DiscussionFeature = "attachments" | "voice" | "mentions";

/** What is written about one place. It outlives the panel, and is the same wherever that place is shown. */
export function useDiscussionDraft(port: CommentsPort | null, key: string) {
  const local = useMemo(() => new CommentPanelUiSeat(), []);
  const seat = port ? keptCommentSeat(port, `place|${key}`) : local;
  const { drafts, files } = useSyncExternalStore(seat.subscribe, seat.snapshot, seat.snapshot);
  const text = readCommentDraft(drafts, key);
  const items = readDraftFiles(files, key);
  const setText = useCallback((next: string) =>
    seat.update((now) => ({ ...now, drafts: editCommentDraft(now.drafts, key, next) })), [seat, key]);
  const setFiles = useCallback((next: (now: readonly AttachmentRef[]) => readonly AttachmentRef[]) =>
    seat.update((now) => ({ ...now, files: writeDraftFiles(now.files, key, next(readDraftFiles(now.files, key))) })), [seat, key]);
  const [mentions, setMentions] = useState<readonly StoredMention[]>([]);
  /** It is saved: only what was saved goes. */
  const settle = useCallback((sent: string, sentFiles: readonly AttachmentRef[]) => {
    setMentions([]);
    seat.update((now) => ({
      ...now, drafts: settleCommentDraft(now.drafts, key, sent, "saved"), files: settleDraftFiles(now.files, key, sentFiles, "saved"),
    }));
  }, [seat, key]);
  return { text, files: items, mentions, setText, setFiles, setMentions, settle };
}
export type DiscussionDraft = ReturnType<typeof useDiscussionDraft>;

/** The agents of this computer that the text names, each once. The store takes up to 32. */
function namedAgents(mentions: readonly StoredMention[] | undefined, projectId: string | null | undefined): CommentMentionView[] {
  const named: CommentMentionView[] = [];
  for (const { id, kind, label, node } of projectId ? mentions ?? [] : []) {
    // An agent on another computer keeps its written name only.
    if (node || (kind !== "agent" && kind !== "nexus-agent") || !id.trim() || !label.trim()) continue;
    if (!named.some((one) => one.id === id.trim() || one.label === label.trim())) {
      named.push({ id: id.trim(), label: label.trim(), projectId: projectId! });
    }
  }
  return named.slice(0, 32);
}

/** Saves what was written in a box. Saving is not sending. */
export function saveComment(
  port: CommentsPort,
  threadId: string,
  text: string,
  files: readonly AttachmentRef[],
  mentions?: readonly StoredMention[],
  projectId?: string | null,
) {
  const named = namedAgents(mentions, projectId);
  if (named.length) {
    return port.appendComment(threadId, text, undefined, undefined, undefined, files.length ? files : undefined, named);
  }
  return files.length
    ? port.appendComment(threadId, text, undefined, undefined, undefined, files)
    : port.appendComment(threadId, text);
}

const NOBODY: readonly MentionCandidate[] = [];

export function DiscussionEntries({ entries, projectId, port, people = NOBODY, delivery }: {
  entries: readonly CommentEntryView[]; projectId: string | null; port: CommentsPort | null;
  /** Whom a name may mean, for a discussion in no project. */
  people?: readonly MentionCandidate[];
  /** What became of a comment that was sent from here. */
  delivery?: (entry: CommentEntryView) => ReactNode;
}) {
  return (
    <AttachmentStoreProvider value={port?.attachments ?? null}>
      <CommentThreadScope thread={{ projectId }}>
        <CommentPeopleProvider value={people}><CommentAnswers readerIsYou entries={entries}>
          <ol className="lens-comments-card-entries lens-discussion-entries">
            {inAnswerOrder(entries).map((entry) => <CommentCardEntry key={entry.id} entry={entry}
              delivery={entry.provenance === "local" ? delivery?.(entry) : undefined} />)}
          </ol>
        </CommentAnswers></CommentPeopleProvider>
      </CommentThreadScope>
    </AttachmentStoreProvider>
  );
}

export function DiscussionBox({ port, draft, draftKey, label, placeholder, saveText, saveTitle, saveHint, sends = false, note, said, busy, mentions, without = [], focused, lead, onSave, onCancel }: {
  port: CommentsPort | null;
  draft: DiscussionDraft;
  draftKey: string;
  label: string;
  placeholder: string;
  /** What the button does, in a word, and more on hover. Without a word it is the mark for sending. */
  saveText?: string;
  saveTitle: string;
  saveHint?: string;
  /** It goes out with the press, and is not only saved. */
  sends?: boolean;
  /** Said under the box: whom it does not reach. */
  note?: string | null;
  /** Said to a screen reader after it was saved. */
  said?: string | null;
  busy: boolean;
  mentions?: CommentMentionControl | null;
  /** What this surface does not offer. Everything is on otherwise. */
  without?: readonly DiscussionFeature[];
  focused?: boolean;
  lead?: ReactNode;
  /** True when it is saved. */
  onSave: (text: string, files: readonly AttachmentRef[], mentions?: readonly StoredMention[]) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (focused) field.current?.focus({ preventScroll: true }); }, [focused]);
  const store = without.includes("attachments") ? undefined : port?.attachments;
  const attachments: AttachmentDraft | null = store ? { store, items: draft.files, onChange: draft.setFiles } : null;
  const save = async () => {
    const { text, files, mentions: draftMentions } = draft;
    if (busy || (!text.trim() && !files.length)) return;
    if (await onSave(text.trim(), files, draftMentions)) draft.settle(text, files);
  };
  return (
    <div className="lens-discussion-box" onKeyDown={(event) => {
      if (event.key !== "Escape" || event.defaultPrevented || !onCancel) return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }}>
      <CommentReplyLine
        ref={field}
        draftKey={draftKey}
        voiceScope={without.includes("voice") ? undefined : draftKey}
        label={label}
        sendLabel={saveTitle}
        sendTitle={saveHint ?? saveTitle}
        sendText={saveText}
        lead={lead}
        saves={!sends}
        note={note}
        placeholder={placeholder}
        value={draft.text}
        busy={busy}
        acknowledgement={said ?? null}
        onChange={draft.setText}
        onMentionsChange={draft.setMentions}
        onSend={() => void save()}
        onCancel={onCancel}
        mentions={without.includes("mentions") ? null : mentions ?? null}
        attachments={attachments}
      />
    </div>
  );
}
