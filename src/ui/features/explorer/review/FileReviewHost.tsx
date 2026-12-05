import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { useLensRuntimeOptional } from "@/runtime";
import type {
  ReviewFile,
  ReviewMark,
  ReviewVersion as StoredVersion,
} from "@/runtime/types/reviews";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
import {
  CommentTargetPicker,
  targetsInPickerOrder,
} from "@/ui/features/comments/CommentThreadParts";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { canDeliver, sameRecipient } from "@/ui/features/comments/useCommentThreads";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import {
  fileCommentProjectId,
  useActiveProjectId,
  type StandaloneFileAgent,
} from "../useFileReaderComments";
import { sendReviewNote } from "./sendReviewNote";
import { captureReviewSnapshot } from "./captureReviewSnapshot";
import { reviewSnapshotItems, sendReviewSnapshot } from "./sendReviewSnapshot";
import { reviewSnapshotViewport, withReviewSnapshotOverlay } from "./reviewSnapshotViewport";
import {
  readReviewMarkRecipients,
  reviewMarkAudienceProof,
  storedReviewMarkRoute,
  useReviewMarkAudience,
  type ReviewMarkAudienceProof,
} from "./reviewMarkAudience";
import { ReviewLayer } from "./ReviewLayer";
import { ReviewPages } from "./ReviewPages";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/ui/design/primitives/overlays/Popover";
import type { ReviewNote } from "./reviewTypes";
import { Select } from "@/ui/design/primitives";

interface HostProps {
  path: string;
  kind: "pdf" | "image" | "html";
  projectRoot: string | null;
  standaloneAgent?: StandaloneFileAgent | null;
}

function noteView(
  mark: ReviewMark,
  original: StoredVersion | undefined,
  shown: StoredVersion,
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
      author: e.author.label || e.author.id,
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
  };
}

// When a failed admission already froze the audience, retry can only use the
// exact same project link identity. Returning null represents an unlinked agent.
function retryLink(
  mark: ReviewMark,
  targets: readonly CommentDeliveryTarget[],
): string | null | undefined {
  if (mark.sent || mark.thread.state === "closed") return undefined;
  const latest = [...mark.entries]
    .reverse()
    .find(
      (e) =>
        e.author.type === "user" && (e.kind === "note" || e.kind === "ask"),
    );
  const recipients = latest?.recipients;
  if (
    !recipients?.length ||
    recipients.every((r) => r.delivery?.state === "accepted_by_bus")
  )
    return undefined;
  const frozen = recipients[0].recipient;
  return (
    targets.find(
      ({ recipient }) =>
        recipient.projectId === frozen.project_id &&
        recipient.kind === frozen.kind &&
        recipient.source === frozen.source &&
        recipient.targetId === frozen.target_id,
    )?.linkId ?? null
  );
}

export function FileReviewHost(props: HostProps) {
  return <FileReviewVisit key={props.path} {...props} />;
}

function FileReviewVisit({ path, kind, projectRoot, standaloneAgent }: HostProps) {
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
  const [snapshotStatus, setSnapshotStatus] = useState("");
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
  const delivery = fileOwnerMode ? fileOwner?.delivery ?? null : projectDelivery;
  const [choice, setChoice] = useState<{
    project: string | null;
    linkId: string;
  } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null);
  const [storedChoice, setStoredChoice] = useState<{ id: string; linkId: string } | null>(null);
  const storedMark = fileOwnerMode
    ? file?.marks.find((mark) => mark.thread.id === activeNoteId && mark.thread.project_id !== null) ?? null
    : null;
  const storedProject = storedMark?.thread.project_id ?? null;
  const storedDelivery = useProjectCommentDelivery({ projectId: storedProject });
  const storedAudience = useReviewMarkAudience(port, storedMark);
  const storedRoute = storedMark ? storedReviewMarkRoute(storedMark, storedAudience, storedDelivery, "saved-note",
    storedChoice?.id === storedMark.thread.id ? storedChoice.linkId : undefined) : null;
  const retries = new Map(
    file?.marks.map((m) => [
      m.thread.id,
      retryLink(m, delivery?.targets ?? []),
    ]),
  );
  const firstRetry = [...retries.values()].find(
    (link) => typeof link === "string",
  );
  const chosenLink = fileOwnerMode
    ? fileOwner?.target?.linkId ?? ""
    : choice?.project === project
      ? choice.linkId
      : (firstRetry ?? delivery?.projectManagerLinkId ?? undefined);
  const target = delivery?.targets.find((t) => t.linkId === chosenLink);
  const sendTarget = storedRoute ? storedRoute.target : target;
  const sendDelivery = storedRoute ? storedDelivery : delivery;
  const pickerTargets = storedRoute ? storedRoute.targets : delivery?.targets ?? [];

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
        setReadError(error instanceof Error ? error.message : String(error));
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
            error: error instanceof Error ? error.message : String(error),
          });
      },
    );
    return () => {
      retired = true;
    };
  }, [api, path, sourceHash, selected, retryBytes]);

  const committedRendition = useRef<{
    version?: number;
    hash?: string;
    latest?: number;
    target: CommentDeliveryTarget | undefined | null;
  } | null>(null);
  useLayoutEffect(() => {
    committedRendition.current = { version: shown?.number, hash: shown?.hash, latest, target: sendTarget };
    return () => { committedRendition.current = null; };
  }, [shown?.number, shown?.hash, latest, sendTarget]);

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
  const snapshotItems = kind === "html" ? reviewSnapshotItems(file.marks) : null;
  const snapshotNoteIds = snapshotItems ? new Set(snapshotItems.map(({ mark }) => mark.thread.id)) : null;
  const historicalSnapshot = kind === "html" && shown.number !== latest;
  const latestVersionHint = "Switch to the latest HTML review version to send.";
  // Never present a mixed send under one label. Opening an old project
  // mark scopes the rail's Send action to that mark and its own linked route.
  const noteCanSend = (mark: ReviewMark) => {
    if (storedMark) {
      return mark.thread.id === storedMark.thread.id && sendTarget !== null;
    }
    const frozen = retries.get(mark.thread.id);
    const projectMatches = fileOwnerMode
      ? mark.thread.project_id === null
      : mark.thread.project_id === project;
    return projectMatches && (frozen === undefined || frozen === target?.linkId);
  };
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
      ),
      sendable: noteCanSend(mark) && (snapshotNoteIds?.has(mark.thread.id) ?? true),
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
  if (storedRoute) {
    sendUnavailable = canDeliver(port)
      ? storedRoute.reason
      : "Agent delivery is unavailable";
  } else if (fileOwnerMode && !target) {
    if (fileOwner?.saving) sendUnavailable = "Saving file owner…";
    else if (delivery?.loading) sendUnavailable = "Loading recipients…";
    else sendUnavailable = file.marks.some((mark) => mark.thread.project_id !== null)
      ? "Open a project note to send it to its linked recipient."
      : delivery?.unavailableReason ||
        (delivery?.targets.length ? "Choose a file owner to send." : "No agents available for this file.");
  } else if (!project && !fileOwnerMode) {
    sendUnavailable = "Choose a project to send notes";
  } else if (!delivery || !canDeliver(port)) {
    sendUnavailable = "Agent delivery is unavailable";
  } else if (delivery.loading) {
    sendUnavailable = "Loading recipients…";
  } else {
    sendUnavailable = delivery.unavailableReason ||
      (!delivery.targets.length ? "No linked recipients" : chosenLink === "" ? "Save only" : undefined);
  }
  if (historicalSnapshot) sendUnavailable = latestVersionHint;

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
      ) : snapshotStatus ? (
        <p className="review-host-status" role="status">{snapshotStatus}</p>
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
        recipientLabel={sendTarget?.label}
        deliveryDisabledReason={sendUnavailable}
        recipientPicker={
          pickerTargets.length ? (
            <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="review-icon"
                  aria-label="Choose recipient"
                  title="Choose recipient"
                >
                  <ChevronDown size={15} aria-hidden="true" />
                </button>
              </PopoverTrigger>
              <PopoverContent
                className="review-picker"
                side="top"
                align="end"
                aria-label="Choose recipient"
              >
                {fileOwnerMode ? (
                  <Select
                    aria-label={storedMark ? "Choose linked recipient" : "Choose file owner"}
                    disabled={!storedMark && fileOwner?.saving}
                    value={sendTarget?.linkId ?? ""}
                    onChange={(event) => {
                      if (storedMark) setStoredChoice({ id: storedMark.thread.id, linkId: event.target.value });
                      else fileOwner?.selectOwner(event.target.value);
                      setPickerOpen(false);
                    }}
                  >
                    {!sendTarget ? (
                      <option value="" disabled>{storedMark ? "Choose linked recipient" : "Choose file owner"}</option>
                    ) : null}
                    {pickerTargets.map((entry) => (
                      <option key={entry.linkId} value={entry.linkId}>@{entry.label}</option>
                    ))}
                  </Select>
                ) : (
                  <CommentTargetPicker
                    targets={targetsInPickerOrder(
                      pickerTargets,
                      delivery?.projectManagerLinkId ?? null,
                    )}
                    value={chosenLink}
                    onChange={(linkId) => {
                      setChoice({ project, linkId });
                      setPickerOpen(false);
                    }}
                  />
                )}
              </PopoverContent>
            </Popover>
          ) : undefined
        }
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
            body,
            project_id: project ?? undefined,
          });
          saved(next);
          if (!next.created_thread_id)
            throw new Error("Saved note has no discussion ID.");
          return next.created_thread_id;
        }}
        onReply={async (id, body) => {
          if (markFor(id).thread.state === "closed")
            await port.reopenThread(id);
          try {
            await port.appendComment(id, body);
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
          if (!sendDelivery || !canDeliver(port))
            throw new Error("Agent delivery is unavailable");
          if (!sendTarget) {
            setPickerOpen(true);
            return;
          }
          setPickerOpen(false);
          if (snapshotItems) setSnapshotStatus("");
          for (const id of ids) {
            if (!noteCanSend(markFor(id))) throw new Error("This note has a different recipient.");
          }
          let proof: ReviewMarkAudienceProof | undefined;
          if (storedMark) {
            if (ids.length !== 1 || ids[0] !== storedMark.thread.id) {
              throw new Error("Send this project note on its own.");
            }
            const rows = await readReviewMarkRecipients(port, storedMark.thread.id);
            const checked = storedReviewMarkRoute(storedMark, { rows }, sendDelivery, "saved-note", sendTarget.linkId);
            if (!checked.target || checked.target.linkId !== sendTarget.linkId ||
              !sameRecipient(checked.target.recipient, sendTarget.recipient)) {
              throw new Error(checked.reason || "This note’s linked recipient changed. Nothing was sent.");
            }
            proof = reviewMarkAudienceProof(rows, checked.target);
          }
          try {
            if (snapshotItems) {
              const root = host.current;
              const stage = root?.querySelector<HTMLElement>(".review-page-scroll");
              const page = stage?.querySelector<HTMLImageElement>(".review-sheet-html .review-page-source");
              const viewport = stage && reviewSnapshotViewport(stage, ".review-sheet-html");
              if (!root || !stage || !page?.complete || !page.naturalWidth || !viewport) {
                throw new Error("Show the rendered HTML with its marked comments before sending.");
              }
              const chosen = new Set(ids);
              const pins = Array.from(stage.querySelectorAll<HTMLElement>("[data-review-pin]"));
              const visible = new Set(pins.filter(viewport.hasVisiblePin).map((pin) => pin.dataset.reviewPin));
              const items = snapshotItems.filter(({ mark }) =>
                chosen.has(mark.thread.id) && visible.has(mark.thread.id));
              const renditionPath = canonical.current;
              const version = shown.number;
              const { scrollLeft, scrollTop } = stage;
              const requireCurrent = () => {
                const live = committedRendition.current;
                if (!live || live.version !== version || live.latest !== version ||
                    live.hash !== shown.hash || canonical.current !== renditionPath ||
                    !live.target || live.target.linkId !== sendTarget.linkId ||
                    !sameRecipient(live.target.recipient, sendTarget.recipient) ||
                    !root.isConnected || !root.contains(stage) || !stage.contains(page)) {
                  throw new Error("The HTML review or its recipient changed before sending. Try again.");
                }
              };
              const verifyMarkedViewport = () => {
                requireCurrent();
                const current = reviewSnapshotViewport(stage, ".review-sheet-html");
                if (!current || stage.scrollLeft !== scrollLeft || stage.scrollTop !== scrollTop ||
                    !items.every(({ mark }) => pins.some((pin) =>
                      pin.isConnected && pin.dataset.reviewPin === mark.thread.id && current.hasVisiblePin(pin)))) {
                  throw new Error("The visible HTML marks changed before capture. Try again.");
                }
                return current;
              };
              const result = await sendReviewSnapshot({
                path: renditionPath, items, port, delivery: sendDelivery, target: sendTarget,
                prepare: async (attach) => {
                  const image = attach ? await withReviewSnapshotOverlay(root, async () => {
                    const { bounds } = verifyMarkedViewport();
                    const captured = await captureReviewSnapshot(bounds);
                    const after = verifyMarkedViewport().bounds;
                    if (after.x !== bounds.x || after.y !== bounds.y ||
                        after.width !== bounds.width || after.height !== bounds.height) {
                      throw new Error("The HTML review viewport changed during capture. Try again.");
                    }
                    return captured;
                  }) : null;
                  requireCurrent();
                  const current = await api.open(path);
                  requireCurrent();
                  const newest = current.versions.at(-1);
                  if (current.path !== renditionPath || newest?.number !== version || newest.hash !== shown.hash) {
                    saved(current);
                    throw new Error(latestVersionHint);
                  }
                  return { sha256: image?.sha256 ?? null, version };
                },
                prepareEntry: async ({ mark }, sendVersion) => {
                  requireCurrent();
                  const entry = await api.sendEntry(path, mark.thread.id, sendVersion);
                  requireCurrent();
                  return entry;
                },
              });
              if (root.isConnected) {
                setSnapshotStatus([
                  result.attached ? "Sent the marked HTML screenshot."
                    : "Sent the comments. The image was not delivered because the owner cannot open a file from this machine.",
                  result.warning,
                ].filter(Boolean).join(" "));
              }
              return;
            }
            for (const id of ids) {
              const entry = await api.sendEntry(path, id);
              await sendReviewNote(
                port,
                sendDelivery,
                sendTarget,
                { threadId: id, entryId: entry.id },
                entry.recipients,
                ...(proof ? [proof] : []),
              );
            }
          } finally {
            await refresh();
          }
        }}
      />
    </div>
  );
}
