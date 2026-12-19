// Page comments mounted on every Nerve Center page through the page's comments
// slot (pageSlots.ts): one PageCommentsProvider around the page, the file owner
// chip in its top bar, the comment layer around the drawn body and a comment
// frame around each drawn block. The page decides where each goes, and mounts
// only the scope and the chip in Edit and where comments are off (C-071).
import { lazy, Suspense, useMemo } from "react";
import {
  registerPageCommentsSlot,
  type PageBlockAnchor,
  type PageBlockFrameSlotProps,
  type PageCommentsBodySlotProps,
  type PageCommentsScopeSlotProps,
  type PageOwnerSlotProps,
} from "../pageSlots";
import { tightRange, type PageCommentBlock } from "./pageCommentBlocks";

// T-1875: Keep PageComments (and the ~286 kB comments/ feature tree) out of
// the cold-boot main-*.js chunk until a Nerve Center page actually mounts.
const LazyPageCommentsProvider = lazy(() =>
  import("./PageComments").then((m) => ({ default: m.PageCommentsProvider })),
);
const LazyPageOwnerChip = lazy(() =>
  import("./PageComments").then((m) => ({ default: m.PageOwnerChip })),
);
const LazyPageCommentsLayer = lazy(() =>
  import("./PageComments").then((m) => ({ default: m.PageCommentsLayer })),
);
const LazyPageCommentBlockFrame = lazy(() =>
  import("./PageComments").then((m) => ({ default: m.PageCommentBlockFrame })),
);

/** The page's drawn blocks as comment blocks: the page's own ids, ranges trimmed to their text. */
export function pageCommentBlocksFromAnchors(source: string, anchors: readonly PageBlockAnchor[]): PageCommentBlock[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: PageCommentBlock[] = [];
  for (const anchor of anchors) {
    const range = tightRange(lines, anchor.range);
    if (!range) continue;
    blocks.push(
      anchor.kind === "component"
        ? { id: anchor.id, range, kind: "component", ...(anchor.tag ? { tag: anchor.tag } : {}) }
        : { id: anchor.id, range, kind: "markdown" },
    );
  }
  return blocks;
}

// The slot's fallbackOwner is not used: the backend reads the page's header
// author itself, so a cleared owner is told apart from one never set. The
// header author of the revision shown checks that reading is current.
function PageCommentsScope({ projectId, pagePath, source, blocks, enabled, onPageChanged, pageAuthor, readRevision, legacySelection, children }: PageCommentsScopeSlotProps) {
  const commentBlocks = useMemo(() => pageCommentBlocksFromAnchors(source, blocks), [blocks, source]);
  return (
    <Suspense fallback={<>{children}</>}>
      <LazyPageCommentsProvider
        pagePath={pagePath}
        projectId={projectId}
        source={source}
        blocks={commentBlocks}
        enabled={enabled}
        onPageChanged={onPageChanged}
        pageAuthor={pageAuthor}
        readRevision={readRevision}
        legacySelection={legacySelection}
      >
        {children}
      </LazyPageCommentsProvider>
    </Suspense>
  );
}

function PageCommentsOwnerChip({ projectId, pagePath, fallbackOwner }: PageOwnerSlotProps) {
  return (
    <Suspense fallback={null}>
      <LazyPageOwnerChip projectId={projectId} pagePath={pagePath} fallbackOwner={fallbackOwner} />
    </Suspense>
  );
}

function PageCommentsBody({ children }: PageCommentsBodySlotProps) {
  return (
    <Suspense fallback={<>{children}</>}>
      <LazyPageCommentsLayer>{children}</LazyPageCommentsLayer>
    </Suspense>
  );
}

function PageCommentsBlockFrame({ block, children }: PageBlockFrameSlotProps) {
  return (
    <Suspense fallback={<>{children}</>}>
      <LazyPageCommentBlockFrame blockId={block.id}>{children}</LazyPageCommentBlockFrame>
    </Suspense>
  );
}

/** Mounts page comments on every Nerve Center page; returns the unmount. Call once. */
export function registerPageComments(): () => void {
  return registerPageCommentsSlot({
    Scope: PageCommentsScope,
    OwnerChip: PageCommentsOwnerChip,
    Body: PageCommentsBody,
    BlockFrame: PageCommentsBlockFrame,
  });
}
