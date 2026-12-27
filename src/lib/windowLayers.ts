// The layers that can lie over the whole window. Only fixed names may enter a
// log: what a layer shows may be the person's own content.
export const windowLayers = [
  // One place each first, then the frames they share.
  ".agent-setup-overlay", ".lens-assoc-modal-backdrop", ".lens-create-project-overlay",
  ".lens-header-session-overlay", ".lens-page-history-overlay", ".lens-page-sheet-overlay",
  ".lens-refoverlay-layer", ".lens-roles-dialog-backdrop",
  ".lens-scaffold-task-modal-overlay", ".lens-settings-overlay",
  ".lens-ticket-close-backdrop", ".lens-ticket-popup-layer", ".nerve-commit-overlay",
  ".nerve-nav-overlay", ".nerve-table-overlay", ".nr-review-overlay",
  ".nx-ns-sheet-backdrop", ".nx-vendor-view", ".tm-dialog-backdrop",
  ".lens-overlay-band", ".lens-dialog-frame-overlay", ".lens-floating-surface-layer",
  ".lens-floating-surface", ".lens-tile-maximized-layer", ".lens-chat-shell-hydration-layer",
  ".lens-more-scrim", ".lens-files-scrim", ".lens-phone-sheet-overlay",
  "[data-lens-opening]", "[data-radix-popper-content-wrapper]", "[data-behind-maximized]",
  "[data-narrow-overlay]", "[data-surface-id]",
];
const overlayKinds = new Set([
  "command-palette", "session-search", "create-project", "ticket-popup",
  "reference-overlay", "overview-decision", "usage-quick-view", "chat-image-gallery",
]);

export function layerName(target: Element): string {
  const layer = target.closest(windowLayers.join(","));
  const kind = layer?.getAttribute("data-overlay-kind");
  if (kind && overlayKinds.has(kind)) return kind;
  return windowLayers.find(selector => layer?.matches(selector)) ?? "other";
}

/** Menus and dialogs that keep the rest of the page from being pressed, on purpose. */
const modal = [
  "dialog[open]", '[aria-modal="true"]', '[role="alertdialog"]',
  '[role="menu"][data-state="open"]', '[role="listbox"][data-state="open"]',
  // A preview or popover (it stands at a side of something) leaves the page alone.
  '[role="dialog"][data-state="open"]:not([data-side])',
  // Radix writes this on every part that holds the lock on the page, also while it goes away.
  '[data-state][style*="pointer-events: auto"]',
].join(",");

export function modalLayers(): Element[] {
  return [...document.querySelectorAll(modal)].filter(layer => !layer.closest("[hidden], [inert]"));
}

/** Why nobody can see this open menu, or null. Dialogs are never judged. */
export function unseenMenu(layer: Element): "empty" | "outside" | "hidden" | "covered" | null {
  if (!layer.matches('[role="menu"], [role="listbox"]')) return null;
  const box = layer.getBoundingClientRect();
  if (box.width < 2 || box.height < 2) return "empty";
  const left = Math.max(box.left, 0), top = Math.max(box.top, 0);
  const right = Math.min(box.right, innerWidth), bottom = Math.min(box.bottom, innerHeight);
  if (right - left < 2 || bottom - top < 2) return "outside";
  if (layer.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) return "hidden";
  for (const x of [0.1, 0.5, 0.9]) for (const y of [0.1, 0.5, 0.9]) {
    if (layer.contains(document.elementFromPoint(left + (right - left) * x, top + (bottom - top) * y))) return null;
  }
  return "covered";
}
