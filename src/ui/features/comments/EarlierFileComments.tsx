import { useMemo, useState } from "react";
import { commentDraftKey, inWords, readCommentDraft, readDraftFiles } from "./commentDrafts";
import { keptCommentSeat } from "./commentPanelState";
import type { FileCommentMark } from "./useFileComments";
import { subjectIdentity } from "./useCommentThreads";
import type { CommentEarlierFileView, CommentsPort, CommentSubjectInput } from "@/ports/comments/CommentsPort";
import { CommentThreads } from "./CommentThreads";

/** Answers begun in discussions that are not here any more, so that nothing typed is lost from sight. */
function leftAnswers(port: CommentsPort | null | undefined, path: string, marks: readonly FileCommentMark[]): string[] {
  if (!port) return [];
  const identity = subjectIdentity(port, { kind: "file", path });
  const { drafts, files } = keptCommentSeat(port, identity).snapshot();
  const here = new Set([null, ...marks.map(({ thread }) => thread.id)].map((id) => commentDraftKey(identity, id)));
  return [...new Set([...Object.keys(drafts), ...Object.keys(files)])].filter((key) => key.startsWith(commentDraftKey(identity, "")) && !here.has(key))
    .map((key) => inWords(readCommentDraft(drafts, key), readDraftFiles(files, key)).trim()).filter(Boolean);
}

/** A file that went to another project starts without comments. This says where the earlier ones are. */
export function EarlierFileComments({ path, port, marks, earlier }: {
  path: string;
  port?: CommentsPort | null;
  marks: readonly FileCommentMark[];
  earlier: CommentEarlierFileView;
}) {
  const [open, setOpen] = useState(false);
  const subject = useMemo<CommentSubjectInput>(() => ({ kind: "file", path, earlier }), [earlier.fileId, earlier.projectId, path]);
  const left = leftAnswers(port, path, marks);
  return (
    <div className="lens-file-comments-earlier">
      <p>
        Earlier comments stay in {earlier.projectName}.{" "}
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide them" : "Show them"}</button>
      </p>
      {left.length ? <ul aria-label="Your answers that were not saved">{left.map((text) => <li key={text}>Not saved: {text}</li>)}</ul> : null}
      {open ? <CommentThreads subject={subject} port={port} readOnly presentation="discussion" label={`Earlier comments in ${earlier.projectName}`} /> : null}
    </div>
  );
}
