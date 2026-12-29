import type { ReviewFile, ReviewMark, ReviewMarkPageRebind } from "@/runtime/types/reviews";
import type { PdfPageItem } from "./pdfDocumentModel";

const NON_SOURCE_PAGE_KEY_PREFIX = "pdf-page:";
export const REMOVED_PDF_PAGE_KEY = "pdf-page-removed";

export type PdfMarkPageRef = Readonly<{
  page: number;
  key?: string | null;
}>;

/**
 * Produces the canonical `{ page, key }` identity for a newly created PDF
 * comment anchor:
 * - Source pages bind to their 1-based original PDF page (`sourceIndex + 1`).
 * - Unsaved non-source pages (blank / inserted) bind to their stable
 *   `PdfPageItem.id` via `key` so they never collide with source page numbers
 *   and follow the page across reorders or detach cleanly if deleted.
 */
export function createPdfCommentAnchorPage(
  item: PdfPageItem,
  displayNumber: number,
): { page: number; key?: string } {
  if (item.origin === "source") {
    return { page: item.sourceIndex + 1 };
  }
  return {
    page: displayNumber,
    key: `${NON_SOURCE_PAGE_KEY_PREFIX}${item.id}`,
  };
}

/**
 * Single page-identity predicate shared by page pins, the floating comment
 * card, the whole-screen Comments drawer, and comment scroll-to-page jumps.
 */
export function markMatchesPageItem(
  ref: PdfMarkPageRef,
  item: PdfPageItem,
): boolean {
  if (ref.key === REMOVED_PDF_PAGE_KEY) {
    return false;
  }
  if (ref.key && ref.key.startsWith(NON_SOURCE_PAGE_KEY_PREFIX)) {
    return item.id === ref.key.slice(NON_SOURCE_PAGE_KEY_PREFIX.length);
  }
  return item.origin === "source" && item.sourceIndex === ref.page - 1;
}

/**
 * Resolves a persisted mark or draft anchor to its current 0-based display
 * index inside `pages`, or `null` if its page has been deleted.
 */
export function resolveMarkDisplayIndex(
  ref: PdfMarkPageRef,
  pages: readonly PdfPageItem[],
): number | null {
  const idx = pages.findIndex((item) => markMatchesPageItem(ref, item));
  return idx >= 0 ? idx : null;
}

/**
 * Computes the durable post-save `{ page, key }` for a mark when `savedPages`
 * is written to disk and becomes the new 1-based source pages `1..savedPages.length`.
 * - Surviving source and inserted/blank pages rebind to their new 1-based saved page (`key: null`).
 * - Deleted pages detach cleanly (`key: "pdf-page-removed"`) so they never reattach to an unrelated page.
 */
export function rebindMarkAfterStructuralSave(
  ref: PdfMarkPageRef,
  savedPages: readonly PdfPageItem[],
): { page: number; key: string | null } {
  if (ref.key === REMOVED_PDF_PAGE_KEY) {
    return { page: ref.page, key: REMOVED_PDF_PAGE_KEY };
  }
  const idx = resolveMarkDisplayIndex(ref, savedPages);
  if (idx !== null) {
    return { page: idx + 1, key: null };
  }
  return { page: ref.page, key: REMOVED_PDF_PAGE_KEY };
}

/**
 * Returns the minimal list of mark page rebinds required when `savedPages`
 * replaces the baseline PDF on disk.
 */
export function computeMarkRebindsForStructuralSave(
  marks: readonly ReviewMark[],
  savedPages: readonly PdfPageItem[],
  options?: { includeUnchanged?: boolean },
): ReviewMarkPageRebind[] {
  const includeUnchanged = options?.includeUnchanged === true;
  const rebinds: ReviewMarkPageRebind[] = [];
  for (const mark of marks) {
    const next = rebindMarkAfterStructuralSave(mark, savedPages);
    const currentKey = mark.key ?? null;
    if (includeUnchanged || next.page !== mark.page || next.key !== currentKey) {
      rebinds.push({
        threadId: mark.thread.id,
        page: next.page,
        key: next.key,
      });
    }
  }
  return rebinds;
}

/** Applies structural-save page rebinds to an in-memory ReviewFile snapshot. */
export function applyMarkRebindsToReviewFile(
  reviewFile: ReviewFile | null,
  rebinds: readonly ReviewMarkPageRebind[],
): ReviewFile | null {
  if (!reviewFile || rebinds.length === 0) return reviewFile;
  const byThreadId = new Map(rebinds.map((item) => [item.threadId, item]));
  let changed = false;
  const nextMarks = reviewFile.marks.map((mark) => {
    const rebind = byThreadId.get(mark.thread.id);
    if (!rebind) return mark;
    if (mark.page === rebind.page && (mark.key ?? null) === rebind.key) {
      return mark;
    }
    changed = true;
    return {
      ...mark,
      page: rebind.page,
      key: rebind.key,
    };
  });
  return changed ? { ...reviewFile, marks: nextMarks } : reviewFile;
}
