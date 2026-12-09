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
import { useOperatorIdentity } from "@/stores/extensions/operatorIdentity";
import {
  CommentTargetPicker,
  targetsInPickerOrder,
} from "@/ui/features/comments/CommentThreadParts";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { canDeliver, sameRecipient } from "@/ui/features/comments/useCommentThreads";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import {
  fileCommentProjectId,
  useActiveProjectId,
  type RequestedFileThreadFocus,
  type StandaloneFileAgent,
} from "../useFileReaderComments";
import { sendReviewNote } from "./sendReviewNote";
import { captureReviewSnapshot } from "./captureReviewSnapshot";
import {
  resolveReviewSnapshotRetryTarget,
  retryReviewSnapshot,
  reviewSnapshotItems,
  reviewSnapshotRetryItems,
  sendReviewSnapshot,
  type ReviewSnapshotItem,
} from "./sendReviewSnapshot";
import { reviewSnapshotViewport, withReviewSnapshotOverlay } from "./reviewSnapshotViewport";
import {
  readReviewMarkRecipients,
  reviewMarkAudienceProof,
  storedReviewMarkRoute,
  useReviewMarkAudience,
  type ReviewMarkAudienceProof,
} from "./reviewMarkAudience";
import { reviewEntryAuthor } from "./reviewAuthor";
import {
  buildReviewMentionControl,
  resolveReviewMentionTarget,
  unsentReviewMentionsNotice,
  REVIEW_MENTION_HINT,
} from "./reviewMentions";
import { ReviewLayer } from "./ReviewLayer";
import { ReviewPages } from "./ReviewPages";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/ui/design/primitives/overlays/Popover";
import type { ReviewNote } from "./reviewTypes";
import { Button, Select } from "@/ui/design/primitives";

interface HostProps {
  path: string;
  kind: "pdf" | "image" | "html";
  projectRoot: string | null;
  standaloneAgent?: StandaloneFileAgent | null;
  requestedThreadFocus?: RequestedFileThreadFocus | null;
}

type SnapshotResult = Awaited<ReturnType<typeof sendReviewSnapshot>>;

function snapshotResultMessage(result: SnapshotResult, hasFreshNotes = false) {
  return [
    result.attached
      ? result.replayed ? "Retried the saved HTML screenshot." : "Sent the marked HTML screenshot."
      : result.replayed ? "Retried the saved notes." : "Sent the comments.",
    result.screenshotWithheld ? "The image was not delivered because the owner cannot open a file from this machine." : null,
    result.freshNotesUnsent || hasFreshNotes ? "New notes are still unsent." : null,
    result.warning,
  ].filter(Boolean).join(" ");
}

function sameTarget(a: CommentDeliveryTarget | null | undefined, b: CommentDeliveryTarget) {
  return Boolean(a && a.linkId === b.linkId && sameRecipient(a.recipient, b.recipient));
}

function sameAudience(a: ReviewMarkAudienceProof, b: ReviewMarkAudienceProof) {
  const sameIds = (left: readonly string[], right: readonly string[]) =>
    left.length === right.length && left.every((id) => right.includes(id));
  return a.recipientId === b.recipientId && sameIds(a.membership.active, b.membership.active) &&
    (a.membership.removed === null || b.membership.removed === null
      ? a.membership.removed === b.membership.removed
      : sameIds(a.membership.removed, b.membership.removed));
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

function FileReviewVisit({
  path,
  kind,
  projectRoot,
  standaloneAgent,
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
  const [snapshotStatus, setSnapshotStatus] = useState<{ message: string; error?: boolean } | null>(null);
  const snapshotOperation = useRef<object | null>(null);
  const [snapshotBusy, setSnapshotBusy] = useState(false);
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
  const [choice, setChoice] = useState<{
    project: string | null;
    linkId: string;
  } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null);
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
      : ((kind === "html" ? undefined : firstRetry) ?? delivery?.projectManagerLinkId ?? undefined);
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

  const storedThreadId = storedMark?.thread.id;
  const selectedTargetKey = JSON.stringify(sendTarget && [sendTarget.linkId, sendTarget.recipient]);
  const committedRendition = useRef<object | null>(null);
  useLayoutEffect(() => {
    committedRendition.current = {};
    return () => { committedRendition.current = null; };
  }, [shown?.number, shown?.hash, latest, selectedTargetKey, storedThreadId, api, port, sendDelivery?.send]);
  const retryDeliveryFor = useCallback((item: ReviewSnapshotItem): CommentDelivery | null => item.mark.thread.id === storedThreadId
    ? storedDelivery
    : item.mark.thread.project_id === (fileOwnerMode ? null : project) ? delivery : null,
  [storedThreadId, storedDelivery, fileOwnerMode, project, delivery]);
  const liveRetry = useRef<{ port: typeof port; deliveryFor: typeof retryDeliveryFor } | null>(null);
  useLayoutEffect(() => {
    liveRetry.current = { port, deliveryFor: retryDeliveryFor };
    return () => { liveRetry.current = null; };
  }, [port, retryDeliveryFor]);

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
  const snapshotRetries = kind === "html" ? reviewSnapshotRetryItems(file.marks).flatMap((item) => {
    const route = retryDeliveryFor(item);
    const retryTarget = route && resolveReviewSnapshotRetryTarget(route, item);
    return retryTarget ? [{ item, target: retryTarget }] : [];
  }) : [];
  const retrySavedSnapshot = async (item: ReviewSnapshotItem, original: CommentDeliveryTarget) => {
    const root = host.current;
    const route = liveRetry.current?.deliveryFor(item);
    if (!root || !route || !canDeliver(port) || snapshotOperation.current) return;
    const token = {};
    const expectedPath = canonical.current;
    snapshotOperation.current = token;
    setSnapshotBusy(true);
    setSnapshotStatus(null);
    const requireCurrent = () => {
      const live = liveRetry.current;
      const currentRoute = live?.deliveryFor(item);
      if (!root.isConnected || host.current !== root || canonical.current !== expectedPath ||
          snapshotOperation.current !== token || live?.port !== port || currentRoute?.send !== route.send ||
          !sameTarget(resolveReviewSnapshotRetryTarget(currentRoute, item), original)) {
        throw new Error("The saved send or its original recipient is no longer available.");
      }
    };
    try {
      requireCurrent();
      const result = await retryReviewSnapshot({
        path: expectedPath,
        items: [item],
        port,
        delivery: route,
        requireCurrent,
        resumePrepare: async (attach) => {
          if (historicalSnapshot) {
            throw new Error(latestVersionHint);
          }
          const version = shown.number;
          if (!attach) {
            return { sha256: null, version };
          }
          const stage = root.querySelector<HTMLElement>(".review-page-scroll");
          const page = stage?.querySelector<HTMLImageElement>(".review-sheet-html .review-page-source");
          if (!stage || !page?.complete || !page.naturalWidth) {
            throw new Error("Show the rendered HTML with its marked comments before sending.");
          }
          const { scrollLeft, scrollTop } = stage;
          const verifyMarkedViewport = () => {
            requireCurrent();
            if (!root.contains(stage) || !stage.contains(page)) {
              throw new Error("The HTML review or its recipient changed before sending. Try again.");
            }
            const current = reviewSnapshotViewport(stage, ".review-sheet-html");
            const pins = Array.from(stage.querySelectorAll<HTMLElement>("[data-review-pin]"));
            if (
              !current ||
              stage.scrollLeft !== scrollLeft ||
              stage.scrollTop !== scrollTop ||
              !pins.some(
                (pin) =>
                  pin.isConnected &&
                  pin.dataset.reviewPin === item.mark.thread.id &&
                  current.hasVisiblePin(pin),
              )
            ) {
              throw new Error("The visible HTML marks changed before capture. Try again.");
            }
            return current;
          };
          const image = await withReviewSnapshotOverlay(root, async () => {
            const { bounds } = verifyMarkedViewport();
            const captured = await captureReviewSnapshot(bounds);
            const after = verifyMarkedViewport().bounds;
            if (
              after.x !== bounds.x ||
              after.y !== bounds.y ||
              after.width !== bounds.width ||
              after.height !== bounds.height
            ) {
              throw new Error("The HTML review viewport changed during capture. Try again.");
            }
            return captured;
          });
          requireCurrent();
          const current = await api.open(path);
          requireCurrent();
          const newest = current.versions.at(-1);
          if (current.path !== expectedPath || newest?.number !== version || newest.hash !== shown.hash) {
            saved(current);
            throw new Error(latestVersionHint);
          }
          return { sha256: image.sha256, version };
        },
      });
      if (root.isConnected) {
        setSnapshotStatus({
          message: snapshotResultMessage(result, snapshotItems?.some(({ entry }) => !entry.recipients.length)),
        });
      }
    } catch (error) {
      if (root.isConnected) setSnapshotStatus({
        message: error instanceof Error ? error.message : "Could not retry the saved HTML send.", error: true,
      });
    } finally {
      if (snapshotOperation.current === token) snapshotOperation.current = null;
      if (root.isConnected) {
        setSnapshotBusy(false);
        await refresh();
      }
    }
  };
  const snapshotNoteIds = snapshotItems ? new Set(snapshotItems.map(({ mark }) => mark.thread.id)) : null;
  const historicalSnapshot = kind === "html" && shown.number !== latest;
  const latestVersionHint = "Switch to the latest HTML review version to send.";
  const htmlMentionTargets =
    kind === "html"
      ? (storedMark ? (storedRoute?.targets ?? []) : (delivery?.targets ?? []))
      : [];
  const htmlMentions =
    kind === "html"
      ? buildReviewMentionControl(
          htmlMentionTargets,
          storedMark
            ? (storedDelivery?.projectManagerLinkId ?? null)
            : (delivery?.projectManagerLinkId ?? null),
        )
      : null;
  const htmlMentionHint = kind === "html" ? REVIEW_MENTION_HINT : undefined;
  const sendHtmlMentionSnapshot = async (
    targetMark: ReviewMark,
    entry: ReviewMark["entries"][number],
    mentionTarget: CommentDeliveryTarget,
    mentionDelivery: CommentDelivery,
    directWithoutOwner: boolean,
    notice: string | null = null,
  ) => {
    if (!canDeliver(port)) {
      throw new Error("Agent delivery is unavailable");
    }
    if (snapshotOperation.current) {
      throw new Error("A marked send is already running.");
    }
    const root = host.current;
    const stage = root?.querySelector<HTMLElement>(".review-page-scroll");
    const page = stage?.querySelector<HTMLImageElement>(".review-sheet-html .review-page-source");
    if (!root || !stage || !page?.complete || !page.naturalWidth) {
      throw new Error("Show the rendered HTML with its marked comments before sending.");
    }
    const operation = {};
    const incarnation = committedRendition.current;
    const renditionPath = canonical.current;
    const version = shown.number;
    const { scrollLeft, scrollTop } = stage;
    snapshotOperation.current = operation;
    setSnapshotBusy(true);
    setSnapshotStatus(null);
    const requireCurrent = () => {
      if (
        !incarnation ||
        committedRendition.current !== incarnation ||
        snapshotOperation.current !== operation ||
        canonical.current !== renditionPath ||
        !root.isConnected ||
        !root.contains(stage) ||
        !stage.contains(page)
      ) {
        throw new Error("The HTML review or its recipient changed before sending. Try again.");
      }
    };
    const verifyMarkedViewport = () => {
      requireCurrent();
      const current = reviewSnapshotViewport(stage, ".review-sheet-html");
      const pins = Array.from(stage.querySelectorAll<HTMLElement>("[data-review-pin]"));
      if (
        !current ||
        stage.scrollLeft !== scrollLeft ||
        stage.scrollTop !== scrollTop ||
        !pins.some(
          (pin) =>
            pin.isConnected &&
            pin.dataset.reviewPin === targetMark.thread.id &&
            current.hasVisiblePin(pin),
        )
      ) {
        throw new Error("The visible HTML marks changed before capture. Try again.");
      }
      return current;
    };
    try {
      const audienceProof = new Map<string, ReviewMarkAudienceProof>();
      if (!mentionTarget.direct) {
        requireCurrent();
        const rows = await readReviewMarkRecipients(port, targetMark.thread.id);
        requireCurrent();
        if (storedMark && targetMark.thread.id === storedMark.thread.id) {
          const checked = storedReviewMarkRoute(
            storedMark,
            { rows },
            mentionDelivery,
            "saved-note",
            mentionTarget.linkId,
          );
          if (!sameTarget(checked.target, mentionTarget)) {
            throw new Error(checked.reason || "This note’s linked recipient changed. Nothing was sent.");
          }
        }
        audienceProof.set(targetMark.thread.id, reviewMarkAudienceProof(rows, mentionTarget));
      }
      const result = await sendReviewSnapshot({
        path: renditionPath,
        items: [{ mark: targetMark, entry }],
        port,
        delivery: mentionDelivery,
        target: mentionTarget,
        requireCurrent,
        audienceProof,
        directWithoutOwner,
        mentionTriggered: true,
        prepare: async (attach) => {
          const image = attach
            ? await withReviewSnapshotOverlay(root, async () => {
                const { bounds } = verifyMarkedViewport();
                const captured = await captureReviewSnapshot(bounds);
                const after = verifyMarkedViewport().bounds;
                if (
                  after.x !== bounds.x ||
                  after.y !== bounds.y ||
                  after.width !== bounds.width ||
                  after.height !== bounds.height
                ) {
                  throw new Error("The HTML review viewport changed during capture. Try again.");
                }
                return captured;
              })
            : null;
          requireCurrent();
          const current = await api.open(path);
          requireCurrent();
          const newest = current.versions.at(-1);
          if (current.path !== renditionPath || newest?.number !== version || newest.hash !== shown.hash) {
            saved(current);
            throw new Error(latestVersionHint);
          }
          for (const [threadId, original] of audienceProof) {
            const currentAudience = reviewMarkAudienceProof(
              await readReviewMarkRecipients(port, threadId),
              mentionTarget,
            );
            requireCurrent();
            if (!sameAudience(original, currentAudience)) {
              throw new Error("This note’s recipient changed before sending. Nothing was sent.");
            }
          }
          return { sha256: image?.sha256 ?? null, version };
        },
        prepareEntry: async () => {
          requireCurrent();
          return entry;
        },
      });
      if (root.isConnected) {
        setSnapshotStatus({ message: [snapshotResultMessage(result), notice].filter(Boolean).join(" ") });
      }
    } catch (error) {
      if (root.isConnected) {
        setSnapshotStatus({
          message: error instanceof Error ? error.message : "Could not send the marked HTML screenshot.",
          error: true,
        });
      }
    } finally {
      if (snapshotOperation.current === operation) {
        snapshotOperation.current = null;
        if (host.current?.isConnected) setSnapshotBusy(false);
      }
      if (host.current?.isConnected) await refresh();
    }
  };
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
        operator?.name,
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
  else if (snapshotBusy) sendUnavailable = "Sending notes…";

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
      {snapshotStatus ? (
        <p className="review-host-status" role={snapshotStatus.error ? "alert" : "status"}>{snapshotStatus.message}</p>
      ) : null}
      {snapshotRetries.length > 0 ? (
        <div className="review-host-status">
          {snapshotRetries.map(({ item, target: original }) => (
            <Button key={item.entry.id} type="button" size="xs" variant="outline"
              disabled={snapshotBusy || !canDeliver(port)}
              onClick={() => void retrySavedSnapshot(item, original)}>
              Retry saved send to {original.label}
              {snapshotRetries.length > 1 ? ` · Note ${item.mark.number}` : null}
            </Button>
          ))}
        </div>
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
        screenshotOption={kind === "html"}
        mentions={htmlMentions}
        mentionHint={htmlMentionHint}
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
          if (kind === "html" && !historicalSnapshot) {
            const mentionTargets = delivery?.targets ?? [];
            const mentioned = resolveReviewMentionTarget(body, mentionTargets);
            const createdMark = next.marks.find((m) => m.thread.id === next.created_thread_id);
            const exactEntryId =
              createdMark?.entries.find((e) => e.number === 1)?.id ??
              createdMark?.entries[0]?.id ??
              null;
            if (mentioned && delivery && canDeliver(port) && createdMark && exactEntryId) {
              try {
                const entry = await api.sendEntry(path, createdMark.thread.id, shown.number, exactEntryId);
                if (entry.id !== exactEntryId) {
                  throw new Error("A concurrent comment changed this thread before sending.");
                }
                await sendHtmlMentionSnapshot(
                  createdMark,
                  entry,
                  mentioned,
                  delivery,
                  Boolean(fileOwnerMode && mentioned.direct),
                  unsentReviewMentionsNotice(body, mentionTargets),
                );
              } catch (error) {
                if (host.current?.isConnected) {
                  setSnapshotStatus({
                    message: error instanceof Error ? error.message : "Could not send the marked HTML screenshot.",
                    error: true,
                  });
                }
              }
            }
          }
          return next.created_thread_id;
        }}
        onReply={async (id, body) => {
          const existing = markFor(id);
          if (existing.thread.state === "closed")
            await port.reopenThread(id);
          try {
            const appended = await port.appendComment(id, body);
            if (kind === "html" && !historicalSnapshot) {
              const isStoredProject = Boolean(fileOwnerMode && existing.thread.project_id !== null);
              const mentionTargets = isStoredProject
                ? (storedMark?.thread.id === id ? (storedRoute?.targets ?? []) : [])
                : (delivery?.targets ?? []);
              const mentionDelivery = isStoredProject ? storedDelivery : delivery;
              const mentioned = resolveReviewMentionTarget(body, mentionTargets);
              if (mentioned && mentionDelivery && canDeliver(port)) {
                try {
                  const exactEntryId = appended?.id ?? null;
                  if (!exactEntryId) {
                    throw new Error("Saved reply has no comment entry ID.");
                  }
                  const latestFile = await api.open(path);
                  saved(latestFile);
                  const freshMark = latestFile.marks.find((m) => m.thread.id === id) ?? existing;
                  const entry = await api.sendEntry(path, id, shown.number, exactEntryId);
                  if (entry.id !== exactEntryId) {
                    throw new Error("A concurrent comment changed this thread before sending.");
                  }
                  await sendHtmlMentionSnapshot(
                    freshMark,
                    entry,
                    mentioned,
                    mentionDelivery,
                    Boolean(fileOwnerMode && !isStoredProject && mentioned.direct),
                    unsentReviewMentionsNotice(body, mentionTargets),
                  );
                } catch (error) {
                  if (host.current?.isConnected) {
                    setSnapshotStatus({
                      message: error instanceof Error ? error.message : "Could not send the marked HTML screenshot.",
                      error: true,
                    });
                  }
                }
              }
            }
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
        onSend={async (ids, sendOptions) => {
          if (historicalSnapshot) throw new Error(latestVersionHint);
          if (!sendDelivery || !canDeliver(port))
            throw new Error("Agent delivery is unavailable");
          if (!sendTarget) {
            setPickerOpen(true);
            return;
          }
          setPickerOpen(false);
          for (const id of ids) {
            if (!noteCanSend(markFor(id))) throw new Error("This note has a different recipient.");
          }
          let proof: ReviewMarkAudienceProof | undefined;
          if (storedMark && !snapshotItems) {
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
          const operation = snapshotItems ? {} : null;
          const incarnation = committedRendition.current;
          if (operation) {
            if (snapshotOperation.current) throw new Error("A marked send is already running.");
            snapshotOperation.current = operation;
            setSnapshotBusy(true);
            setSnapshotStatus(null);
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
                if (!incarnation || committedRendition.current !== incarnation ||
                    snapshotOperation.current !== operation || canonical.current !== renditionPath ||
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
              const audienceProof = new Map<string, ReviewMarkAudienceProof>();
              if (!sendTarget.direct) {
                for (const { mark } of items) {
                  requireCurrent();
                  const rows = await readReviewMarkRecipients(port, mark.thread.id);
                  requireCurrent();
                  if (storedMark) {
                    const checked = storedReviewMarkRoute(storedMark, { rows }, sendDelivery, "saved-note", sendTarget.linkId);
                    if (!sameTarget(checked.target, sendTarget)) {
                      throw new Error(checked.reason || "This note’s linked recipient changed. Nothing was sent.");
                    }
                  }
                  audienceProof.set(mark.thread.id, reviewMarkAudienceProof(rows, sendTarget));
                }
              }
              const result = await sendReviewSnapshot({
                path: renditionPath, items, port, delivery: sendDelivery, target: sendTarget,
                requireCurrent, audienceProof, includeScreenshot: Boolean(sendOptions?.includeScreenshot),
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
                  for (const [threadId, original] of audienceProof) {
                    const currentAudience = reviewMarkAudienceProof(await readReviewMarkRecipients(port, threadId), sendTarget);
                    requireCurrent();
                    if (!sameAudience(original, currentAudience)) {
                      throw new Error("This note’s recipient changed before sending. Nothing was sent.");
                    }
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
                setSnapshotStatus({ message: snapshotResultMessage(result) });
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
            if (operation && snapshotOperation.current === operation) {
              snapshotOperation.current = null;
              if (host.current?.isConnected) setSnapshotBusy(false);
            }
            if (host.current?.isConnected) await refresh();
          }
        }}
      />
    </div>
  );
}
