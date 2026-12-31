import { clearLanding, landsAt } from "@/ui/design/motion/landing";
import "./ActionBoardAssociations.css";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type MutableRefObject,
  type ReactNode,
} from "react";
import {
  AlertTriangle,
  ArrowLeftRight,
  BookOpen,
  Ban,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Flame,
  Globe,
  Link2,
  Plus,
  X,
} from "lucide-react";
import { ProjectLandscape } from "@/ui/design/ProjectLandscape";
import { IconButton, Identicon } from "@/ui/design/primitives";
import { humanErrorMessage } from "@/lib/humanErrors";
import {
  MarkdownPathLink, FileChip, TicketChip, PersonChip,
  currentActionItemsVisit,
  openFileInApp,
  parseLocalFileLink,
  useOpenTaskTabOptional,
  type ActionItemDocument,
  type ActionItemDocumentKind,
  type ActionItemLink,
  type ActionItemLinkKind,
} from "@/ui/extensions/host";
import { actionDisplayTitle, type ActionItem } from "./actionBoardModel";
import { addManualBoardLink, readActionBoardItems, useActionItemAssociations } from "./actionBoardStore";
import { BoardLinkPicker, TicketLinks } from "./BoardLinkPicker";
import { StatusRing } from "./ActionBoardShared";
import { linkActivation } from "@/ui/design/utils/linkActivation";
import { openLinkedTicketPopup } from "./actionBoardTicketOpen";
import { TaskOwnerMark, TaskOwnerPeek } from "./ActionBoardTaskOpen";
import { TicketOwnerNamesSource } from "./ticketOwnerNames";
import { said, wordOf } from "@/lib/boardWord";

/**
 * A document row's link: a local path keeps the row's own drawing and opens in Files
 * (the file chip would replace the row); a web link stays MarkdownPathLink's.
 */
function DocLink({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  const local = parseLocalFileLink({ href, text: "" });
  if (!local) return <MarkdownPathLink href={href} {...(className ? { className } : {})}>{children}</MarkdownPathLink>;
  return (
    <a
      className={["lens-markdown-link lens-markdown-link-local", className].filter(Boolean).join(" ")}
      data-lens-local-path-link="true"
      href={href}
      title={local.path}
      onClick={(event) => {
        event.preventDefault();
        openFileInApp(local.path);
      }}
    >
      {children}
    </a>
  );
}

export const LENS_FILE_PATH_MIME = "application/x-lens-file-path";

const MAX_VISIBLE_DOCS = 5;
const MAX_VISIBLE_LINKS = 5;
const MAX_VISIBLE_THUMBS = 7;
const UNDO_TIMEOUT_MS = 6000;

export const LINK_KINDS: ReadonlyArray<{
  kind: ActionItemLinkKind;
  label: string;
}> = [
  { kind: "blocked_by", label: "blocked by" },
  { kind: "blocks", label: "blocks" },
  { kind: "relates_to", label: "relates to" },
  { kind: "duplicates", label: "duplicates" },
  { kind: "duplicated_by", label: "duplicated by" },
  { kind: "caused_by", label: "caused by" },
  { kind: "causes", label: "causes" },
];

export function formatAssociationError(error: unknown): string {
  return humanErrorMessage(error, "Something went wrong.");
}

export const KIND_LABEL: Record<ActionItemLinkKind, string> = {
  relates_to: "relates to",
  blocks: "blocks",
  blocked_by: "blocked by",
  duplicates: "duplicates",
  duplicated_by: "duplicated by",
  supersedes: "supersedes",
  superseded_by: "superseded by",
  regression_of: "regression of",
  regressed_by: "regressed by",
  causes: "causes",
  caused_by: "caused by",
};

export function hasDraggedFilePath(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  return Array.from(dataTransfer.types ?? []).includes(LENS_FILE_PATH_MIME);
}

function kindIcon(kind: ActionItemLinkKind) {
  switch (kind) {
    case "blocks":
    case "blocked_by":
      return Ban;
    case "duplicates":
    case "duplicated_by":
    case "supersedes":
    case "superseded_by":
      return Copy;
    case "causes":
    case "caused_by":
    case "regression_of":
    case "regressed_by":
      return Flame;
    case "relates_to":
    default:
      return ArrowLeftRight;
  }
}

function docTypeMeta(doc: ActionItemDocument): { badge: string; ftype: string; isWeb: boolean } {
  if (doc.kind === "url") return { badge: "WEB", ftype: "web", isWeb: true };
  if (doc.is_image) return { badge: "IMG", ftype: "img", isWeb: false };
  const name = (doc.file_name || doc.target).toLowerCase();
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1) : "";
  if (ext === "md" || ext === "mdx") return { badge: "MD", ftype: "md", isWeb: false };
  if (ext === "html" || ext === "htm") return { badge: "HTML", ftype: "html", isWeb: false };
  if (ext === "pdf") return { badge: "PDF", ftype: "pdf", isWeb: false };
  if (ext) return { badge: ext.slice(0, 4).toUpperCase(), ftype: "other", isWeb: false };
  return { badge: "FILE", ftype: "other", isWeb: false };
}

export function parseDocInput(raw: string): { kind: ActionItemDocumentKind; target: string } | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { error: "Enter a full file path starting with / or an http(s):// URL." };
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("http://") || lower.startsWith("https://")) {
    try {
      const parsed = new URL(trimmed);
      if (!parsed.host) return { error: "URL must include a host." };
      return { kind: "url", target: trimmed };
    } catch {
      return { error: "Enter a valid http(s):// URL." };
    }
  }
  if (trimmed.includes("://") || lower.startsWith("javascript:") || lower.startsWith("data:")) {
    return { error: "Only http:// and https:// URLs are supported." };
  }
  if (!trimmed.startsWith("/")) {
    return { error: "File path must start with / or be an http(s):// URL." };
  }
  return { kind: "file", target: trimmed };
}

function isLinkTargetDone(link: ActionItemLink): boolean {
  return link.target_status_kind === "done" || link.target_status_kind === "dropped";
}

function isHotBlocker(link: ActionItemLink): boolean {
  return link.kind === "blocked_by" && !isLinkTargetDone(link);
}

function sortLinks(links: readonly ActionItemLink[]): ActionItemLink[] {
  return [...links].sort((a, b) => {
    const hotA = isHotBlocker(a) ? 0 : 1;
    const hotB = isHotBlocker(b) ? 0 : 1;
    if (hotA !== hotB) return hotA - hotB;
    return a.created_at - b.created_at;
  });
}

type UndoDocState = {
  kind: ActionItemDocumentKind;
  target: string;
  label: string;
  displayName: string;
};

type UndoLinkState = {
  target_item_id: string;
  kind: ActionItemLinkKind;
  displayRef: string;
};

type AssociationProps = {
  ticketPage?: boolean;
  item: ActionItem;
  allItems?: readonly ActionItem[];
  onOpenTask?: (target: ActionItem) => void;
  externalDropRequest?: { path: string; nonce: number } | null;
};

export function ActionBoardAssociations(props: AssociationProps) {
  // A new runtime must read its own document IDs before requesting images.
  // Keep the consumed drop outside that visit so it can never be replayed.
  const lastDropNonceRef = useRef<number | null>(null);
  const visit = currentActionItemsVisit();
  return <AssociationVisit key={visit} {...props} visit={visit} lastDropNonceRef={lastDropNonceRef} />;
}

function AssociationVisit({
  ticketPage,
  item,
  allItems,
  onOpenTask,
  externalDropRequest = null,
  visit,
  lastDropNonceRef,
}: AssociationProps & { visit: number; lastDropNonceRef: MutableRefObject<number | null> }) {
  const {
    associations,
    error,
    refresh,
    addDocument,
    removeDocument,
    readDocumentImage,
    addLink,
    updateLink,
    removeLink,
  } = useActionItemAssociations(item.id);
  const [showDocs, setDocs] = useState(false);
  const [showRelated, setRelated] = useState(false);
  const openTaskTab = useOpenTaskTabOptional();

  // Strict async fencing: every async handler captures (itemId, gen) before
  // every await and verifies it still matches before touching component state.
  const activeRef = useRef({ itemId: item.id, gen: 0 });
  const isCurrent = useCallback(
    (expectedId: string, expectedGen: number) =>
      activeRef.current.itemId === expectedId && activeRef.current.gen === expectedGen,
    [],
  );

  const requestedThumbs = useRef(new Set<string>());
  const [thumbMap, setThumbMap] = useState<Readonly<Record<string, string>>>({});
  const [thumbFailed, setThumbFailed] = useState<ReadonlySet<string>>(() => new Set());
  const [showAllDocs, setShowAllDocs] = useState(false);
  const [showAllThumbs, setShowAllThumbs] = useState(false);
  const [previewDocId, setPreviewDocId] = useState<string | null>(null);
  const [peekDocId, setPeekDocId] = useState<string | null>(null);

  const [addingDoc, setAddingDoc] = useState(false);
  const [docInput, setDocInput] = useState("");
  const [docError, setDocError] = useState<string | null>(null);
  const [undoDoc, setUndoDoc] = useState<UndoDocState | null>(null);
  const [dropActive, setDropActive] = useState(false);

  const [addingLink, setAddingLink] = useState(false);
  const [linkQuery, setLinkQuery] = useState("");
  const [linkKind, setLinkKind] = useState<ActionItemLinkKind>("relates_to");
  const [linkError, setLinkError] = useState<string | null>(null);
  const [undoLink, setUndoLink] = useState<UndoLinkState | null>(null);
  const [kindMenuLinkId, setKindMenuLinkId] = useState<string | null>(null);
  const [showAllLinks, setShowAllLinks] = useState(false);

  // Reset all ticket-local UI state immediately whenever item.id changes.
  useEffect(() => {
    activeRef.current = { itemId: item.id, gen: activeRef.current.gen + 1 };
    setDocs(false);
    setRelated(false);
    setThumbMap({});
    setThumbFailed(new Set());
    setShowAllDocs(false);
    setShowAllThumbs(false);
    setPreviewDocId(null);
    setPeekDocId(null);
    setAddingDoc(false);
    setDocInput("");
    setDocError(null);
    setUndoDoc(null);
    setDropActive(false);
    setAddingLink(false);
    setLinkQuery("");
    setLinkKind("relates_to");
    setLinkError(null);
    setUndoLink(null);
    setKindMenuLinkId(null);
    setShowAllLinks(false);
    return () => { requestedThumbs.current = new Set(); };
  }, [item.id]);

  const landingOwner = useRef({}).current;
  useEffect(() => () => clearLanding(landingOwner), [landingOwner]);

  // Auto-dismiss inline Undo rows after UNDO_TIMEOUT_MS (cleared on unmount / switch / manual action).
  useEffect(() => {
    if (!undoDoc) return;
    const timer = window.setTimeout(() => setUndoDoc(null), UNDO_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [undoDoc]);

  useEffect(() => {
    if (!undoLink) return;
    const timer = window.setTimeout(() => setUndoLink(null), UNDO_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [undoLink]);

  // Close modal / kind menu / peek on Escape.
  useEffect(() => {
    if (!previewDocId && !kindMenuLinkId && !peekDocId) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (previewDocId) setPreviewDocId(null);
      else if (kindMenuLinkId) setKindMenuLinkId(null);
      else if (peekDocId) setPeekDocId(null);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [previewDocId, kindMenuLinkId, peekDocId]);

  const documents = useMemo(
    () => (associations && associations.item_id === item.id ? associations.documents : []),
    [associations, item.id],
  );
  const links = useMemo(
    () => (associations && associations.item_id === item.id ? sortLinks(associations.links) : []),
    [associations, item.id],
  );

  const nonImageDocs = useMemo(() => documents.filter((d) => !d.is_image), [documents]);
  const visibleNonImageDocs = showAllDocs ? nonImageDocs : nonImageDocs.slice(0, MAX_VISIBLE_DOCS);
  const hiddenDocCount = nonImageDocs.length - visibleNonImageDocs.length;

  const imageDocs = useMemo(() => documents.filter((d) => d.is_image), [documents]);
  const visibleImageDocs = useMemo(
    () => showAllThumbs ? imageDocs : imageDocs.slice(0, MAX_VISIBLE_THUMBS),
    [imageDocs, showAllThumbs],
  );
  const hiddenThumbCount = imageDocs.length - visibleImageDocs.length;

  const visibleLinks = showAllLinks ? links : links.slice(0, MAX_VISIBLE_LINKS);
  const board = useContext(TicketLinks);
  const boardLinks = board?.rows.filter(row => row.toType === "item" && !links.some(l => l.id === row.id)) ?? [];
  const boardDocs = board?.rows.filter(row => row.toType !== "item" && !documents.some(doc => doc.id === row.id)) ?? [];
  const documentCount = documents.length + boardDocs.length;
  // Only the file association probe establishes absence. Draft links, web URLs
  // and failed image previews say nothing about whether a file exists.
  const missingCount = documents.filter(doc => doc.kind === "file" && doc.exists === false).length;
  const hiddenLinkCount = links.length - visibleLinks.length;

  // A request belongs to this ticket visit, not to a particular grid render.
  useEffect(() => {
    const requested = requestedThumbs.current;
    const current = () => requested === requestedThumbs.current && currentActionItemsVisit() === visit;
    if (!current()) return;
    for (const doc of visibleImageDocs) {
      if (!doc.exists || requested.has(doc.id)) continue;
      requested.add(doc.id);
      void readDocumentImage(doc.id).then(
        (res) => {
          if (!current()) return;
          if (!res.data_url || !res.data_url.startsWith("data:image/")) {
            setThumbFailed((prev) => new Set(prev).add(doc.id));
            return;
          }
          setThumbMap((prev) => (prev[doc.id] === res.data_url ? prev : { ...prev, [doc.id]: res.data_url }));
        },
        () => {
          if (!current()) return;
          setThumbFailed((prev) => new Set(prev).add(doc.id));
        },
      );
    }
  }, [visibleImageDocs, item.id, visit, readDocumentImage]);

  const submitDocumentTarget = useCallback(
    async (raw: string, label?: string) => {
      const parsed = parseDocInput(raw);
      if ("error" in parsed) {
        setDocError(parsed.error);
        return;
      }
      const expectedId = item.id;
      const expectedGen = activeRef.current.gen;
      setDocError(null);
      try {
        await addDocument({ kind: parsed.kind, target: parsed.target, label });
        if (!isCurrent(expectedId, expectedGen)) return;
        setDocInput("");
        setAddingDoc(false);
        setUndoDoc(null);
      } catch (err) {
        if (!isCurrent(expectedId, expectedGen)) return;
        setDocError(formatAssociationError(err));
      }
    },
    [addDocument, isCurrent, item.id],
  );

  // Handle card-level file drop forwarded from ActionBoardDetail.
  useEffect(() => {
    if (!externalDropRequest || externalDropRequest.nonce === lastDropNonceRef.current) return;
    lastDropNonceRef.current = externalDropRequest.nonce;
    setDocs(true);
    void submitDocumentTarget(externalDropRequest.path);
  }, [externalDropRequest, lastDropNonceRef, submitDocumentTarget]);

  const handleRemoveDoc = useCallback(
    async (doc: ActionItemDocument) => {
      const expectedId = item.id;
      const expectedGen = activeRef.current.gen;
      setDocError(null);
      try {
        await removeDocument(doc.id);
        if (!isCurrent(expectedId, expectedGen)) return;
        if (previewDocId === doc.id) setPreviewDocId(null);
        setUndoDoc({
          kind: doc.kind,
          target: doc.target,
          label: doc.label,
          displayName: doc.label || doc.file_name || doc.target,
        });
      } catch (err) {
        if (!isCurrent(expectedId, expectedGen)) return;
        setDocError(formatAssociationError(err));
      }
    },
    [isCurrent, item.id, previewDocId, removeDocument],
  );

  const handleUndoDoc = useCallback(async () => {
    if (!undoDoc) return;
    const snap = undoDoc;
    const expectedId = item.id;
    const expectedGen = activeRef.current.gen;
    setUndoDoc(null);
    try {
      await addDocument({ kind: snap.kind, target: snap.target, label: snap.label || undefined });
      if (!isCurrent(expectedId, expectedGen)) return;
    } catch (err) {
      if (!isCurrent(expectedId, expectedGen)) return;
      setDocError(formatAssociationError(err));
    }
  }, [addDocument, isCurrent, item.id, undoDoc]);

  const candidates = useMemo(() => {
    const source = allItems ?? readActionBoardItems();
    return source.filter((candidate) => candidate.id !== item.id);
  }, [allItems, item.id]);

  const filteredCandidates = useMemo(() => {
    const q = linkQuery.trim().toLowerCase();
    if (!q) return candidates.slice(0, 6);
    const digits = q.replace(/^t-/, "");
    return candidates
      .filter((c) => {
        const ref = (c.ref ?? "").toLowerCase();
        const title = actionDisplayTitle(c).toLowerCase();
        return ref === q || ref === `t-${digits}` || ref.includes(q) || title.includes(q);
      })
      .slice(0, 6);
  }, [candidates, linkQuery]);

  const submitLinkTarget = useCallback(
    async (target: ActionItem, kind: ActionItemLinkKind) => {
      const expectedId = item.id;
      const expectedGen = activeRef.current.gen;
      setLinkError(null);
      try {
        await addLink({ target_item_id: target.id, kind });
        if (!isCurrent(expectedId, expectedGen)) return;
        setLinkQuery("");
        setAddingLink(false);
        setUndoLink(null);
      } catch (err) {
        if (!isCurrent(expectedId, expectedGen)) return;
        setLinkError(formatAssociationError(err));
      }
    },
    [addLink, isCurrent, item.id],
  );

  const handleLinkKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      setAddingLink(false);
      setLinkError(null);
      return;
    }
    if (event.key !== "Enter") return;
    event.preventDefault();
    const q = linkQuery.trim();
    if (!q) {
      setLinkError(said(item.egregoreProjectId, "Type a ticket number or search by title."));
      return;
    }
    const normalizedRef = /^\d+$/.test(q) ? `T-${q}` : q.toUpperCase();
    if (item.ref && item.ref.toUpperCase() === normalizedRef) {
      setLinkError(said(item.egregoreProjectId, "A ticket cannot be linked to itself."));
      return;
    }
    const exact = candidates.find((c) => (c.ref ?? "").toUpperCase() === normalizedRef);
    const picked = exact ?? filteredCandidates[0];
    if (!picked) {
      setLinkError(`No matching ${wordOf(item.egregoreProjectId)} for "${q}".`);
      return;
    }
    void submitLinkTarget(picked, linkKind);
  };

  const handleUpdateLink = useCallback(
    async (link: ActionItemLink, nextKind: ActionItemLinkKind) => {
      const expectedId = item.id;
      const expectedGen = activeRef.current.gen;
      setKindMenuLinkId(null);
      if (link.kind === nextKind) return;
      setLinkError(null);
      try {
        await updateLink({ id: link.id, kind: nextKind });
        if (!isCurrent(expectedId, expectedGen)) return;
      } catch (err) {
        if (!isCurrent(expectedId, expectedGen)) return;
        setLinkError(formatAssociationError(err));
      }
    },
    [isCurrent, item.id, updateLink],
  );

  const handleRemoveLink = useCallback(
    async (link: ActionItemLink) => {
      const expectedId = item.id;
      const expectedGen = activeRef.current.gen;
      setKindMenuLinkId(null);
      setLinkError(null);
      try {
        await removeLink(link.id);
        if (!isCurrent(expectedId, expectedGen)) return;
        setUndoLink({
          target_item_id: link.target_item_id,
          kind: link.kind,
          displayRef: link.target_ref || link.target_title,
        });
      } catch (err) {
        if (!isCurrent(expectedId, expectedGen)) return;
        setLinkError(formatAssociationError(err));
      }
    },
    [isCurrent, item.id, removeLink],
  );

  const handleUndoLink = useCallback(async () => {
    if (!undoLink) return;
    const snap = undoLink;
    const expectedId = item.id;
    const expectedGen = activeRef.current.gen;
    setUndoLink(null);
    try {
      await addLink({ target_item_id: snap.target_item_id, kind: snap.kind });
      if (!isCurrent(expectedId, expectedGen)) return;
    } catch (err) {
      if (!isCurrent(expectedId, expectedGen)) return;
      setLinkError(formatAssociationError(err));
    }
  }, [addLink, isCurrent, item.id, undoLink]);

  const handleOpenLinkedTicket = (link: ActionItemLink, alternate: boolean, from: HTMLElement) => {
    if (alternate && openLinkedTicketPopup({ id: link.target_item_id, ref: link.target_ref }, from)) return;
    const found = candidates.find((c) => c.id === link.target_item_id);
    if (found && onOpenTask) {
      onOpenTask(found);
      return;
    }
    if (link.target_ref && openTaskTab) {
      openTaskTab(link.target_ref);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLElement>) => {
    if (!hasDraggedFilePath(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "link";
    landsAt(event.currentTarget, landingOwner);
    setDropActive(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      landsAt(null, landingOwner);
      setDropActive(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLElement>) => {
    setDropActive(false);
    if (!hasDraggedFilePath(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    const droppedPath = event.dataTransfer.getData(LENS_FILE_PATH_MIME).trim();
    if (droppedPath) {
      setDocs(true);
      void submitDocumentTarget(droppedPath);
    }
  };

  // Unknown is never shown as empty: if loading associations failed, surface the error directly.
  if (error) {
    return (
      <section className="lens-task-section lens-assoc-section" aria-label={said(item.egregoreProjectId, "Ticket associations")}>
        <div className="lens-assoc-error" role="alert">
          <AlertTriangle aria-hidden="true" className="lens-assoc-mark-icon" />
          <span>Could not load associations: {formatAssociationError(error)}</span>
          <button type="button" className="lens-assoc-retry-btn" onClick={() => void refresh()}>
            Retry
          </button>
        </div>
      </section>
    );
  }

  const previewDoc = previewDocId ? imageDocs.find((d) => d.id === previewDocId) ?? null : null;
  const previewDataUrl = previewDoc ? thumbMap[previewDoc.id] ?? null : null;

  const renderDocPeek = (doc: ActionItemDocument, name: string, missing: boolean, imgUrl?: string | null) => {
    const meta = docTypeMeta(doc);
    const footText = missing
      ? "File not found"
      : doc.kind === "url"
        ? "Opens in browser"
        : "Opens in Files";
    return (
      <div className="lens-assoc-peek" role="tooltip">
        <div className="lens-assoc-peek-top">
          {!meta.isWeb && !imgUrl && !missing && <ProjectLandscape index={1} />}
          <div className="lens-assoc-peek-type">
            {missing ? <AlertTriangle aria-hidden="true" /> : meta.isWeb ? <Globe aria-hidden="true" /> : <BookOpen aria-hidden="true" />}
            {meta.isWeb ? "Web link" : "Document"}
            {!meta.isWeb && <small>{meta.badge}</small>}
          </div>
          <div className="lens-assoc-peek-name">{name}</div>
          {doc.created_by && <div className="lens-assoc-peek-who"><Identicon seed={doc.created_by} />{doc.created_by} linked it</div>}
        </div>
        <div className="lens-assoc-peek-path">{doc.target}</div>
        {imgUrl ? <img className="lens-assoc-peek-thumb" src={imgUrl} alt="" aria-hidden="true" /> : null}
        <div className="lens-assoc-peek-foot">
          <span>{footText}</span>
        </div>
      </div>
    );
  };

  return (
    <>
      {ticketPage && (
        <button className="ticket-fold ticket-docs" type="button" aria-expanded={showDocs}
          onClick={() => setDocs(!showDocs)} data-drop-active={dropActive || undefined}
          onDragOver={handleDragOver} onDragLeave={handleDragLeave} onDrop={handleDrop}>
          Documents
          <small className="ticket-doc-count" aria-label={`${documentCount} linked documents`}>{documentCount}</small>
          {missingCount > 0 && <small className="ticket-doc-missing">{missingCount} missing</small>}
        </button>
      )}
      <section hidden={ticketPage && !showDocs}
        className="lens-task-section lens-assoc-section"
        aria-label="Documents"
        data-section="documents"
        data-drop-active={dropActive ? "true" : undefined}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <div className="lens-task-section-head">
          {ticketPage ? null : <span className="lens-task-section-label">Documents</span>}
          {!ticketPage && documents.length > 0 ? <span className="lens-task-count">{documents.length}</span> : null}
          <IconButton
            className="lens-task-icon lens-assoc-section-add"
            title="Link a document"
            aria-label="Link a document"
            size="icon-xs"
            variant="ghost"
            onClick={() => {
              setDocError(null);
              setAddingDoc((prev) => !prev);
            }}
          >
            <Plus className="lens-board-rail-heading-glyph" />
          </IconButton>
        </div>

        {board && boardDocs.map(board.render)}
        {addingDoc ? (
          <div className="lens-assoc-addbox">
            <div className="lens-assoc-addin">
              <Link2 aria-hidden="true" className="lens-assoc-addin-icon" />
              <input
                type="text"
                autoFocus
                className="lens-assoc-input"
                aria-label="Document path or URL"
                placeholder="File path or web address"
                value={docInput}
                onChange={(event) => setDocInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setAddingDoc(false);
                    setDocError(null);
                  } else if (event.key === "Enter") {
                    event.preventDefault();
                    void submitDocumentTarget(docInput);
                  }
                }}
              />
            </div>
          </div>
        ) : null}

        {docError ? (
          <div className="lens-assoc-error" role="alert">
            <span>{docError}</span>
          </div>
        ) : null}

        {visibleNonImageDocs.length > 0 ? (
          <ul className="lens-assoc-list" aria-label="Linked documents">
            {visibleNonImageDocs.map((doc) => {
              const meta = docTypeMeta(doc);
              const name = doc.label || doc.file_name || doc.target;
              const missing = doc.kind === "file" && !doc.exists;
              const where = doc.kind === "url" ? "web" : doc.location;
              const peeking = peekDocId === doc.id;
              const content = (
                <>
                  <span
                    className="lens-assoc-fmark"
                    data-ftype={meta.ftype}
                    data-missing={missing ? "true" : undefined}
                  >
                    {meta.isWeb ? <Globe aria-hidden="true" className="lens-assoc-fmark-icon" /> : meta.badge}
                  </span>
                  <span className="lens-assoc-dname">{name}</span>
                  {missing ? (
                    <span className="lens-assoc-missing-tag">
                      <AlertTriangle aria-hidden="true" className="lens-assoc-fmark-icon" />
                      Missing
                    </span>
                  ) : null}
                  {where ? <span className="lens-assoc-dwhere">{where}</span> : null}
                </>
              );

              return (
                <li
                  key={doc.id}
                  className="lens-assoc-peek-anchor"
                  onMouseEnter={() => setPeekDocId(doc.id)}
                  onMouseLeave={() => setPeekDocId((cur) => (cur === doc.id ? null : cur))}
                  onFocus={() => setPeekDocId(doc.id)}
                  onBlur={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                      setPeekDocId((cur) => (cur === doc.id ? null : cur));
                    }
                  }}
                >
                  <div className="lens-assoc-row" data-missing={missing ? "true" : undefined}>
                    {missing ? (
                      <div className="lens-assoc-row-main" data-disabled="true">
                        {content}
                      </div>
                    ) : (
                      ticketPage && doc.kind === "file" ? <FileChip path={doc.target} written={doc.target} label={name}/> :
                      <DocLink href={doc.target} className="lens-assoc-row-main">
                        {content}
                      </DocLink>
                    )}
                    <button
                      type="button"
                      className="lens-assoc-rm"
                      aria-label={`Remove ${name}`}
                      title={`Remove ${name}`}
                      onClick={() => void handleRemoveDoc(doc)}
                    >
                      <X aria-hidden="true" className="lens-assoc-mark-icon" />
                    </button>
                  </div>
                  {peeking ? renderDocPeek(doc, name, missing, null) : null}
                </li>
              );
            })}
          </ul>
        ) : null}

        {hiddenDocCount > 0 ? (
          <button
            type="button"
            className="lens-task-more"
            aria-label={`Show ${hiddenDocCount} more ${hiddenDocCount === 1 ? "document" : "documents"}`}
            onClick={() => setShowAllDocs(true)}
          >
            <ChevronDown aria-hidden="true" className="lens-project-action-glyph" />
            {hiddenDocCount} more
          </button>
        ) : showAllDocs && nonImageDocs.length > MAX_VISIBLE_DOCS ? (
          <button
            type="button"
            className="lens-task-more"
            aria-label="Show less documents"
            onClick={() => setShowAllDocs(false)}
          >
            <ChevronUp aria-hidden="true" className="lens-project-action-glyph" />
            Show less
          </button>
        ) : null}

        {imageDocs.length > 0 ? (
          <ul className="lens-assoc-tgrid" aria-label="Linked images">
            {visibleImageDocs.map((doc) => {
              const name = doc.label || doc.file_name || doc.target;
              const dataUrl = thumbMap[doc.id] ?? null;
              const missing = !doc.exists || thumbFailed.has(doc.id);
              const peeking = peekDocId === doc.id && previewDocId !== doc.id;
              return (
                <li
                  key={doc.id}
                  className="lens-assoc-peek-anchor"
                  onMouseEnter={() => setPeekDocId(doc.id)}
                  onMouseLeave={() => setPeekDocId((cur) => (cur === doc.id ? null : cur))}
                  onFocus={() => setPeekDocId(doc.id)}
                  onBlur={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                      setPeekDocId((cur) => (cur === doc.id ? null : cur));
                    }
                  }}
                >
                  {missing ? (
                    <div
                      className="lens-assoc-thumb lens-assoc-thumb-missing"
                      data-missing="true"
                    >
                      <AlertTriangle aria-hidden="true" className="lens-assoc-mark-icon" />
                      <span className="lens-assoc-thumb-name">{name}</span>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="lens-assoc-thumb"
                      aria-label={`Preview ${name}`}
                      onClick={() => {
                        setPeekDocId(null);
                        setPreviewDocId(doc.id);
                      }}
                    >
                      {dataUrl ? (
                        <img className="lens-assoc-thumb-img" src={dataUrl} alt={name} />
                      ) : null}
                      <span className="lens-assoc-thumb-name">{name}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="lens-assoc-thumb-rm"
                    aria-label={`Remove ${name}`}
                    title={`Remove ${name}`}
                    onClick={() => void handleRemoveDoc(doc)}
                  >
                    <X aria-hidden="true" className="lens-assoc-fmark-icon" />
                  </button>
                  {peeking ? renderDocPeek(doc, name, missing, missing ? null : dataUrl) : null}
                </li>
              );
            })}
            {hiddenThumbCount > 0 ? (
              <li>
                <button
                  type="button"
                  className="lens-assoc-thumb lens-assoc-thumb-more"
                  aria-label={`Show ${hiddenThumbCount} more images`}
                  onClick={() => setShowAllThumbs(true)}
                >
                  +{hiddenThumbCount}
                </button>
              </li>
            ) : null}
          </ul>
        ) : null}

        {undoDoc ? (
          <div className="lens-assoc-undo" role="status">
            <span>Removed {undoDoc.displayName}</span>
            <button type="button" className="lens-assoc-undo-btn" onClick={() => void handleUndoDoc()}>
              Undo
            </button>
          </div>
        ) : null}
        {ticketPage && <BoardLinkPicker key={item.id} items={candidates} scope={item.egregoreProjectId || ""}
          allowParent={!item.idea && !item.parent_id && !candidates.some(c => c.parent_id === item.id)}
          sources={documents.map(doc => doc.target)}
          links={(board?.rows ?? []).filter(row => row.fromId === item.id).map(({kind,toType,toRef}) => ({kind,toType,toRef}))}
          onAdd={async link => {
            const gen = activeRef.current.gen;
            await addManualBoardLink(item, link);
            if (!isCurrent(item.id, gen)) return;
            if (link.toType === "item") setRelated(true); else setDocs(true);
          }}/>}
      </section>

      {ticketPage && (
        <button type="button" className="ticket-fold ticket-related" aria-expanded={showRelated}
          onClick={() => setRelated(!showRelated)}>Related</button>
      )}
      <section hidden={ticketPage && !showRelated} className="lens-task-section lens-assoc-section" aria-label="Related" data-section="related">
        <div className="lens-task-section-head">
          {ticketPage ? null : <span className="lens-task-section-label">Related</span>}
          {!ticketPage && links.length > 0 ? <span className="lens-task-count">{links.length}</span> : null}
          <IconButton
            className="lens-task-icon lens-assoc-section-add"
            title={said(item.egregoreProjectId, "Link a ticket")}
            aria-label={said(item.egregoreProjectId, "Link a ticket")}
            size="icon-xs"
            variant="ghost"
            onClick={() => {
              setLinkError(null);
              setAddingLink((prev) => !prev);
            }}
          >
            <Plus className="lens-board-rail-heading-glyph" />
          </IconButton>
        </div>

        {board && boardLinks.map(board.render)}
        {addingLink ? (
          <div className="lens-assoc-addbox">
            <div className="lens-assoc-addin">
              <Link2 aria-hidden="true" className="lens-assoc-addin-icon" />
              <input
                type="text"
                autoFocus
                className="lens-assoc-input"
                aria-label={said(item.egregoreProjectId, "Ticket number or title")}
                placeholder="Ticket number or search title..."
                value={linkQuery}
                onChange={(event) => setLinkQuery(event.target.value)}
                onKeyDown={handleLinkKeyDown}
              />
              <select
                className="lens-assoc-ksel"
                aria-label="Link kind"
                value={linkKind}
                onChange={(event) => setLinkKind(event.target.value as ActionItemLinkKind)}
              >
                {LINK_KINDS.map((entry) => (
                  <option key={entry.kind} value={entry.kind}>
                    {entry.label}
                  </option>
                ))}
              </select>
            </div>
            {filteredCandidates.length > 0 ? (
              <div className="lens-assoc-suggest" role="listbox" aria-label={said(item.egregoreProjectId, "Matching tickets")}>
                {filteredCandidates.map((candidate) => (
                  <button
                    key={candidate.id}
                    type="button"
                    role="option"
                    aria-selected={false}
                    className="lens-assoc-suggest-item"
                    onClick={() => void submitLinkTarget(candidate, linkKind)}
                  >
                    <StatusRing status={candidate.status} scope={candidate.egregoreProjectId} />
                    {candidate.ref ? <span className="lens-assoc-ticket-ref">{candidate.ref}</span> : null}
                    <span className="lens-assoc-ticket-title">{actionDisplayTitle(candidate)}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {linkError ? (
          <div className="lens-assoc-error" role="alert">
            <span>{linkError}</span>
          </div>
        ) : null}

        {visibleLinks.length > 0 ? (
          <ul className="lens-assoc-list" aria-label={said(item.egregoreProjectId, "Related tickets")}>
            <TicketOwnerNamesSource projectIds={visibleLinks.map((link) => link.target_project_id)} />
            {visibleLinks.map((link) => {
              const Icon = kindIcon(link.kind);
              const done = isLinkTargetDone(link);
              const hot = isHotBlocker(link);
              const label = KIND_LABEL[link.kind];
              const refLabel = link.target_ref || link.target_item_id;
              const menuOpen = kindMenuLinkId === link.id;
              return (
                <li key={link.id}>
                  <div className="lens-assoc-row" title={`${refLabel} · ${link.target_title}`}>
                    <div className="lens-assoc-kind-wrap">
                      <button
                        type="button"
                        className="lens-assoc-kind"
                        data-hot={hot ? "true" : undefined}
                        data-muted={done ? "true" : undefined}
                        aria-label={`${label} (click to change kind)`}
                        aria-expanded={menuOpen}
                        title={`${label}. Click to change kind`}
                        onClick={() => setKindMenuLinkId(menuOpen ? null : link.id)}
                      >
                        <Icon aria-hidden="true" className="lens-assoc-kind-icon" />
                        <span className="lens-assoc-kind-text">{label}</span>
                      </button>
                      {menuOpen ? (
                        <div className="lens-assoc-kind-menu" role="menu" aria-label="Kind">
                          <div className="lens-assoc-kind-head">Kind</div>
                          {LINK_KINDS.map((entry) => {
                            const OptIcon = kindIcon(entry.kind);
                            const current = entry.kind === link.kind;
                            return (
                              <button
                                key={entry.kind}
                                type="button"
                                role="menuitem"
                                className="lens-assoc-kind-item"
                                data-current={current ? "true" : undefined}
                                onClick={() => void handleUpdateLink(link, entry.kind)}
                              >
                                <OptIcon aria-hidden="true" className="lens-assoc-kind-icon" />
                                <span>{entry.label}</span>
                                {current ? <Check aria-hidden="true" className="lens-assoc-kind-icon" /> : null}
                              </button>
                            );
                          })}
                          <div className="lens-assoc-kind-sep" role="separator" />
                          <button
                            type="button"
                            role="menuitem"
                            className="lens-assoc-kind-item"
                            data-danger="true"
                            onClick={() => void handleRemoveLink(link)}
                          >
                            <X aria-hidden="true" className="lens-assoc-kind-icon" />
                            <span>Remove link</span>
                          </button>
                        </div>
                      ) : null}
                    </div>

                    {ticketPage && link.target_ref ? <TicketChip alias={link.target_ref}/> : null}
                    <button
                      type="button"
                      className="lens-assoc-row-main"
                      {...linkActivation((alternate, from) => handleOpenLinkedTicket(link, alternate, from))}
                    >
                      {!ticketPage && <StatusRing status={link.target_status} scope={link.target_project_id} />}
                      {!ticketPage && link.target_ref ? <span className="lens-assoc-ticket-ref">{link.target_ref}</span> : null}
                      <span className="lens-assoc-ticket-title" data-struck={done ? "true" : undefined}>
                        {link.target_title}
                      </span>
                    </button>
                    {link.target_assignee?.id ? (
                      <TaskOwnerPeek id={link.target_assignee.id} projectId={link.target_project_id} role={said(link.target_project_id, "Owner of this ticket")} />
                    ) : <TaskOwnerMark id="" />}

                    <button
                      type="button"
                      className="lens-assoc-rm"
                      aria-label={`Remove link to ${refLabel}`}
                      title={`Remove link to ${refLabel}`}
                      onClick={() => void handleRemoveLink(link)}
                    >
                      <X aria-hidden="true" className="lens-assoc-mark-icon" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}

        {hiddenLinkCount > 0 ? (
          <button
            type="button"
            className="lens-task-more"
            aria-label={`Show ${hiddenLinkCount} more related ${said(item.egregoreProjectId, hiddenLinkCount === 1 ? "ticket" : "tickets")}`}
            onClick={() => setShowAllLinks(true)}
          >
            <ChevronDown aria-hidden="true" className="lens-project-action-glyph" />
            {hiddenLinkCount} more
          </button>
        ) : showAllLinks && links.length > MAX_VISIBLE_LINKS ? (
          <button
            type="button"
            className="lens-task-more"
            aria-label={said(item.egregoreProjectId, "Show less related tickets")}
            onClick={() => setShowAllLinks(false)}
          >
            <ChevronUp aria-hidden="true" className="lens-project-action-glyph" />
            Show less
          </button>
        ) : null}

        {ticketPage && item.activeReview?.reviewerId && (
          <div className="ticket-link">
            <span>Reviewed by</span>
            <PersonChip name={item.activeReview.reviewerId} projectId={item.egregoreProjectId || null} />
            {item.activeReview.pin && <code>{item.activeReview.pin}</code>}
          </div>
        )}

        {undoLink ? (
          <div className="lens-assoc-undo" role="status">
            <span>Unlinked {undoLink.displayRef}</span>
            <button type="button" className="lens-assoc-undo-btn" onClick={() => void handleUndoLink()}>
              Undo
            </button>
          </div>
        ) : null}
      </section>

      {previewDoc && previewDataUrl ? (
        <div
          className="lens-assoc-modal-backdrop"
          role="presentation"
          onClick={(event) => {
            if (event.target === event.currentTarget) setPreviewDocId(null);
          }}
        >
          <div
            className="lens-assoc-modal"
            role="dialog"
            aria-modal="true"
            aria-label={previewDoc.label || previewDoc.file_name || previewDoc.target}
          >
            <div className="lens-assoc-modal-head">
              <span className="lens-assoc-modal-title">
                {previewDoc.label || previewDoc.file_name || previewDoc.target}
              </span>
              <IconButton
                size="icon-xs"
                variant="ghost"
                aria-label="Close preview"
                title="Close preview"
                onClick={() => setPreviewDocId(null)}
              >
                <X className="lens-board-rail-heading-glyph" />
              </IconButton>
            </div>
            <div className="lens-assoc-modal-body">
              <img
                className="lens-assoc-modal-img"
                src={previewDataUrl}
                alt={previewDoc.label || previewDoc.file_name || previewDoc.target}
              />
            </div>
            <div className="lens-assoc-modal-foot">
              <span className="lens-assoc-modal-path" title={previewDoc.target}>
                {previewDoc.target}
              </span>
              <DocLink href={previewDoc.target} className="lens-assoc-modal-open">
                Open in Files
              </DocLink>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
