// Comments in the Files reader: the host side. It picks the file that can
// carry comments (a current, rendered Markdown file), watches it through the
// comments port, builds the delivery of the file's project (the project whose
// linked folder holds it) and owns what the side pane shows.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { WorkspaceFileReadResult } from "@/lib/types";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import {
  FileChangeLog,
  FileCommentPanel,
  useFileComments,
  type FileCommentFocus,
  type FileReaderComments,
} from "@/ui/features/comments/fileReader";
import { contentTypeFor } from "./browserTabs";

function commentablePath(file: WorkspaceFileReadResult | null, historical: boolean): string | null {
  if (!file || historical || file.binary || !file.path.startsWith("/")) return null;
  const route = contentTypeFor(file.path);
  return typeof route !== "string" && route.fileType === "markdown" ? file.path : null;
}

export function useFileReaderComments({
  file,
  historical,
  refreshFile,
}: {
  file: WorkspaceFileReadResult | null;
  /** An earlier version is shown: no comments on it. */
  historical: boolean;
  refreshFile: (path: string) => Promise<unknown>;
}): { margin: FileReaderComments | null; panel: ReactNode; close: () => void } {
  const port = useRuntimeCommentsPort();
  const path = commentablePath(file, historical);
  const reload = useCallback(() => {
    if (path) void refreshFile(path).catch(() => undefined);
  }, [path, refreshFile]);
  const comments = useFileComments(port, path, reload);
  const projectDelivery = useProjectCommentDelivery({ projectId: comments.projectId });
  // A file outside every linked project folder has no agents: comments are
  // saved here only, with no send controls and no explanation line.
  const delivery: CommentDelivery | null = comments.projectId ? projectDelivery : null;
  const [focus, setFocus] = useState<FileCommentFocus | null>(null);
  useEffect(() => {
    setFocus((current) => (current && current.path === path ? current : null));
  }, [path]);
  const close = useCallback(() => setFocus(null), []);
  const margin = useMemo<FileReaderComments | null>(
    () => (path ? { path, marks: comments.marks, focus, onFocus: setFocus } : null),
    [comments.marks, focus, path],
  );
  const current = focus && focus.path === path ? focus : null;
  const panel = current?.kind === "place" ? (
    <FileCommentPanel
      focus={current}
      marks={comments.marks}
      port={port}
      delivery={delivery}
      onClose={close}
      onFocus={setFocus}
    />
  ) : current?.kind === "changes" ? (
    <FileChangeLog
      path={current.path}
      port={port}
      focusAlias={current.changeAlias}
      onClose={close}
      onOpenThread={(threadAlias) => setFocus({ kind: "thread", path: current.path, threadAlias })}
    />
  ) : null;
  return { margin, panel, close };
}
