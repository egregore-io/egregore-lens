import { useEffect, useMemo, useState, type ReactNode, type Ref } from "react";
import type * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  BookOpen,
  ChevronDown,
  ChevronUp,
  Highlighter,
  Plus,
  Search,
  X,
} from "lucide-react";
import type { ReviewMark } from "@/runtime/types/reviews";
import { Input, Identicon } from "@/ui/design/primitives";
import type { PdfAnnotation, PdfPageItem } from "./pdfDocumentModel";
import { resolveMarkDisplayIndex } from "./pdfPageIdentity";
import {
  WholeScreenLeftTab,
  WholeScreenRightTab,
  useWholeScreenActive,
} from "@/ui/workbench/wholeScreen";
import "./PdfWholeScreenSlots.css";

const OUTLINE_COLLAPSED_LIMIT = 6;

export type PdfOutlineEntry = Readonly<{
  id: string;
  title: string;
  depth: number;
  /** 0-based page index in the original source PDF document. */
  sourcePageIdx: number;
}>;

type ResolvedOutlineEntry = PdfOutlineEntry & Readonly<{
  /** Current 0-based display index after insertions/reorders, or null if removed. */
  displayPageIdx: number | null;
}>;

type RawOutlineNode = {
  title?: string;
  dest?: string | unknown[] | null;
  items?: RawOutlineNode[];
};

async function resolveOutlinePageIndex(
  pdfDoc: pdfjs.PDFDocumentProxy,
  dest: string | unknown[] | null | undefined,
): Promise<number | null> {
  if (!dest) return null;
  try {
    const resolved =
      typeof dest === "string" ? await pdfDoc.getDestination(dest) : dest;
    if (!Array.isArray(resolved) || resolved.length === 0) return null;
    const ref = resolved[0];
    if (typeof ref === "number" && Number.isInteger(ref) && ref >= 0) {
      return ref;
    }
    if (ref && typeof ref === "object") {
      const idx = await pdfDoc.getPageIndex(ref as never);
      return typeof idx === "number" && idx >= 0 ? idx : null;
    }
  } catch {
    return null;
  }
  return null;
}

export async function loadPdfOutlineEntries(
  pdfDoc: pdfjs.PDFDocumentProxy,
): Promise<readonly PdfOutlineEntry[]> {
  let raw: RawOutlineNode[] | null = null;
  try {
    raw = (await pdfDoc.getOutline()) as RawOutlineNode[] | null;
  } catch {
    return [];
  }
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const entries: PdfOutlineEntry[] = [];
  const walk = async (nodes: readonly RawOutlineNode[], depth: number) => {
    for (const node of nodes) {
      const title = typeof node.title === "string" ? node.title.trim() : "";
      if (title) {
        const sourcePageIdx = await resolveOutlinePageIndex(pdfDoc, node.dest);
        if (sourcePageIdx !== null) {
          entries.push({
            id: `pdf-outline-${entries.length}-${sourcePageIdx}`,
            title,
            depth: Math.min(2, depth),
            sourcePageIdx,
          });
        }
      }
      if (Array.isArray(node.items) && node.items.length > 0 && depth < 2) {
        await walk(node.items, depth + 1);
      }
    }
  };
  await walk(raw, 0);
  return entries;
}

function summarizeAnnotationKinds(list: readonly PdfAnnotation[]): string {
  const counts = new Map<string, number>();
  for (const ann of list) {
    const key = ann.kind === "highlight" ? "highlight" : ann.kind === "note" ? "note" : "mark";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([kind, count]) => `${count} ${kind}${count === 1 ? "" : "s"}`)
    .join(", ");
}

export function PdfWholeScreenSlots({
  pdfDoc,
  pages,
  activePageIdx,
  findQuery,
  onFindQueryChange,
  findInputRef,
  searchHitCount,
  currentHitIdx,
  onStepSearch,
  editable,
  canMutate,
  onInsertBlankPage,
  onTriggerInsertPdf,
  renderPageThumb,
  marks,
  activeMarkId,
  onSelectMark,
  sendFooter,
  annotations,
  onSelectPage,
}: {
  pdfDoc: pdfjs.PDFDocumentProxy | null;
  pages: readonly PdfPageItem[];
  activePageIdx: number;
  findQuery: string;
  onFindQueryChange: (value: string) => void;
  findInputRef?: Ref<HTMLInputElement>;
  searchHitCount: number;
  currentHitIdx: number;
  onStepSearch: (delta: -1 | 1) => void;
  editable: boolean;
  canMutate: boolean;
  onInsertBlankPage: () => void;
  onTriggerInsertPdf: () => void;
  renderPageThumb: (item: PdfPageItem, index: number) => ReactNode;
  marks: readonly ReviewMark[];
  activeMarkId: string | null;
  onSelectMark: (mark: ReviewMark) => void;
  sendFooter?: ReactNode;
  annotations: readonly PdfAnnotation[];
  onSelectPage: (pageIdx: number) => void;
}) {
  const [outline, setOutline] = useState<readonly PdfOutlineEntry[]>([]);
  const [outlineExpanded, setOutlineExpanded] = useState(false);

  useEffect(() => {
    setOutlineExpanded(false);
    if (!pdfDoc) {
      setOutline([]);
      return;
    }
    let live = true;
    void loadPdfOutlineEntries(pdfDoc).then((entries) => {
      if (live) setOutline(entries);
    });
    return () => {
      live = false;
    };
  }, [pdfDoc]);

  const sourceToDisplayIdx = useMemo(() => {
    const map = new Map<number, number>();
    pages.forEach((p, displayIdx) => {
      if (p.origin === "source" && !map.has(p.sourceIndex)) {
        map.set(p.sourceIndex, displayIdx);
      }
    });
    return map;
  }, [pages]);

  const resolvedOutline = useMemo<readonly ResolvedOutlineEntry[]>(
    () =>
      outline.map((entry) => ({
        ...entry,
        displayPageIdx: sourceToDisplayIdx.get(entry.sourcePageIdx) ?? null,
      })),
    [outline, sourceToDisplayIdx],
  );

  const activeOutlineId = useMemo(() => {
    let best: ResolvedOutlineEntry | null = null;
    for (const entry of resolvedOutline) {
      if (entry.displayPageIdx === null) continue;
      if (
        entry.displayPageIdx <= activePageIdx &&
        (!best || entry.displayPageIdx >= (best.displayPageIdx ?? -1))
      ) {
        best = entry;
      }
    }
    return best?.id ?? null;
  }, [activePageIdx, resolvedOutline]);

  const visibleOutline = useMemo<readonly ResolvedOutlineEntry[]>(() => {
    if (outlineExpanded || resolvedOutline.length <= OUTLINE_COLLAPSED_LIMIT) {
      return resolvedOutline;
    }
    const activeIdx = activeOutlineId
      ? resolvedOutline.findIndex((entry) => entry.id === activeOutlineId)
      : -1;
    if (activeIdx >= OUTLINE_COLLAPSED_LIMIT) {
      return [
        ...resolvedOutline.slice(0, OUTLINE_COLLAPSED_LIMIT - 1),
        resolvedOutline[activeIdx],
      ];
    }
    return resolvedOutline.slice(0, OUTLINE_COLLAPSED_LIMIT);
  }, [activeOutlineId, outlineExpanded, resolvedOutline]);

  const marksByPage = useMemo(() => {
    const pageIndexById = new Map<string, number>();
    pages.forEach((p, idx) => pageIndexById.set(p.id, idx));
    const grouped = new Map<number, PdfAnnotation[]>();
    for (const ann of annotations) {
      const idx = pageIndexById.get(ann.pageId);
      if (idx === undefined) continue;
      const list = grouped.get(idx) ?? [];
      list.push(ann);
      grouped.set(idx, list);
    }
    return [...grouped.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([pageIdx, items]) => ({
        pageIdx,
        items,
        summary: summarizeAnnotationKinds(items),
      }));
  }, [annotations, pages]);

  const wholeScreenActive = useWholeScreenActive();
  if (!wholeScreenActive) return null;
  return (
    <>
      <WholeScreenLeftTab id="pdf" label="PDF" Icon={BookOpen} order={1}>
        <div className="pdf-ws-left" role="navigation" aria-label="PDF navigation">
          <div className="pdf-ws-find">
            <label className="lens-lr-find">
              <Search aria-hidden="true" />
              <Input bare
                ref={findInputRef}
                type="search"
                value={findQuery}
                onChange={(event) => onFindQueryChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    onStepSearch(event.shiftKey ? -1 : 1);
                  } else if (event.key === "Escape" && findQuery) {
                    event.preventDefault();
                    event.stopPropagation();
                    onFindQueryChange("");
                  }
                }}
                placeholder="Find in the text"
                aria-label="Find in PDF"
              />
              {findQuery ? (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => onFindQueryChange("")}
                >
                  <X aria-hidden="true" />
                </button>
              ) : null}
            </label>
            {findQuery.trim() ? (
              <div className="pdf-ws-find-nav">
                <span>
                  {searchHitCount > 0 ? `${currentHitIdx + 1} / ${searchHitCount}` : "0 / 0"}
                </span>
                <div>
                  <button
                    type="button"
                    disabled={searchHitCount === 0}
                    aria-label="Previous match"
                    onClick={() => onStepSearch(-1)}
                  >
                    <ChevronUp size={13} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    disabled={searchHitCount === 0}
                    aria-label="Next match"
                    onClick={() => onStepSearch(1)}
                  >
                    <ChevronDown size={13} aria-hidden="true" />
                  </button>
                </div>
              </div>
            ) : null}
          </div>

          {resolvedOutline.length > 0 ? (
            <>
              <div className="lens-lr-heading">
                <span>Contents</span>
                <span>{resolvedOutline.length}</span>
              </div>
              <div className="pdf-ws-outline" role="list">
                {visibleOutline.map((entry) => {
                  const active = entry.id === activeOutlineId;
                  const removed = entry.displayPageIdx === null;
                  const pageLabel = removed ? "—" : String(entry.displayPageIdx + 1);
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      role="listitem"
                      className="lens-lr-row pdf-ws-outline-item"
                      data-depth={entry.depth}
                      data-active={active ? "true" : undefined}
                      aria-current={active ? "location" : undefined}
                      disabled={removed}
                      title={
                        removed
                          ? `${entry.title} (Page removed)`
                          : `${entry.title} (Page ${entry.displayPageIdx + 1})`
                      }
                      onClick={() => {
                        if (entry.displayPageIdx !== null) {
                          onSelectPage(entry.displayPageIdx);
                        }
                      }}
                    >
                      <BookOpen aria-hidden="true" />
                      <span>{entry.title}</span>
                      <small>{pageLabel}</small>
                    </button>
                  );
                })}
                {resolvedOutline.length > OUTLINE_COLLAPSED_LIMIT ? (
                  <button
                    type="button"
                    className="lens-lr-row pdf-ws-outline-more"
                    onClick={() => setOutlineExpanded((prev) => !prev)}
                  >
                    {outlineExpanded ? "Show fewer" : `Show all ${resolvedOutline.length}`}
                  </button>
                ) : null}
              </div>
            </>
          ) : null}

          <div className="lens-lr-heading">
            <span>Pages</span>
            <span className="pdf-ws-pages-meta">
              {pages.length}
              {editable ? (
                <>
                  <button
                    type="button"
                    className="lens-lr-act"
                    disabled={!canMutate}
                    title="Insert blank page"
                    aria-label="Insert blank page"
                    onClick={onInsertBlankPage}
                  >
                    <Plus size={12} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="pdf-ws-insert-pdf"
                    disabled={!canMutate}
                    title="Insert pages from another PDF"
                    onClick={onTriggerInsertPdf}
                  >
                    PDF
                  </button>
                </>
              ) : null}
            </span>
          </div>
          <div className="pdf-ws-thumbs" aria-label="PDF pages">
            {pages.map((item, idx) => renderPageThumb(item, idx))}
          </div>
        </div>
      </WholeScreenLeftTab>

      <WholeScreenRightTab
        id="comments"
        label="Comments"
        badge={marks.length > 0 ? marks.length : null}
        order={0}
      >
        <div className="pdf-ws-comments-pane">
          <div className="pdf-ws-drawer-list" role="list" aria-label="PDF comments">
            {marks.length === 0 ? (
              <p className="pdf-ws-empty">
                No comments yet. Select text or place a comment pin on a page.
              </p>
            ) : (
              marks.map((mark) => {
                const firstEntry = mark.entries[0];
                const isOwn = !firstEntry || firstEntry.author.type === "user";
                const author = isOwn ? "You" : firstEntry.author.label.trim() || "Unknown";
                const avatarSeed = isOwn
                  ? null
                  : firstEntry.author.id || firstEntry.author.label;
                const body = firstEntry?.body?.trim() || mark.quote?.trim() || "Open comment";
                const displayIdx = resolveMarkDisplayIndex(mark, pages);
                const pageLabel =
                  displayIdx !== null ? `Page ${displayIdx + 1}` : "Page removed";
                const active = mark.thread.id === activeMarkId;
                return (
                  <button
                    key={mark.thread.id}
                    type="button"
                    role="listitem"
                    className="pdf-ws-card"
                    data-active={active ? "true" : undefined}
                    onClick={() => onSelectMark(mark)}
                  >
                    <div className="pdf-ws-card-head">
                      <span className="pdf-ws-card-who">
                        {avatarSeed ? (
                          <Identicon seed={avatarSeed} className="pdf-ws-card-avatar" />
                        ) : null}
                        <b>{author}</b>
                      </span>
                      <small>{pageLabel}</small>
                    </div>
                    <p className="pdf-ws-card-body">{body}</p>
                  </button>
                );
              })
            )}
          </div>
          {sendFooter ? <div className="pdf-ws-comments-foot">{sendFooter}</div> : null}
        </div>
      </WholeScreenRightTab>

      <WholeScreenRightTab
        id="marks"
        label="Marks"
        badge={annotations.length > 0 ? annotations.length : null}
        order={1}
      >
        <div className="pdf-ws-drawer-list" role="list" aria-label="PDF marks">
          {marksByPage.length === 0 ? (
            <p className="pdf-ws-empty">
              No highlights or notes on this PDF yet.
            </p>
          ) : (
            marksByPage.map(({ pageIdx, summary }) => (
              <button
                key={pageIdx}
                type="button"
                role="listitem"
                className="pdf-ws-mark-row"
                data-active={pageIdx === activePageIdx ? "true" : undefined}
                onClick={() => onSelectPage(pageIdx)}
              >
                <span className="pdf-ws-mark-page">
                  <Highlighter size={13} aria-hidden="true" />
                  <b>Page {pageIdx + 1}</b>
                </span>
                <small>{summary}</small>
              </button>
            ))
          )}
        </div>
      </WholeScreenRightTab>
    </>
  );
}
