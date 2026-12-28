import { PageComing } from "@/ui/design/patterns/layout";
import { saveComment } from "@/ui/features/comments/Discussion";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fileNameOf } from "@/files/paths";
import { humanErrorMessage } from "@/lib/humanErrors";
import type { Answer, SharedRead } from "@/lib/sharedReads";
import { useLensRuntimeOptional } from "@/runtime";
import { useOnScreen } from "@/ui/design/utils/useOnScreen";
import { joinReview } from "./sharedReview";
import type {
  ReviewFile,
  ReviewMark,
  ReviewVersion as StoredVersion,
} from "@/runtime/types/reviews";
import { shownFile } from "./shownFile";
import { commentEntryView, wireAttachments } from "@/ports/comments/commentEntries";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import { useOperatorIdentity } from "@/stores/extensions/operatorIdentity";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { canSend } from "@/ui/features/comments/sendComment";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import {
  fileCommentProjectId,
  useActiveProjectId,
  type ProjectFileOwner,
  type RequestedFileThreadFocus,
  type StandaloneFileAgent,
} from "../useFileReaderComments";
import { reviewNotesOf, sendReviewNoteAgain, sendWaitingReviewNotes } from "./sendReviewNote";
import { reviewSnapshotItems, unsentReviewIds } from "./sendReviewSnapshot";
import { reviewEntryAuthor } from "./reviewAuthor";
import {
  buildReviewMentionControl,
  REVIEW_MENTION_HINT,
  reviewNoteSentTo,
  reviewSendRoutes,
} from "./reviewMentions";
import { ReviewCopyNotice } from "./ReviewCopyNotice";
import { ReviewLayer } from "./ReviewLayer";
import { ReviewPages } from "./ReviewPages";
import type { ReviewLayerProps, ReviewNote } from "./reviewTypes";
import { withOwnerLead } from "@/ui/features/comments/CommentMentions";

interface HostProps {
  path: string;
  kind: "pdf" | "image" | "html";
  projectRoot: string | null;
  standaloneAgent?: StandaloneFileAgent | null;
  /** A project file's assigned owner, as the Files view resolved it (real-app B). */
  projectFileOwner?: ProjectFileOwner | null;
  requestedThreadFocus?: RequestedFileThreadFocus | null;
  renderTools?: ReviewLayerProps["renderTools"];
}

/** An agent target's exact id (its roster agent id, else its link's target id). */
export function reviewOwnerIdOf(target: CommentDeliveryTarget | null | undefined): string | null {
  return target ? target.direct?.agentId ?? (target.recipient.targetId || null) : null;
}

function noteView(
  mark: ReviewMark,
  original: StoredVersion | undefined,
  shown: StoredVersion,
  operatorName?: string | null,
): ReviewNote {
  const [x, y, width, height] = mark.rect;
  const changed =
    original?.source_hash !== shown.source_hash ||
    (mark.key != null && original?.texts[mark.key] !== shown.texts[mark.key]);
  const addressed =
    mark.addressed_version !== null && mark.addressed_version <= shown.number;
  return {
    id: mark.thread.id,
    number: mark.number,
    projectId: mark.thread.project_id ?? null,
    version: mark.version,
    anchor: {
      page: mark.page,
      x,
      y,
      width,
      height,
      key: mark.key ?? undefined,
      quote: mark.quote ?? undefined,
    },
    entries: mark.entries.map((e) => ({
      ...reviewEntryAuthor(e.author, operatorName),
      body: e.body,
      time: formatRelativeTime(e.created_at),
      comment: commentEntryView(e),
    })),
    resolved: mark.thread.state === "closed",
    closedAt: mark.thread.closed_at,
    unsent: unsentReviewIds(mark.entries),
    state: addressed
      ? "ready"
      : mark.working
        ? "working"
        : mark.sent
          ? "sent"
          : "unsent",
    addressedVersion: mark.addressed_version ?? undefined,
    resend: mark.resend,
    outdated: changed && !addressed && (mark.kept_version ?? 0) < shown.number,
    agent: mark.agent ?? undefined,
    sentTo: reviewNoteSentTo(mark.entries),
  };
}

export function FileReviewHost(props: HostProps) {
  return <FileReviewVisit key={props.path} {...props} />;
}

function FileReviewVisit({
  path,
  kind,
  projectRoot,
  standaloneAgent,
  projectFileOwner = null,
  requestedThreadFocus = null,
  renderTools,
}: HostProps) {
  const api = useLensRuntimeOptional()?.comments.review;
  const port = useRuntimeCommentsPort();
  const [file, setFile] = useState<ReviewFile | null>(null);
  const [readError, setReadError] = useState("");
  const [chosenVersion, setChosenVersion] = useState<number | null>(null);
  const [editingVersion, setEditingVersion] = useState<number | null>(null);
  const [bytes, setBytes] = useState<{
    hash: string;
    data: string;
    error: string;
  } | null>(null);
  const [retryBytes, setRetryBytes] = useState(0);
  const host = useRef<HTMLDivElement | null>(null);
  const { ref: seen, onScreen } = useOnScreen();
  const pane = useCallback((element: HTMLDivElement | null) => {
    host.current = element;
    seen(element);
  }, [seen]);
  const sendOperation = useRef<object | null>(null);
  const [sending, setSending] = useState(false);
  const activeProject = useActiveProjectId();
  const fileOwnerMode = standaloneAgent !== undefined && file?.project_id === null;
  const fileOwner = fileOwnerMode && standaloneAgent?.path === path ? standaloneAgent : null;
  const project = fileCommentProjectId({
    fileProjectId: file?.project_id ?? null,
    activeProjectId: standaloneAgent === undefined ? activeProject : null,
    settled: !!file,
  });
  const projectDelivery = useProjectCommentDelivery({ projectId: project });
  const operator = useOperatorIdentity({ projectId: file?.project_id ?? null });
  const delivery = fileOwnerMode ? fileOwner?.delivery ?? null : projectDelivery;
  const [, setActiveNoteId] = useState<string | null>(null);
  const handledThreadFocusNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (
      !requestedThreadFocus ||
      !file ||
      (requestedThreadFocus.path !== path && requestedThreadFocus.path !== file.path) ||
      handledThreadFocusNonceRef.current === requestedThreadFocus.nonce
    ) {
      return;
    }
    const matched = file.marks.find(
      (mark) => mark.thread.ref === requestedThreadFocus.threadAlias,
    );
    if (!matched) return;
    handledThreadFocusNonceRef.current = requestedThreadFocus.nonce;
    setActiveNoteId(matched.thread.id);
  }, [file, path, requestedThreadFocus]);
  // every waiting note goes to the file's owner (its exact id) plus the
  // agents the note mentions, resolved at Send from the delivery current then.
  const projectOwnerTarget = !fileOwnerMode && projectFileOwner?.path === path ? projectFileOwner.target : null;
  const ownerTarget = fileOwnerMode
    ? fileOwner?.target ?? null
    : projectOwnerTarget
      ? (delivery?.targets ?? []).find((t) => t.linkId === projectOwnerTarget.linkId) ?? projectOwnerTarget
      : null;
  const ownerId = reviewOwnerIdOf(ownerTarget) ?? (fileOwnerMode ? fileOwner?.delivery?.ownerId ?? null : null);
  const sendDelivery = useMemo<CommentDelivery | null>(
    () => (delivery ? { ...delivery, ownerLinkId: ownerTarget?.linkId ?? null, ownerId } : null),
    [delivery, ownerTarget?.linkId, ownerId],
  );

  const publish = useCallback((next: ReviewFile) => {
    setFile(next);
    setReadError("");
  }, []);
  const opened = useRef<string | null>(null);
  const joined = useRef<SharedRead<ReviewFile> | null>(null);
  const got = useCallback((answer: Answer<ReviewFile>) => {
    if ("value" in answer) publish(answer.value);
    else setReadError(humanErrorMessage(answer.error, "Could not open file review."));
  }, [publish]);
  const refresh = useCallback(async () => { await joined.current?.fresh(); }, []);
  useEffect(() => {
    if (!api || !onScreen) return;
    // Opened by the person: from here on the path means the file that it names now.
    if (opened.current !== path) api.reopen?.(path);
    opened.current = path;
    const read = joined.current = joinReview(api, port, path, got, true);
    return () => {
      read.leave();
      joined.current = null;
    };
  }, [api, port, path, onScreen, got]);

  const latest = file?.versions.at(-1)?.number;
  const handleEditingVersion = useCallback(
    (next: number | null) => {
      setEditingVersion(next);
      if (next === null) {
        setChosenVersion((prev) => (prev === latest ? null : prev));
      }
    },
    [latest],
  );
  const selected = chosenVersion ?? editingVersion ?? latest;
  const shown = file?.versions.find((v) => v.number === selected);
  const sourceHash = shown?.source_hash;
  useEffect(() => {
    if (!api || !sourceHash || selected === undefined) return;
    let retired = false;
    api.content(path, selected).then(
      (result) => {
        if (!retired)
          setBytes({ hash: sourceHash, data: result.data_url, error: "" });
      },
      (error) => {
        if (!retired)
          setBytes({
            hash: sourceHash,
            data: "",
            error: humanErrorMessage(error, "Could not load file contents."),
          });
      },
    );
    return () => {
      retired = true;
    };
  }, [api, path, sourceHash, selected, retryBytes]);

  if (!api || !port)
    return (
      <p className="review-host-status" role="alert">
        File review is unavailable in this window.
      </p>
    );
  const retryRead = (
    <button className="review-retry" onClick={() => void refresh()}>
      Retry
    </button>
  );
  if (!file || !shown)
    return (
      <div className="review-host-status" ref={seen} role={readError ? "alert" : "status"}>
        {readError ? <>{readError} {retryRead}</> : <PageComing shape="text" label="Loading review…" />}
      </div>
    );
  const displayed = bytes?.hash === sourceHash ? bytes : null;
  const historicalSnapshot = kind === "html" && shown.number !== latest;
  const latestVersionHint = "Switch to the latest HTML review version to send.";
  const htmlMentions =
    kind === "html"
      ? buildReviewMentionControl(sendDelivery?.targets ?? [], sendDelivery?.projectManagerLinkId ?? null)
      : null;
  const htmlMentionHint = kind === "html" ? REVIEW_MENTION_HINT : undefined;
  // The notes waiting for Send: a standalone file's are all its own; a project file's are the
  // ones saved under its project.
  const waitingItems = reviewSnapshotItems(file.marks).filter(({ mark }) =>
    fileOwnerMode || mark.thread.project_id === project);
  const waitingIds = new Set(waitingItems.map(({ mark }) => mark.thread.id));
  const routing = reviewSendRoutes(waitingItems, ({ mark }) => mark.thread.id, ({ entry }) => entry.body, sendDelivery);
  const noteViews = file.marks.map((mark) => {
    return {
      ...noteView(
        mark,
        file.versions.find(
          (v) =>
            v.number ===
            (mark.kept_version && mark.kept_version <= shown.number
              ? mark.kept_version
              : mark.version),
        ),
        shown,
        operator?.name,
      ),
      sendable: waitingIds.has(mark.thread.id),
    };
  });
  const selectVersion = (number: number) =>
    setChosenVersion(
      number === latest &&
        (editingVersion === null || editingVersion === number)
        ? null
        : number,
    );
  const saved = (next: ReviewFile) => {
    joined.current?.put(next);
    publish(next);
  };
  const markFor = (id: string) => {
    const mark = file.marks.find((m) => m.thread.id === id);
    if (!mark) throw new Error("This note is no longer available.");
    return mark;
  };
  let sendUnavailable: string | undefined;
  if (!project && !fileOwnerMode) sendUnavailable = "Choose a project to send notes";
  else if (!sendDelivery || !canSend(port)) sendUnavailable = "Agent delivery is unavailable";
  else if (fileOwnerMode && fileOwner?.saving) sendUnavailable = "Saving file owner…";
  else if (sendDelivery.loading) sendUnavailable = "Loading recipients…";
  else if (waitingItems.length && routing.unrouted.length === waitingItems.length) {
    sendUnavailable = sendDelivery.unavailableReason ||
      (sendDelivery.targets.length || sendDelivery.rosterTargets?.length
        ? "Choose a file owner"
        : "No agents available for this file.");
  }
  if (historicalSnapshot) sendUnavailable = latestVersionHint;
  else if (sending) sendUnavailable = "Sending notes…";

  const sendAlone = async <T,>(send: () => Promise<T>): Promise<T> => {
    if (sendOperation.current) throw new Error("A send is already running.");
    const operation = {};
    sendOperation.current = operation;
    setSending(true);
    try {
      return await send();
    } finally {
      if (sendOperation.current === operation) sendOperation.current = null;
      if (host.current?.isConnected) {
        setSending(false);
        await refresh();
      }
    }
  };

  return (
    <div className="review-host" ref={pane}>
      {readError && (
        <div className="review-error" role="alert">
          {readError} {retryRead}
        </div>
      )}
      <ReviewCopyNotice file={file} retry={retryRead} onReplace={api.replaceCopy && ((former) =>
        void api.replaceCopy?.(path, former).then(saved, (error) => setReadError(humanErrorMessage(error, "Could not replace the copy."))))} />
      {historicalSnapshot ? (
        <p className="review-host-status" role="status">{latestVersionHint}</p>
      ) : null}
      <ReviewLayer
        fileName={fileNameOf(path)}
        draftPlace={path}
        kind={kind}
        renderTools={renderTools}
        versions={file.versions}
        version={shown.number}
        onVersionChange={selectVersion}
        onEditingVersion={handleEditingVersion}
        onActiveNoteChange={setActiveNoteId}
        notes={noteViews}
        sendVisibleSnapshot={kind === "html"}
        mentions={htmlMentions}
        mentionHint={htmlMentionHint}
        recipientLabel={ownerTarget?.label}
        deliveryDisabledReason={sendUnavailable}
        sendRoutes={routing.routes}
        peerWarning={routing.peerWarning}
        renderCanvas={(controls) =>
          displayed?.data ? (
            <ReviewPages
              {...controls}
              kind={kind}
              filePath={path}
              projectRoot={projectRoot}
              dataUrl={displayed.data}
              texts={shown.texts}
            />
          ) : (
            <div
              className="review-host-status"
              role={displayed?.error ? "alert" : "status"}
            >
              {displayed?.error || "Loading page…"}{" "}
              {displayed?.error && (
                <button onClick={() => setRetryBytes((n) => n + 1)}>
                  Retry
                </button>
              )}
            </div>
          )
        }
        onCreateNote={async (anchor, body, files) => {
          const next = await api.note({
            path,
            ...shownFile(file),
            version: shown.number,
            page: anchor.page,
            rect: [anchor.x, anchor.y, anchor.width, anchor.height],
            key: anchor.key,
            quote: anchor.quote,
            // the owner's @name leads an HTML note unless the text already mentions them.
            body: kind === "html" ? withOwnerLead(body, ownerTarget) : body,
            project_id: project ?? undefined,
            ...wireAttachments(files),
          });
          saved(next);
          if (!next.created_thread_id)
            throw new Error("Saved note has no discussion ID.");
          // slice 1: Save never sends; the note waits for the Send island.
          return next.created_thread_id;
        }}
        onReply={async (id, body, files) => {
          const existing = markFor(id);
          if (existing.thread.state === "closed")
            await port.reopenThread(id);
          try {
            // slice 1: a reply is saved like a note and waits for Send. (C40):
            // the owner's @name (the chip its composer shows) leads it, as it leads a new note.
            await saveComment(port, id, kind === "html" ? withOwnerLead(body, ownerTarget) : body, files);
          } finally {
            await refresh();
          }
        }}
        onResolve={async (id, resolved) => {
          await (resolved ? port.closeThread(id) : port.reopenThread(id));
          await refresh();
        }}
        onKeep={async (id) => saved(await api.keep(path, id, shown.number))}
        onSendAgain={async (id) => {
          if (sendUnavailable || !canSend(port)) throw new Error(sendUnavailable ?? "Agent delivery is unavailable");
          const { number } = markFor(id);
          await sendAlone(() => sendReviewNoteAgain({
            api, port, path, note: { threadId: id, number }, delivery: sendDelivery,
          }));
        }}
        onDelete={async (id) => saved(await api.remove(path, id))}
        onSaveEdits={async (edits) => {
          saved(await api.edit({ path, ...shownFile(file), version: shown.number, edits }));
          setChosenVersion(null);
        }}
        onSend={async (ids) => {
          if (historicalSnapshot) throw new Error(latestVersionHint);
          if (sendUnavailable) throw new Error(sendUnavailable);
          if (!canSend(port)) throw new Error("Agent delivery is unavailable");
          const notes = reviewNotesOf(waitingItems.filter(({ mark }) => ids.includes(mark.thread.id)));
          return await sendAlone(async () => {
            if (kind === "html") {
              // An HTML note is sent against the newest version, the one shown.
              const current = await api.open(path);
              const newest = current.versions.at(-1);
              if (newest?.number !== shown.number || newest.hash !== shown.hash) {
                saved(current);
                throw new Error(latestVersionHint);
              }
            }
            // each note to its owner plus whom it mentions, as shown at the click.
            return await sendWaitingReviewNotes({
              port,
              notes,
              delivery: sendDelivery,
              entryFor: ({ threadId, entryId }) => api.sendEntry(path, threadId, kind === "html" ? shown.number : undefined, entryId),
            });
          });
        }}
      />
    </div>
  );
}
