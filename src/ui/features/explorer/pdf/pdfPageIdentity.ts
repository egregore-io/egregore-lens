import type { PdfPageItem } from "./pdfDocumentModel";

const NON_SOURCE_PAGE_KEY_PREFIX = "pdf-page:";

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
