/**
 * The track tabs scroll sideways when they do not fit (hand check 2026-11-25:
 * at 1100 px the active "All tasks" sat cut at the right edge). This keeps the
 * active tab whole in view, with a little room past it, and marks which edges
 * have more tabs beyond them (`data-more`: start, end or both) for the fade.
 */
const ROOM = 24;

export function keepActiveTabInView(strip: HTMLElement): void {
  const max = Math.max(0, strip.scrollWidth - strip.clientWidth);
  const active = strip.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
  if (active && max > 0) {
    const start = active.offsetLeft;
    const end = start + active.offsetWidth;
    let next = strip.scrollLeft;
    if (start < next) next = start - ROOM;
    else if (end > next + strip.clientWidth) next = end - strip.clientWidth + ROOM;
    next = Math.min(max, Math.max(0, next));
    if (next !== strip.scrollLeft) strip.scrollLeft = next;
  }
  markEdges(strip);
}

export function markEdges(strip: HTMLElement): void {
  const max = Math.max(0, strip.scrollWidth - strip.clientWidth);
  const atStart = strip.scrollLeft <= 1;
  const atEnd = strip.scrollLeft >= max - 1;
  const more = max <= 1 ? undefined : atStart ? "end" : atEnd ? "start" : "both";
  if (more) strip.dataset.more = more;
  else delete strip.dataset.more;
}
