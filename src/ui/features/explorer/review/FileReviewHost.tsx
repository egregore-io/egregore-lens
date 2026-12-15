import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { humanErrorMessage } from "@/lib/humanErrors";
import { useLensRuntimeOptional } from "@/runtime";
import type {
  ReviewFile,
  ReviewMark,
  ReviewVersion as StoredVersion,
} from "@/runtime/types/reviews";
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
import { sendWaitingReviewNotes } from "./sendReviewNote";
import { reviewSnapshotItems } from "./sendReviewSnapshot";
import { reviewEntryAuthor } from "./reviewAuthor";
import {
  buildReviewMentionControl,
  REVIEW_MENTION_HINT,
  reviewNoteSentTo,
  reviewSendRoutes,
} from "./reviewMentions";
import { ReviewLayer } from "./ReviewLayer";
import { ReviewPages } from "./ReviewPages";
import type { ReviewNote } from "./reviewTypes";
import { withOwnerLead } from "@/ui/features/comments/CommentMentions";

interface HostProps {
  path: string;
  kind: "pdf" | "image" | "html";
  projectRoot: string | null;
  standaloneAgent?: StandaloneFileAgent | null;
  /** A project file's assigned owner, as the Files view resolved it (T-981 r3, real-app B). */
  projectFileOwner?: ProjectFileOwner | null;
  requestedThreadFocus?: RequestedFileThreadFocus | null;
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
    })),
    resolved: mark.thread.state === "closed",
    state: addressed
      ? "ready"
      : mark.working
        ? "working"
        : mark.sent
          ? "sent"
          : "unsent",
    addressedVersion: mark.addressed_version ?? undefined,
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
  const host = useRef<HTMLDivElement>(null);
  const sendOperation = useRef<object | null>(null);
  const [sending, setSending] = useState(false);
  const generation = useRef(0);
  const reading = useRef(0);
  const canonical = useRef(path);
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
  // T-981 (Owner 12-10): every waiting note goes to the file's owner (its exact id) plus the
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
  // Send reads the delivery current at the click, never one captured while typing.
  const deliveryNow = useRef(sendDelivery);
  deliveryNow.current = sendDelivery;

  const publish = useCallback((next: ReviewFile) => {
    canonical.current = next.path;
    setFile(next);
    setReadError("");
  }, []);
  const refresh = useCallback(async () => {
    if (!api) return;
    const mine = ++generation.current;
    reading.current++;
    try {
      const next = await api.open(path);
      if (mine === generation.current) publish(next);
    } catch (error) {
      if (mine === generation.current)
        setReadError(humanErrorMessage(error, "Could not open file review."));
    } finally {
      reading.current--;
    }
  }, [api, path, publish]);
  useEffect(() => {
    void refresh();
    const stop = port?.subscribe((event) => {
      if (
        event.subjectKind === null ||
        (event.subjectKind === "file_mark" &&
          event.subjectKey === canonical.current)
      )
        void refresh();
    });
    // Source-file changes and replies from a different Lens window can arrive
    // without a local event. The store compares the file's stat before reading.
    const timer = window.setInterval(() => {
      if (!document.hidden && !reading.current) void refresh();
    }, 4500);
    return () => {
      generation.current++;
      stop?.();
      window.clearInterval(timer);
    };
  }, [port, refresh]);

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
      <div className="review-host-status" role={readError ? "alert" : "status"}>
        {readError || "Loading review…"} {readError && retryRead}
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
    ++generation.current;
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

  return (
    <div className="review-host" ref={host}>
      {readError && (
        <div className="review-error" role="alert">
          {readError} {retryRead}
        </div>
      )}
      {file.sidecar_error && (
        <div className="review-error" role="status">
          Saved in Lens · sidecar pending. {file.sidecar_error} {retryRead}
        </div>
      )}
      {historicalSnapshot ? (
        <p className="review-host-status" role="status">{latestVersionHint}</p>
      ) : null}
      <ReviewLayer
        fileName={path.split("/").at(-1) || path}
        kind={kind}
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
        onCreateNote={async (anchor, body) => {
          const next = await api.note({
            path,
            version: shown.number,
            page: anchor.page,
            rect: [anchor.x, anchor.y, anchor.width, anchor.height],
            key: anchor.key,
            quote: anchor.quote,
            // T-981: the owner's @name leads an HTML note unless the text already mentions them.
            body: kind === "html" ? withOwnerLead(body, ownerTarget) : body,
            project_id: project ?? undefined,
          });
          saved(next);
          if (!next.created_thread_id)
            throw new Error("Saved note has no discussion ID.");
          // T-1035 slice 1: Save never sends; the note waits for the Send island.
          return next.created_thread_id;
        }}
        onReply={async (id, body) => {
          const existing = markFor(id);
          if (existing.thread.state === "closed")
            await port.reopenThread(id);
          try {
            // T-1035 slice 1: a reply is saved like a note and waits for Send. T-981 r2 (C40):
            // the owner's @name (the chip its composer shows) leads it, as it leads a new note.
            await port.appendComment(id, kind === "html" ? withOwnerLead(body, ownerTarget) : body);
          } finally {
            await refresh();
          }
        }}
        onResolve={async (id, resolved) => {
          await (resolved ? port.closeThread(id) : port.reopenThread(id));
          await refresh();
        }}
        onKeep={async (id) => saved(await api.keep(path, id, shown.number))}
        onDelete={async (id) => saved(await api.remove(path, id))}
        onSaveEdits={async (edits) => {
          saved(await api.edit({ path, version: shown.number, edits }));
          setChosenVersion(null);
        }}
        onSend={async (ids) => {
          if (historicalSnapshot) throw new Error(latestVersionHint);
          if (sendUnavailable) throw new Error(sendUnavailable);
          if (!canSend(port)) throw new Error("Agent delivery is unavailable");
          if (sendOperation.current) throw new Error("A send is already running.");
          const operation = {};
          sendOperation.current = operation;
          setSending(true);
          const notes = waitingItems
            .filter(({ mark }) => ids.includes(mark.thread.id))
            .map(({ mark }) => ({ threadId: mark.thread.id, number: mark.number }));
          try {
            if (kind === "html") {
              // An HTML note is sent against the newest version, the one shown.
              const current = await api.open(path);
              const newest = current.versions.at(-1);
              if (newest?.number !== shown.number || newest.hash !== shown.hash) {
                saved(current);
                throw new Error(latestVersionHint);
              }
            }
            // T-981 (Owner 12-10): each note to its owner plus whom it mentions, resolved now.
            return await sendWaitingReviewNotes({
              port,
              notes,
              deliveryNow: () => deliveryNow.current,
              entryFor: ({ threadId }) => kind === "html"
                ? api.sendEntry(path, threadId, shown.number)
                : api.sendEntry(path, threadId),
            });
          } finally {
            if (sendOperation.current === operation) sendOperation.current = null;
            if (host.current?.isConnected) {
              setSending(false);
              await refresh();
            }
          }
        }}
      />
    </div>
  );
}
