// Page slots (iteration 6, T-808): where other lanes plug into a Nerve Center page
// without editing the page's files.
//
// - pageCommentsSlot (lane A4, rows C-056 to C-058): the owner chip in the page's top
//   bar, the comment margin beside the page, and an optional action on every block
//   (the hover "comment on this block" button). Each part gets the page's absolute
//   path (comment subject `file`) and its blocks with their source lines. A slot
//   that shares state across the page also gets a Scope around the whole page
//   (header and body), a Body around the drawn page, and a BlockFrame around each
//   drawn block. On a page that turns comments off only Scope and OwnerChip mount.
// - pageHistoryDoor (lane B2, row C-052): the "updated …" button in the byline.
//
// Register once from the owning module; the page reads the latest registration.
// Until something registers, the page shows its own fallback (the frontmatter owner,
// shown like an owner chip; a plain "updated …" label; no margin).
import { useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import type { PageSourceRange, ParsedPage } from "./pageFormat/types";

/** One top-level block of a rendered page, as a comment anchor. */
export type PageBlockAnchor = Readonly<{
  /** Stable while the block's lines do not move: `markdown:12-14` or `TicketClose:16-18`. */
  id: string;
  kind: "markdown" | "component";
  /** The component tag, for a component block. */
  tag?: string;
  /** 1-based inclusive lines in the page file (subject `file` startLine/endLine). */
  range: PageSourceRange;
  /** The block's first source line, trimmed: the anchor text comments relocate by. */
  anchorText: string;
}>;

export type PageOwnerSlotProps = Readonly<{
  projectId: string;
  /** Absolute path of the page file. */
  pagePath: string;
  /** Frontmatter `owner`, else `author`: shown only when the file has no owner yet. */
  fallbackOwner?: string;
}>;

export type PageMarginSlotProps = Readonly<{
  projectId: string;
  pagePath: string;
  pageSlug: string;
  /** The document kind the index files it under ("plans", "docs", "reports"). */
  kind: string;
  page: ParsedPage;
  /** The page's source as read (comments relocate against it). */
  source: string;
  blocks: readonly PageBlockAnchor[];
  mode: "read" | "edit";
  /** False when the page turns comments off (frontmatter `comments: off`). */
  commentsEnabled: boolean;
  fallbackOwner?: string;
  /** The rendered element of a block (`[data-page-block="<id>"]`), to line the margin up. */
  getBlockElement(id: string): HTMLElement | null;
}>;

export type PageBlockActionSlotProps = Readonly<{
  projectId: string;
  pagePath: string;
  block: PageBlockAnchor;
  commentsEnabled: boolean;
}>;

export type PageCommentsScopeSlotProps = Readonly<{
  projectId: string;
  pagePath: string;
  /** The page's source as read; block ranges count its lines. */
  source: string;
  /** The parts the page draws (a part that draws nothing is left out). */
  blocks: readonly PageBlockAnchor[];
  fallbackOwner?: string;
  /** False in Edit and on a page that turns comments off; the owner chip still shows. */
  enabled: boolean;
  /** The page changed on disk under its comments: read it again. */
  onPageChanged?: () => void;
  /** The header `author:` of the revision shown (null: none); the owner read must agree with it. */
  pageAuthor?: string | null;
  readRevision?: () => Promise<string | null>;
  legacySelection?: boolean;
  children: ReactNode;
}>;

export type PageCommentsBodySlotProps = Readonly<{ children: ReactNode }>;

export type PageBlockFrameSlotProps = Readonly<{ block: PageBlockAnchor; children: ReactNode }>;

export type PageCommentsSlot = Readonly<{
  /** Around the whole page (header and body), so the chip and the body share one state. */
  Scope?: ComponentType<PageCommentsScopeSlotProps>;
  /** Around the drawn page body (Read only, comments on). */
  Body?: ComponentType<PageCommentsBodySlotProps>;
  /** Around each drawn top-level block (Read only, comments on). */
  BlockFrame?: ComponentType<PageBlockFrameSlotProps>;
  OwnerChip?: ComponentType<PageOwnerSlotProps>;
  Margin?: ComponentType<PageMarginSlotProps>;
  BlockAction?: ComponentType<PageBlockActionSlotProps>;
}>;

export type PageHistoryDoorProps = Readonly<{
  projectId: string;
  kind: string;
  slug: string;
  pagePath: string;
  updatedAt: number;
  triggerRef?: React.RefObject<HTMLButtonElement>;
  /** Current saved source and its guard. Never pass an unsaved draft as current. */
  current?: Readonly<{
    source: string;
    sha256?: string;
    blocked?: string;
    reviewable?: boolean;
    restore?(content: string, expectedSha256: string): Promise<void>;
  }>;
  /** The text the page would show ("updated 12m ago"); the door draws it. */
  label: ReactNode;
}>;

function createSlot<T>() {
  let value: T | null = null;
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((listener) => listener());
  return {
    register(next: T): () => void {
      value = next;
      emit();
      return () => {
        if (value === next) {
          value = null;
          emit();
        }
      };
    },
    get: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const commentsSlot = createSlot<PageCommentsSlot>();
const historyDoorSlot = createSlot<ComponentType<PageHistoryDoorProps>>();

/** Lane A4: plug the owner chip, the comment margin and block actions into every page. */
export function registerPageCommentsSlot(slot: PageCommentsSlot): () => void {
  return commentsSlot.register(slot);
}

export function usePageCommentsSlot(): PageCommentsSlot | null {
  return useSyncExternalStore(commentsSlot.subscribe, commentsSlot.get, commentsSlot.get);
}

/** Lane B2: make the byline's "updated …" a door to the page's history. */
export function registerPageHistoryDoor(door: ComponentType<PageHistoryDoorProps>): () => void {
  return historyDoorSlot.register(door);
}

export function usePageHistoryDoor(): ComponentType<PageHistoryDoorProps> | null {
  return useSyncExternalStore(historyDoorSlot.subscribe, historyDoorSlot.get, historyDoorSlot.get);
}
