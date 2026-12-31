/** What a theme draws behind a page goes along when the page gets another width. The page has its new width at once,
 * and a picture that only had that one would leave bare ground beside it, or start in another place. */
import type { LaidOnce } from "./laidOnce";
import { moving } from "./moving";

const PICTURE = ".lens-picture";
type Span = Pick<DOMRect, "left" | "right" | "width">;
type Stood = { box: DOMRect; middle: number | null };
export type Pictures = Map<HTMLElement, Stood>;

/** Where the middle of what it shows stands: a theme can put it to one side. */
function middleOf(picture: Element): number | null {
  const drawing = picture.querySelector("svg");
  const stands = drawing?.getScreenCTM?.();
  const seen = drawing?.viewBox?.baseVal;
  return stands && seen?.width ? stands.a * (seen.x + seen.width / 2) + stands.e : null;
}

export const picturesIn = (plate: Element): Pictures => new Map([...plate.querySelectorAll<HTMLElement>(PICTURE)]
  .map((picture) => [picture, { box: picture.getBoundingClientRect(), middle: middleOf(picture) }] as const)
  .filter(([, { box }]) => box.width > 0));

/** The ones that fill the whole width of a plate, as wide as the wider plate of both and cut where the plate ends.
 * `held` is where the left end of the page is held at the start and at the end, without what happens here. */
export function carryPictures(laid: LaidOnce, plate: HTMLElement, from: Span, to: Span, before: Pictures, now: Pictures,
  held: readonly [number, number], timing: KeyframeAnimationOptions): HTMLElement[] {
  if (Math.abs(from.width - to.width) < 1) return [];
  const shrinks = from.width > to.width;
  const [wide, narrow] = shrinks ? [from, to] : [to, from];
  return [...now].flatMap(([picture, { box, middle }]) => {
    if (Math.abs(box.width - to.width) > 4) return [];
    const around: HTMLElement[] = [];
    for (let one = picture.parentElement; one && one !== plate; one = one.parentElement) around.push(one);
    // One that has more than it shows needs its bar and its place.
    if (around.some((one) => one.scrollHeight > one.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(one).overflowY))) return [];
    for (const one of around) laid.restyle(one, "overflow", "visible");
    laid.restyle(picture, "width", `${wide.width}px`);
    const stood = before.get(picture);
    const [inWide, inNarrow] = shrinks ? [stood, { box, middle }] : [{ box, middle }, stood];
    // A page that was not there before is asked how it looks in the other width.
    const drawn = inWide ?? { box: picture.getBoundingClientRect(), middle: middleOf(picture) };
    const off = drawn.middle === null ? wide.width / 2 : drawn.middle - drawn.box.left;
    const wanted = (inNarrow?.middle ?? (narrow.left + narrow.right) / 2) - off;
    // Never so far that it ends before the page does.
    const there = Math.min(narrow.left, Math.max(narrow.right - wide.width, wanted));
    const lefts = shrinks ? [from.left, there] : [there, to.left];
    laid.carry(picture, [lefts[0] - held[0], 0], [lefts[1] - held[1], 0], timing);
    const cuts = [from, to].map(({ left, right }, at) => `inset(0px ${lefts[at] + wide.width - right}px 0px ${left - lefts[at]}px)`);
    laid.moves.push(moving(picture.animate(cuts.map((clipPath) => ({ clipPath })), { ...timing, fill: "both" })));
    return [picture];
  });
}
