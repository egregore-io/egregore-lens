import type { ReviewSnapshotBounds } from "./captureReviewSnapshot";

function visiblePart(a: ReviewSnapshotBounds, b: ReviewSnapshotBounds): ReviewSnapshotBounds | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

/** Tight bounding rectangle of the visible document pages, not the shell around them. */
export function reviewSnapshotViewport(stage: HTMLElement, pageSelector: string) {
  const document = stage.ownerDocument;
  const windowBounds = {
    x: 0, y: 0, width: document.documentElement.clientWidth, height: document.documentElement.clientHeight,
  };
  const stageBounds = visiblePart(stage.getBoundingClientRect(), windowBounds);
  if (!stageBounds) return null;
  const pages = Array.from(stage.querySelectorAll(pageSelector)).flatMap((page) => {
    const bounds = visiblePart(page.getBoundingClientRect(), stageBounds);
    return bounds ? [bounds] : [];
  });
  if (pages.length === 0) return null;
  const x = Math.min(...pages.map((p) => p.x));
  const y = Math.min(...pages.map((p) => p.y));
  const right = Math.max(...pages.map((p) => p.x + p.width));
  const bottom = Math.max(...pages.map((p) => p.y + p.height));
  return {
    bounds: { x, y, width: right - x, height: bottom - y },
    hasVisiblePin(pin: HTMLElement) {
      const { x, y, width, height } = pin.getBoundingClientRect();
      return width > 0 && height > 0 && pages.some((p) => x + width / 2 >= p.x &&
        x + width / 2 < p.x + p.width && y + height / 2 >= p.y && y + height / 2 < p.y + p.height);
    },
  };
}

/** Allow the compositor one full paint with controls hidden before capturing. */
export async function withReviewSnapshotOverlay<T>(root: HTMLElement, take: () => Promise<T>): Promise<T> {
  root.setAttribute("data-review-snapshot-capturing", "true");
  try {
    const win = root.ownerDocument.defaultView;
    if (!win) throw new Error("The document is no longer visible.");
    await new Promise<void>((resolve) => {
      win.requestAnimationFrame(() => win.requestAnimationFrame(() => resolve()));
    });
    if (!root.isConnected) throw new Error("The document is no longer visible.");
    return await take();
  } finally {
    root.removeAttribute("data-review-snapshot-capturing");
  }
}
