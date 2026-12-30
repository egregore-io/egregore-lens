import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MutableRefObject,
} from "react";
import { Check, MessageSquare, Minus, Plus, Type } from "lucide-react";
import { ReviewAvatar, ReviewButton } from "./ReviewControls";
import {
  ReviewFileDraftContext,
  ReviewNoteDraftContext,
  type ReviewNoteDraft,
  type ReviewNoteLeft,
  type ReviewTextDraft,
} from "./reviewDraftContext";
import { ReviewNoteCard } from "./ReviewNoteCard";
import { withMentionOwner } from "@/ui/features/comments/CommentMentions";
import { sayUnseen } from "@/ui/features/comments/unseenResult";
import { Identicon } from "@/ui/design/primitives";
import { useWholeScreenRightControls, WholeScreenRightTab } from "@/ui/workbench/wholeScreen";
import { reviewSentToAll } from "./reviewMentions";
import { ReviewSendIsland, useReviewSendIsland } from "./ReviewSendIsland";
import { reviewSendReportLines } from "./sendReviewNote";
import {
  isNoteVisibleInRail,
  ReviewNotesRail,
  useNotesPlacement,
  type ReviewStatusFilter,
} from "./ReviewNotesRail";
import type {
  ReviewAnchor,
  ReviewCanvasRenderProps,
  ReviewLayerProps,
  ReviewNote,
  ReviewSendRoute,
  ReviewTextEdit,
} from "./reviewTypes";
import "./ReviewLayer.css";

let nextDraftToken = 1;

/** What was being written, for a layer that is shown anew: the one new note has its words again, whatever number it had. */
function openedAgain(saved: ReviewNoteDraft | null, serial = 1) {
  const composerTexts: Record<string, string> = {};
  for (const [key, text] of Object.entries(saved?.composerTexts ?? {})) {
    composerTexts[key.startsWith("draft-") ? "draft-" + serial : key] = text;
  }
  return { draft: saved?.draft ? { ...saved.draft, serial } : null, composerTexts, left: leftAgain(saved) };
}

/** A begun note that was left, with the number of its draft, so that a save on its way can find it. */
type Left = ReviewNoteLeft & { readonly serial: number };
/** Numbers below zero: no draft of this layer has one. */
const leftAgain = (saved: ReviewNoteDraft | null): readonly Left[] =>
  (saved?.left ?? []).map(({ anchor, words, version }, index) => ({
    anchor,
    words,
    ...(version === undefined ? {} : { version }),
    serial: -1 - index,
  }));
const leftToKeep = (left: readonly Left[]) =>
  left.length
    ? {
        left: left.map(({ anchor, words, version }) => ({
          anchor,
          words,
          ...(version === undefined ? {} : { version }),
        })),
      }
    : {};

export function ReviewLayer(
  props: ReviewLayerProps & {
    sendVisibleSnapshot?: boolean;
    parkDraftRef?: MutableRefObject<(() => void) | null>;
  },
) {
  const { fileName, notes, versions, version, onVersionChange } = props;
  const latest = versions.at(-1)?.number ?? version;
  const root = useRef<HTMLDivElement>(null);
  const draftStore = useContext(ReviewFileDraftContext);
  const versionRef = useRef(version);
  versionRef.current = version;
  const [localTool, setLocalTool] = useState<"note" | "edit">("note");
  const tool = props.tool ?? localTool;
  const [localZoom, setLocalZoom] = useState(1);
  const zoom = props.zoom ?? localZoom;
  const updateZoom = (next: number) => {
    setLocalZoom(next);
    props.onZoomChange?.(next);
  };
  const floatingNotes = props.notesLayout === "floating";
  const rightControls = useWholeScreenRightControls();
  const drawerHostedNotes = Boolean(props.notesInWholeScreenDrawer);
  const showNotes = drawerHostedNotes ? rightControls.open : floatingNotes ? Boolean(props.notesOpen) : true;
  const placement = useNotesPlacement(props.mockupDock === "desktop", props.notesOperator);
  const dock = placement.floating ? undefined : props.mockupDock;
  const [missing, setMissing] = useState<{ version: number; ids: Set<string> }>();
  const [draftMissing, setDraftMissing] = useState(false);
  const onMissingNotes = useCallback((ids: string[]) => {
    setMissing((previous) =>
      previous?.version === version && previous.ids.size === ids.length &&
      ids.every((noteId) => previous.ids.has(noteId))
        ? previous
        : { version, ids: new Set(ids) },
    );
  }, [version]);
  const panelOwnsCard = Boolean(props.hideFloatingCardWhenNotesOpen && showNotes);
  const panelOwnsCardRef = useRef(panelOwnsCard);
  panelOwnsCardRef.current = panelOwnsCard;
  const [pages, setPages] = useState(1);
  const [statusFilter, setStatusFilter] = useState<ReviewStatusFilter>("Open");
  const [authorFilter, setAuthorFilter] = useState<string | null>(null);
  const [id, setId] = useState<string | null>(null);
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = id;
  const [minimized, setMinimized] = useState(false);
  const [handoffMinimizedPinFocus, setHandoffMinimizedPinFocus] =
    useState(false);
  const minimizedRef = useRef(minimized);
  minimizedRef.current = minimized;
  const noteDraftStore = useContext(ReviewNoteDraftContext);
  const [begun] = useState(() => openedAgain(noteDraftStore?.get() ?? null));
  const [draft, setDraft] = useState<{
    anchor: ReviewAnchor;
    version: number;
    serial: number;
  } | null>(begun.draft);
  const [composerTexts, setComposerTexts] = useState<Record<string, string>>(begun.composerTexts);
  const [left, setLeft] = useState<readonly Left[]>(begun.left);
  useEffect(() => {
    if (!noteDraftStore) return;
    const hasText = Object.keys(composerTexts).length > 0;
    noteDraftStore.set(draft || hasText || left.length
      ? { draft: draft ? { anchor: draft.anchor, version: draft.version } : null, composerTexts, ...leftToKeep(left) }
      : null);
  }, [noteDraftStore, draft, composerTexts, left]);
  const setComposerText = useCallback((cardKey: string, next: string) => {
    setComposerTexts((prev) => {
      if (!next) {
        if (!(cardKey in prev)) return prev;
        const copy = { ...prev };
        delete copy[cardKey];
        return copy;
      }
      if (prev[cardKey] === next) return prev;
      return { ...prev, [cardKey]: next };
    });
  }, []);
  /** A reply stays with its note. Only a note that is not saved yet has no place of its own to stay in. */
  const dropDraftText = useCallback(() => setComposerTexts((prev) =>
    Object.fromEntries(Object.entries(prev).filter(([key]) => !key.startsWith("draft-")))), []);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const activeDraftSerialRef = useRef<number | null>(null);
  activeDraftSerialRef.current = draft?.serial ?? null;
  const written = useRef({ draft, composerTexts });
  written.current = { draft, composerTexts };
  /** A new note that is left with words in it is not saved. It waits above the page, for as long as it takes. */
  const leaveDraft = useCallback(() => {
    const { draft, composerTexts } = written.current;
    dropDraftText();
    const words = draft ? composerTexts["draft-" + draft.serial] : undefined;
    if (!draft || !words?.trim()) return;
    const { anchor, version: draftVersion, serial } = draft;
    setLeft((prev) => [
      ...prev.filter((one) => one.serial !== serial),
      { anchor, words, version: draftVersion, serial },
    ]);
  }, [dropDraftText]);
  const goOnWriting = (one: Left) => {
    leaveDraft();
    setLeft((prev) => prev.filter(({ serial }) => serial !== one.serial));
    const next = ++serial.current;
    setReplyVersion(null);
    setId(null);
    setError("");
    setDraftMissing(false);
    setComposerText("draft-" + next, one.words);
    setDraft({ anchor: one.anchor, version: one.version ?? versionRef.current, serial: next });
    setMinimized(false);
    setLocalTool("note");
    props.onToolChange?.("note");
  };
  const serial = useRef(draft?.serial ?? 0);
  useEffect(() => {
    if (begun.draft) {
      setLocalTool("note");
      props.onToolChange?.("note");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => noteDraftStore?.onRestored?.((restored) => {
    const next = openedAgain(restored, serial.current + 1);
    if (next.draft) serial.current = next.draft.serial;
    setComposerTexts(next.composerTexts);
    setDraft(next.draft);
    setDraftMissing(false);
    setLeft(next.left);
    if (next.draft) {
      setId(null);
      setLocalTool("note");
      props.onToolChange?.("note");
    }
  }), [noteDraftStore]);
  const [jumpTo, setJumpTo] = useState<ReviewCanvasRenderProps["jumpTo"]>(null);
  const [textDraft, setTextDraft] = useState<ReviewTextDraft>(() => {
    const saved = draftStore?.get();
    return saved?.edits.length
      ? saved
      : { token: 0, baseVersion: version, edits: [] };
  });
  const textDraftRef = useRef(textDraft);
  textDraftRef.current = textDraft;
  const edits = textDraft.edits;
  const editBase = textDraft.baseVersion;
  useEffect(() => {
    if (!draftStore) return;
    return draftStore.subscribe(() => {
      const stored = draftStore.get();
      if (!stored) {
        if (textDraftRef.current.edits.length) {
          const empty: ReviewTextDraft = {
            token: 0,
            baseVersion: versionRef.current,
            edits: [],
          };
          textDraftRef.current = empty;
          setTextDraft(empty);
        }
      } else if (stored.token !== textDraftRef.current.token) {
        textDraftRef.current = stored;
        setTextDraft(stored);
      }
    });
  }, [draftStore]);
  const applyTextDraft = useCallback(
    (next: ReviewTextDraft) => {
      textDraftRef.current = next;
      setTextDraft(next);
      draftStore?.set(next.edits.length ? next : null);
    },
    [draftStore],
  );
  const [textEditingVersion, setTextEditingVersion] = useState<number | null>(
    null,
  );
  const [replyVersion, setReplyVersion] = useState<number | null>(null);
  const pinned =
    draft?.version ??
    replyVersion ??
    textEditingVersion ??
    (edits.length ? editBase : null);
  useEffect(() => {
    props.onEditingVersion?.(pinned);
  }, [pinned, props.onEditingVersion]);
  const handleTextEditActive = useCallback((editingActive: boolean) => {
    setTextEditingVersion((prev) =>
      editingActive ? (prev ?? versionRef.current) : null,
    );
  }, []);
  const [error, setError] = useState("");
  const prevControlledTool = useRef(tool);
  useEffect(() => {
    if (prevControlledTool.current !== tool && tool === "edit") {
      leaveDraft();
      setReplyVersion(null);
      setDraft(null);
      setId(null);
      setMinimized(false);
      setHandoffMinimizedPinFocus(false);
      setError("");
    }
    prevControlledTool.current = tool;
  }, [tool]);
  const prevShownVersion = useRef(version);
  useEffect(() => {
    if (prevShownVersion.current !== version) {
      setMissing(undefined);
      // Keep any started draft open where it was when a new version arrives;
      // explicit user version switches go through changeVersion() -> close().
      if (!activeDraftSerialRef.current) {
        setDraftMissing(false);
        setJumpTo(null);
      }
      if (activeIdRef.current && !notes.some((note) => note.id === activeIdRef.current && note.version <= version)) {
        setReplyVersion(null);
        setId(null);
        setMinimized(false);
        setHandoffMinimizedPinFocus(false);
      }
    }
    prevShownVersion.current = version;
  }, [version, notes]);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  // slice 1 / the Send island's sending phase and the last send's report.
  const island = useReviewSendIsland();
  const visible = notes.filter((note) => note.version <= version);
  const visibleAuthors = [
    ...new Set(visible.map((n) => n.entries[0]?.author).filter(Boolean)),
  ];
  const resetRailFiltersIfHidden = (noteId: string) => {
    if (!panelOwnsCard) return;
    const target = visible.find((n) => n.id === noteId);
    if (
      target &&
      !isNoteVisibleInRail(target, statusFilter, authorFilter, visibleAuthors)
    ) {
      setStatusFilter("All");
      setAuthorFilter(null);
    }
  };
  const openRequestSerial = props.openNoteRequest?.serial;
  useEffect(() => {
    const request = props.openNoteRequest;
    if (!request || !notes.some((n) => n.id === request.id)) return;
    resetRailFiltersIfHidden(request.id);
    open(request.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequestSerial, notes.length]);

  const active = visible.find((note) => note.id === id);
  const activeNoteId = active?.id ?? null;
  const { onActiveNoteChange } = props;
  useLayoutEffect(() => {
    onActiveNoteChange?.(activeNoteId);
  }, [activeNoteId, onActiveNoteChange]);
  const prevPanelOwnsCardRef = useRef(panelOwnsCard);
  useLayoutEffect(() => {
    const wasPanelOwnsCard = prevPanelOwnsCardRef.current;
    prevPanelOwnsCardRef.current = panelOwnsCard;
    // Closing the dock must not put the selected thread back over the mock-up.
    // Keep the existing floating-card handoff only for unsaved drafts.
    if (dock && wasPanelOwnsCard && !panelOwnsCard && active && !composerTexts[active.id]) {
      setId(null);
      setJumpTo(null);
    }
    if (
      !wasPanelOwnsCard &&
      panelOwnsCard &&
      active &&
      !isNoteVisibleInRail(active, statusFilter, authorFilter, visibleAuthors)
    ) {
      setStatusFilter("All");
      setAuthorFilter(null);
    }
  }, [panelOwnsCard, active, statusFilter, authorFilter, visibleAuthors, dock, composerTexts]);
  const ready = visible.filter(
    (note) =>
      !note.resolved &&
      note.state === "ready" &&
      (note.addressedVersion ?? Infinity) <= version,
  );
  const readyVersion = Math.max(...ready.map((note) => note.addressedVersion!));
  const readyBy = versions.find((v) => v.number === readyVersion)?.author;
  const working = visible.filter(
    (note) => !note.resolved && note.state === "working",
  );
  const sentToAll = reviewSentToAll(working, props.recipientLabel);
  const agent =
    working.find((note) => note.agent)?.agent ||
    props.recipientLabel ||
    "The agent";
  const sendable = visible.filter(
    (note) =>
      !note.resolved &&
      (props.sendVisibleSnapshot
        ? note.sendable === true
        : note.state === "unsent" && note.sendable !== false),
  );
  const blockSend =
    props.deliveryDisabledReason ||
    (edits.length || (props.sendVisibleSnapshot && textEditingVersion !== null)
      ? "Save your text edits first"
      : undefined);
  const sendableIds = new Set(sendable.map((note) => note.id));
  const islandRoutes = (props.sendRoutes ?? [])
    .map((route) => ({ ...route, noteIds: route.noteIds.filter((noteId) => sendableIds.has(noteId)) }))
    .filter((route) => route.noteIds.length > 0);

  const waiting = sendable.reduce((count, note) => count + (note.unsent?.length ?? 1), 0);

  function sendWaiting() {
    if (inFlight.current || blockSend || !sendable.length) return;
    void perform(() => sendNotes(sendable.map((note) => note.id), waiting, islandRoutes));
  }

  async function sendNotes(ids: string[], count: number, routes: ReviewSendRoute[]) {
    const ticket = island.begin(count, routes);
    let report;
    try {
      report = await props.onSend(ids);
    } catch (reason) {
      island.fail(ticket);
      throw reason;
    }
    island.done(ticket, count, report ?? null);
    return report;
  }

  /** Sends the comments of one note that wait, and then resolves it when all of them were taken. */
  async function sendAndResolve(note: ReviewNote) {
    const report = await sendNotes([note.id], note.unsent?.length ?? 1, []);
    if (report?.untaken?.length) throw new Error(reviewSendReportLines(report).problems.join(" "));
    await props.onResolve(note.id, true);
  }

  async function perform(action: () => Promise<unknown>): Promise<boolean> {
    if (inFlight.current) return false;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await action();
      return result !== false;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      if (!mounted.current) sayUnseen(`Not done in the notes on ${props.fileName}. ${message}`);
      return false;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  const parkDraftRef = props.parkDraftRef;
  useEffect(() => {
    if (!parkDraftRef) return;
    parkDraftRef.current = () => {
      leaveDraft();
      setReplyVersion(null);
      setDraft(null);
      setDraftMissing(false);
      setId(null);
      setMinimized(false);
      setHandoffMinimizedPinFocus(false);
      setError("");
    };
    return () => {
      parkDraftRef.current = null;
    };
  }, [parkDraftRef, leaveDraft]);
  function close(restoreFocus = false) {
    leaveDraft();
    setReplyVersion(null);
    setDraft(null);
    setId(null);
    setMinimized(false);
    setHandoffMinimizedPinFocus(false);
    setError("");
    if (restoreFocus)
      requestAnimationFrame(() => {
        const pin = Array.from(
          root.current?.querySelectorAll<HTMLElement>("[data-review-pin]") ??
            [],
        ).find((el) => el.dataset.reviewPin === id);
        (
          pin ?? root.current?.querySelector<HTMLElement>('[aria-label="Note"]')
        )?.focus({ preventScroll: true });
      });
  }

  function open(noteId: string, jump = false) {
    if (drawerHostedNotes) rightControls.openTab("notes");
    else if (dock && !showNotes) props.onNotesOpenChange?.(true);
    if (noteId !== id) {
      setReplyVersion(null);
      leaveDraft();
    }
    setDraft(null);
    setError("");
    setId(noteId);
    setMinimized(false);
    setHandoffMinimizedPinFocus(false);
    if (jump || props.mockupDock) setJumpTo({ id: noteId, serial: ++serial.current });
  }

  function chooseTool(next: "note" | "edit") {
    if (props.sendVisibleSnapshot && busy) return;
    if (next === "edit" && props.kind === "image") return;
    if (next === "edit") {
      close();
      if (version !== latest) onVersionChange(latest);
    }
    setLocalTool(next);
    props.onToolChange?.(next);
  }

  function shortcut(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    if (
      event.nativeEvent.isComposing ||
      event.defaultPrevented ||
      target.isContentEditable
    )
      return;
    if (event.key === "Escape") {
      if (active || draft) close(true);
      else if (tool === "edit") {
        setLocalTool("note");
        props.onToolChange?.("note");
      } else if (floatingNotes && props.notesOpen) {
        props.onNotesOpenChange?.(false);
      } else return;
    } else {
      if (
        target.closest(
          "input,textarea,select,[contenteditable=true],[contenteditable=plaintext-only]",
        ) ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey
      )
        return;
      if (event.key.toLowerCase() === "e") chooseTool("edit");
      else if (event.key.toLowerCase() === "n") chooseTool("note");
      else return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  function changeVersion(number: number) {
    if (props.sendVisibleSnapshot && busy) return;
    if (number === version) return;
    close();
    setJumpTo(null);
    if (tool === "edit") {
      setLocalTool("note");
      props.onToolChange?.("note");
    }
    onVersionChange(number);
  }

  function changeText(edit: ReviewTextEdit, baseVersion?: number) {
    if (busy || props.kind === "image") return;
    const targetVersion = baseVersion ?? version;
    if (baseVersion === undefined && version !== latest) return;
    const current = textDraftRef.current;
    const base = current.edits.length ? current.baseVersion : targetVersion;
    if (base !== targetVersion) return;
    const before =
      current.edits.find((old) => old.key === edit.key)?.before ?? edit.before;
    const rest = current.edits.filter((old) => old.key !== edit.key);
    const nextEdits =
      before === edit.after ? rest : [...rest, { ...edit, before }];
    applyTextDraft({
      token: nextEdits.length ? ++nextDraftToken : 0,
      baseVersion: base,
      edits: nextEdits,
    });
  }

  /** The words are saved. When the person has left meanwhile, what is kept for coming back forgets them too. */
  function settle(cardKey: string) {
    setComposerText(cardKey, "");
    const kept = mounted.current ? null : noteDraftStore?.get();
    if (!kept) return;
    const { [cardKey]: _saved, ...composerTexts } = kept.composerTexts;
    const draft = cardKey.startsWith("draft-") ? null : kept.draft;
    noteDraftStore!.set(draft || kept.left?.length || Object.keys(composerTexts).length
      ? { draft, composerTexts, ...(kept.left?.length ? { left: kept.left } : {}) } : null);
  }

  const activeCardKey = draft ? "draft-" + draft.serial : active ? active.id : null;
  const card =
    active || draft ? (
      <ReviewNoteCard
        key={activeCardKey!}
        note={active ?? null}
        number={
          active?.number ?? Math.max(0, ...notes.map((n) => n.number)) + 1
        }
        showPage={pages > 1 || (active != null && active.anchor.page > pages)}
        missingPageVersion={
          active != null && pages > 0 && active.anchor.page > pages
            ? version
            : undefined
        }
        ready={!!active && ready.includes(active)}
        workingAgent={
          active && working.includes(active)
            ? active.agent || props.recipientLabel || "the agent"
            : undefined
        }
        onReplyDraft={(dirty) => setReplyVersion(dirty ? version : null)}
        busy={busy}
        inline={panelOwnsCard}
        focusThread={props.mockupDock === "phone" && !!active}
        minimized={panelOwnsCard ? false : minimized}
        value={activeCardKey ? (composerTexts[activeCardKey] ?? "") : ""}
        onValueChange={(next) => {
          if (activeCardKey) setComposerText(activeCardKey, next);
        }}
        // the owner's chip trails in the box while the text names nobody.
        mentions={withMentionOwner(props.mentions, props.recipientLabel)}
        mentionHint={props.mentionHint}
        autoFocusMinimizedPin={handoffMinimizedPinFocus}
        onAutoFocusMinimizedPinHandled={() => setHandoffMinimizedPinFocus(false)}
        onMinimize={
          panelOwnsCard
            ? undefined
            : () => {
                setHandoffMinimizedPinFocus(false);
                setMinimized(true);
              }
        }
        onRestore={() => {
          setHandoffMinimizedPinFocus(false);
          setMinimized(false);
        }}
        onClose={() => close(!panelOwnsCard)}
        onDelete={() => {
          if (!active) {
            // Thrown away on purpose: nothing of it waits.
            dropDraftText();
            written.current = { ...written.current, draft: null };
            close(!panelOwnsCard);
          }
          else
            void perform(async () => {
              await props.onDelete(active.id);
              close(!panelOwnsCard);
            });
        }}
        onResolve={() => {
          if (active)
            void perform(() => props.onResolve(active.id, !active.resolved));
        }}
        sendBlocked={blockSend}
        onSendAndResolve={() => {
          if (active) void perform(() => sendAndResolve(active));
        }}
        onKeep={() => {
          if (active) void perform(() => props.onKeep(active.id));
        }}
        onSendAgain={props.onSendAgain && (() => {
          if (active) void perform(async () => props.onSendAgain?.(active.id));
        })}
        draftPlace={props.draftPlace ?? fileName}
        onSubmit={(body, _options, files) =>
          perform(async () => {
            // slice 1: Save stores the note and never sends it; the Send island sends.
            if (draft) {
              const submittingSerial = draft.serial;
              const submittingKey = "draft-" + submittingSerial;
              const createdId = await props.onCreateNote(draft.anchor, body, files);
              settle(submittingKey);
              setLeft((prev) => prev.filter((one) => one.serial !== submittingSerial));
              if (activeDraftSerialRef.current !== submittingSerial) {
                return false;
              }
              const livePanelOwnsCard = panelOwnsCardRef.current;
              const liveMinimized = minimizedRef.current;
              const nextMinimized = !livePanelOwnsCard && liveMinimized;
              if (nextMinimized) {
                const activeEl = document.activeElement as HTMLElement | null;
                const draftPinHadFocus = Boolean(
                  activeEl &&
                    root.current?.contains(activeEl) &&
                    activeEl.dataset.reviewMinimizedPin === "draft",
                );
                setHandoffMinimizedPinFocus(draftPinHadFocus);
              } else {
                setHandoffMinimizedPinFocus(false);
              }
              setReplyVersion(null);
              setDraft(null);
              setDraftMissing(false);
              setError("");
              setId(createdId);
              setMinimized(nextMinimized);
              return true;
            }
            if (active) {
              const submittingNoteId = active.id;
              await props.onReply(submittingNoteId, body, files);
              settle(submittingNoteId);
              if (activeIdRef.current !== submittingNoteId) return false;
              setReplyVersion(null);
              return true;
            }
            return false;
          })
        }
      />
    ) : null;

  const notesRail = (
    <ReviewNotesRail
      notes={visible}
      missingIds={missing?.version === version ? missing.ids : undefined}
      activeId={active?.id ?? null}
      pages={pages}
      version={version}
      statusFilter={statusFilter}
      onStatusFilterChange={setStatusFilter}
      authorFilter={authorFilter}
      onAuthorFilterChange={setAuthorFilter}
      onJump={(noteId) => open(noteId, true)}
      onToggleActive={panelOwnsCard ? () => close(false) : undefined}
      inlineDraft={panelOwnsCard && draft ? card : null}
      inlineThread={panelOwnsCard && active ? card : null}
      mentions={props.mentions}
      mentionHint={props.mentionHint}
      recipientLabel={props.recipientLabel}
      onClose={floatingNotes ? () => props.onNotesOpenChange?.(false) : undefined}
      placement={placement}
    />
  );

  return (
    <div
      className="review-layer"
      data-notes-layout={floatingNotes ? "floating" : "rail"}
      data-mockup-dock={showNotes ? dock : undefined}
      ref={root}
      onKeyDown={shortcut}
    >
      <section className="review-viewer" aria-label={"Review " + fileName}>
        {props.renderTools ? props.renderTools({
          kind: props.kind, tool: props.toolInactive ? null : tool, choose: chooseTool,
          zoom, zoomTo: updateZoom, versions, version, show: changeVersion,
          busy: Boolean(props.sendVisibleSnapshot && busy),
        }) : !props.hideToolbar && (
          <header className="review-toolbar" aria-label="Review tools">
            <span className="review-filename" title={fileName}>
              {fileName}
            </span>
            {pages > 1 && (
              <span className="review-pages-count">{pages} pages</span>
            )}
            <span className="review-divider" />
            <ReviewButton
              label="Note"
              title={
                props.kind === "image"
                  ? "Drag a region (N)"
                  : "Point at text or drag a region (N)"
              }
              icon={MessageSquare}
              aria-pressed={!props.toolInactive && tool === "note"}
              onClick={() => chooseTool("note")}
            />
            <ReviewButton
              label="Edit text"
              title={
                props.kind === "image"
                  ? "No text to edit in an image"
                  : "Edit text on the page (E)"
              }
              icon={Type}
              disabled={props.kind === "image"}
              aria-pressed={!props.toolInactive && tool === "edit"}
              onClick={() => chooseTool("edit")}
            />
            <span className="review-spacer" />
            <ReviewButton
              label="Zoom out"
              icon={Minus}
              disabled={zoom <= 0.6 || Boolean(props.sendVisibleSnapshot && busy)}
              onClick={() =>
                updateZoom(Math.max(0.6, Math.round((zoom - 0.2) * 10) / 10))
              }
            />
            <span className="review-zoom">{Math.round(zoom * 100)}%</span>
            <ReviewButton
              label="Zoom in"
              icon={Plus}
              disabled={zoom >= 1.6 || Boolean(props.sendVisibleSnapshot && busy)}
              onClick={() =>
                updateZoom(Math.min(1.6, Math.round((zoom + 0.2) * 10) / 10))
              }
            />
            {versions.length > 1 && (
              <>
                <span className="review-divider" />
                <div
                  className="review-segments"
                  role="group"
                  aria-label="Version"
                >
                  {versions.map((v) => (
                    <button
                      type="button"
                      key={v.number}
                      aria-pressed={version === v.number}
                      disabled={Boolean(props.sendVisibleSnapshot && busy)}
                      title={v.number === 1 ? "The original" : "By " + v.author}
                      onClick={() => changeVersion(v.number)}
                    >
                      v{v.number}
                    </button>
                  ))}
                </div>
              </>
            )}
          </header>
        )}
        {error && (
          <div className="review-error" role="alert">
            {error}
          </div>
        )}
        {edits.length > 0 && version === editBase ? (
          <div className="review-bar">
            <Type size={14} />
            <span>
              {edits.length} text {edits.length === 1 ? "edit" : "edits"}{" "}
              {editBase === latest ? "not saved" : "from v" + editBase}
            </span>
            <span className="review-spacer" />
            <button
              type="button"
              className="review-action"
              disabled={busy}
              onClick={() =>
                applyTextDraft({ token: 0, baseVersion: version, edits: [] })
              }
            >
              Discard
            </button>
            <button
              type="button"
              className="review-action is-primary"
              disabled={busy || editBase !== latest}
              onClick={() => {
                const submitted = textDraftRef.current;
                const owner = draftStore;
                void perform(async () => {
                  await props.onSaveEdits(submitted.edits);
                  if (owner) {
                    owner.settle(submitted.token);
                  } else if (textDraftRef.current.token === submitted.token) {
                    applyTextDraft({
                      token: 0,
                      baseVersion: versionRef.current,
                      edits: [],
                    });
                  }
                  setLocalTool("note");
                  props.onToolChange?.("note");
                });
              }}
            >
              Save as v{latest + 1}
            </button>
          </div>
        ) : working.length > 0 ? (
          <div className="review-bar" role="status">
            <Check aria-hidden size={14} />
            {sentToAll.length ? (
              // Every recipient it was sent to, owner first: the same "Sent to" chips.
              <span className="review-sent-to" aria-label={`Delivered to ${sentToAll.map((who) => who.label).join(", ")}`}>
                Delivered to{" "}
                {sentToAll.map((who) => (
                  <span className="lens-comments-mention-chip" key={who.label} title={who.label}>
                    <Identicon seed={who.seed} className="lens-comments-avatar" />
                    <span className="review-send-label">@{who.label}</span>
                  </span>
                ))}{" "}

              </span>
            ) : (
              <span>Delivered to @{agent.replace(/^@/, "")}</span>
            )}
            <span className="review-wait-version">Waiting for v{latest + 1}</span>
          </div>
        ) : (
          ready.length > 0 && (
            <div className="review-bar">
              {readyBy && <ReviewAvatar author={readyBy} />}
              <span>
                v{readyVersion}
                {readyBy && " from " + readyBy} · {ready.length}{" "}
                {ready.length === 1 ? "change" : "changes"} to check
              </span>
              <span className="review-spacer" />
              <button
                className="review-action"
                type="button"
                title="Jump to the next change"
                onClick={() => {
                  const nextId =
                    ready[
                      (ready.findIndex((n) => n.id === id) + 1) % ready.length
                    ].id;
                  resetRailFiltersIfHidden(nextId);
                  open(nextId, true);
                }}
              >
                Next
              </button>
              <button
                className="review-action is-primary"
                type="button"
                disabled={busy}
                onClick={() =>
                  void perform(async () => {
                    const unsent = ready.filter((n) => n.unsent?.length);
                    for (const n of ready) if (!unsent.includes(n)) await props.onResolve(n.id, true);
                    if (unsent.length) {
                      throw new Error(`${unsent.length === 1 ? `Note ${unsent[0]!.number} stays` : `Notes ${unsent.map((n) => n.number).join(", ")} stay`} open: a comment there was not sent.`);
                    }
                  })
                }
              >
                <Check size={13} />
                Accept all
              </button>
            </div>
          )
        )}
        {draft && draftMissing && (
          <div className="review-bar" role="status">
            <span>The place for this note isn&apos;t on v{version}. Your words are kept — pick a new spot or save it as is.</span>
          </div>
        )}
        {left.length > 0 && (
          <>
            {props.toolInactive && (
              <div className="review-bar" role="status">
                <span>Look is on — switch to Note to place a new note.</span>
              </div>
            )}
            <ul className="review-left" aria-label="Notes not saved yet">
              {left.map((one) => (
                <li key={one.serial}>
                  <span>Not saved yet: <q>{one.words.trim()}</q></span>
                  <button type="button" className="review-action" onClick={() => goOnWriting(one)}>Go on writing</button>
                  <button type="button" className="review-action" onClick={() => setLeft((prev) => prev.filter(({ serial }) => serial !== one.serial))}>Discard</button>
                </li>
              ))}
            </ul>
          </>
        )}
        <div className="review-stage">
          {props.renderCanvas({
            tool,
            zoom,
            version,
            canEditText:
              version === latest && (!edits.length || editBase === latest),
            notes: visible,
            activeNoteId: active?.id ?? null,
            draftAnchor: draft?.anchor ?? null,
            onAnchor: (anchor) => {
              setReplyVersion(null);
              setId(null);
              setMinimized(false);
              setHandoffMinimizedPinFocus(false);
              setDraftMissing(false);
              const next = ++serial.current;
              // The person picked another place for what is being written: the words go along.
              const words = draft ? composerTexts["draft-" + draft.serial] : undefined;
              dropDraftText();
              if (words) setComposerText("draft-" + next, words);
              setDraft({ anchor, version, serial: next });
              setAuthorFilter(null);
              setError("");
              setLocalTool("note");
              props.onToolChange?.("note");
            },
            onOpenNote: (noteId) => {
              if (noteId === id && minimized && !panelOwnsCard) {
                setHandoffMinimizedPinFocus(false);
                setMinimized(false);
                return;
              }
              if (noteId === id) {
                const target = visible.find((n) => n.id === noteId);
                if (
                  panelOwnsCard &&
                  target &&
                  !isNoteVisibleInRail(
                    target,
                    statusFilter,
                    authorFilter,
                    visibleAuthors,
                  )
                ) {
                  setStatusFilter("All");
                  setAuthorFilter(null);
                  return;
                }
                close(!panelOwnsCard);
                return;
              }
              resetRailFiltersIfHidden(noteId);
              open(noteId);
            },
            jumpTo: props.mockupDock && jumpTo?.id !== activeNoteId ? null : jumpTo,
            onMissingNotes: props.mockupDock ? onMissingNotes : undefined,
            onDraftMissing: props.mockupDock ? setDraftMissing : undefined,
            onPageCount: setPages,
            pendingEdits: version === editBase ? edits : [],
            onTextEdit: changeText,
            onTextEditActive: handleTextEditActive,
            card: panelOwnsCard ? null : card,
            cardMinimized: panelOwnsCard ? false : minimized,
          })}
        </div>
        <ReviewSendIsland
          waiting={waiting}
          routes={islandRoutes}
          peerWarning={props.peerWarning}
          numberOf={(noteId) => notes.find((n) => n.id === noteId)?.number ?? 0}
          disabledReason={blockSend}
          busy={busy}
          phase={island.phase}
          onSend={sendWaiting}
        />
      </section>
      {drawerHostedNotes ? (
        <WholeScreenRightTab
          id="notes"
          label="Notes"
          badge={notes.filter((n) => !n.resolved).length}
        >
          {notesRail}
        </WholeScreenRightTab>
      ) : (
        showNotes &&
        (floatingNotes ? (
          <div className="review-floating-notes">{notesRail}</div>
        ) : (
          notesRail
        ))
      )}
    </div>
  );
}
