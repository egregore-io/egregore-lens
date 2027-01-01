import { ArrowLeft, ArrowRight } from "lucide-react";

/** Back and Forward inside one pane. A side without a step to go is null. */
export type PaneWalk = Readonly<{
  back: (() => void) | null;
  forward: (() => void) | null;
}>;

export const NO_WALK: PaneWalk = { back: null, forward: null };

export function WalkButtons({ walk, blocked = false, className }: { walk: PaneWalk; blocked?: boolean; className: string }) {
  return (
    <>
      <button type="button" className={className} aria-label="Back" title="Back, Alt+Left"
        disabled={blocked || !walk.back} onClick={walk.back ?? undefined}>
        <ArrowLeft aria-hidden="true" />
      </button>
      <button type="button" className={className} aria-label="Forward" title="Forward, Alt+Right"
        disabled={blocked || !walk.forward} onClick={walk.forward ?? undefined}>
        <ArrowRight aria-hidden="true" />
      </button>
    </>
  );
}

/**
 * Alt+Left and Alt+Right in a pane that has its own steps. Also with no step
 * left: the key was meant for the pane, not for Lens. True when it was one of them.
 */
export function walkByKey(event: KeyboardEvent, walk: PaneWalk): boolean {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return false;
  const target = event.target as HTMLElement;
  // There the same keys move by words.
  if (target.isContentEditable || target.closest?.("input, textarea, select, [contenteditable='true'], [role='textbox']")) return false;
  event.preventDefault();
  (event.key === "ArrowLeft" ? walk.back : walk.forward)?.();
  return true;
}
