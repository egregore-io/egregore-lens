import { recordPerfTrace } from "@/ui/dev/perfTrace";

export function distanceFromBottomPx(el: HTMLElement): number {
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

export function writeDistanceFromBottom(
  el: HTMLElement,
  distance: number,
  reason: string,
): number {
  const max = Math.max(0, el.scrollHeight - el.clientHeight);
  const nextDistance = Math.max(0, Math.min(max, distance));
  const nextScrollTop = max - nextDistance;
  if (Math.abs(el.scrollTop - nextScrollTop) >= 1) {
    recordPerfTrace("codexChat.scrollWrite", Math.abs(el.scrollTop - nextScrollTop), {
      reason,
      distance: Math.round(nextDistance),
      max: Math.round(max),
    });
  }
  el.scrollTop = nextScrollTop;
  return nextDistance;
}

export function elScrollTop(el: HTMLElement | null): number {
  return el?.scrollTop ?? 0;
}
