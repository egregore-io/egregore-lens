// The places where a person writes a comment, each with nothing around it.
import { readFileSync } from "node:fs";
import { useRef, useState } from "react";
import type { WorkspaceFileReadResult } from "@/lib/types";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import { codeLineFocus } from "@/ui/features/comments/codeLineComments";
import { CommentThreads } from "@/ui/features/comments/CommentThreads";
import { DecisionDiscussion } from "@/ui/features/comments/DecisionDiscussion";
import { useFileReaderComments } from "@/ui/features/explorer/useFileReaderComments";

export function Reader({ path, line = 3, exact = false }: { path: string; line?: number; exact?: boolean }) {
  // As in a window: what is shown was read before, and is read again when somebody asks for it.
  const read = () => {
    const contents = readFileSync(path, "utf8");
    return { path, contents, lines: contents.split("\n").length, tokens: 3, size_bytes: contents.length, binary: false } as WorkspaceFileReadResult;
  };
  const [shown, setFile] = useState(read);
  const file = shown.path === path ? shown : read();
  const showing = useRef(path);
  showing.current = path;
  const refreshFile = async () => { const now = read(); if (showing.current === path) setFile(now); return now; };
  const words = { start: line, end: line, kind: "paragraph" as const };
  const comments = useFileReaderComments({ file, historical: false, refreshFile, column: { keepOpen: true, openPaths: [path], onOpenFile: () => {} } });
  return (
    <>
      <button type="button" onClick={() => comments.margin?.onFocus(exact ? codeLineFocus({ path, contents: file.contents!, range: words, marks: [] }) : { kind: "place", path, block: words, blocks: [words], intent: "create",
        placement: { startLine: line, endLine: line, block: "paragraph", anchor: file.contents!.split("\n")[line - 1]! } })}>Comment on line {line}</button>
      <button type="button" onClick={() => void refreshFile()}>Read again</button>
      <button type="button" onClick={comments.togglePanel}>All comments</button>
      {comments.panel}
    </>
  );
}
export function Ticket() {
  return <CommentThreads subject={{ kind: "task", taskId: "ticket" }} delivery={useProjectCommentDelivery({ projectId: "p" })} />;
}
export function Decision() {
  return <DecisionDiscussion decisionId="decision" decisionRef="decision" projectId="p" delivery={useProjectCommentDelivery({ projectId: "p" })} />;
}
