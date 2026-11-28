// Placement of the composer's "/" command list, which is drawn on
// document.body (T-522). Collision-aware: it keeps the list inside the
// window horizontally and flips below the input when the space above is
// too short. Pure, so the edges are testable without layout.

export type CommandMenuAnchor = { left: number; top: number; bottom: number };
export type CommandMenuViewport = { width: number; height: number };
export type CommandMenuPlacement = {
  left: number;
  width: number;
  maxHeight: number;
  side: "above" | "below";
  top?: number;
  bottom?: number;
};

export function placeCommandMenu(
  anchor: CommandMenuAnchor,
  viewport: CommandMenuViewport,
  options: { preferredWidth: number; maxHeight: number; desiredHeight: number; gap: number; margin: number },
): CommandMenuPlacement {
  const { gap, margin } = options;
  const width = Math.max(0, Math.min(options.preferredWidth, viewport.width - margin * 2));
  const left = Math.min(Math.max(anchor.left, margin), Math.max(margin, viewport.width - margin - width));
  const spaceAbove = Math.max(0, anchor.top - gap - margin);
  const spaceBelow = Math.max(0, viewport.height - anchor.bottom - gap - margin);
  const wanted = Math.min(options.desiredHeight, options.maxHeight);
  const above = spaceAbove >= wanted || spaceAbove >= spaceBelow;
  return above
    ? { side: "above", left, width, bottom: viewport.height - anchor.top + gap, maxHeight: Math.min(options.maxHeight, spaceAbove) }
    : { side: "below", left, width, top: anchor.bottom + gap, maxHeight: Math.min(options.maxHeight, spaceBelow) };
}
