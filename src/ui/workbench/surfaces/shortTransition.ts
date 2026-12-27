import { openingTiming, shortTiming } from "./openingTiming";

const ringCenter = .433;
const clamp = (x: number) => Math.min(1, Math.max(0, x));
const smooth = (x: number) => x ** 3 * (x * (6 * x - 15) + 10);

// Start with the three sections visible and finish the same focus motion at the snap.
export function shortFocus(t: number) {
  return .72 + (openingTiming.shutter - .72) * clamp(t / shortTiming.shutter);
}

export function shortTransition(t: number, out: number, width: number, height: number,
  bounds: DOMRect, mark: DOMRect | null, schedule: typeof shortTiming | typeof openingTiming = shortTiming) {
  const target = mark && mark.width > 0 && mark.height > 0 ? mark : null;
  const endHeight = target ? Math.min(target.width, target.height) : height;
  const h = height + (endHeight - height) * out;
  const left = (bounds.width - width) / 2;
  const top = (bounds.height - height) / 2;
  const x = target ? target.left - bounds.left + target.width / 2 - ringCenter * endHeight : left;
  const y = target ? target.top - bounds.top + target.height / 2 - endHeight / 2 : top;
  const progress = clamp((t - schedule.transition) / (schedule.end - schedule.transition));
  return {
    x: left + (x - left) * out,
    y: top + (y - top) * out,
    height: h,
    word: 1 - smooth(clamp(out / .4)),
    opacity: target ? 1 : 1 - clamp((out - .6) / .4),
    reveal: smooth(clamp(progress / .73)),
    lines: 1 - smooth(clamp(out / .7)),
  };
}
