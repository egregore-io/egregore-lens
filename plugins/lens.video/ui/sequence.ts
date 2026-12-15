import { contains, FRAMES, type Span } from "./cut";

export type Sequence = { clips: Span[]; markers: number[] };
export const initialSequence = (): Sequence => ({
  clips: [{ start: 0, end: 210 }, { start: 210, end: 510 }, { start: 510, end: 930 },
    { start: 930, end: 1140 }, { start: 1140, end: FRAMES }], markers: [990],
});
export const lengthOf = ({ clips }: Sequence) => clips.reduce((n, c) => n + c.end - c.start, 0);

export function sourceFrame({ clips }: Sequence, f: number) {
  if (f < 0) return -1;
  for (const c of clips) {
    if (f < c.end - c.start) return c.start + f;
    f -= c.end - c.start;
  }
  return -1;
}

export function indexOfSource({ clips }: Sequence, source: number) {
  let offset = 0;
  for (const c of clips) {
    if (contains(c, source)) return offset + source - c.start;
    offset += c.end - c.start;
  }
  return -1;
}

export function mapSpan(before: Sequence, after: Sequence, { start, end }: Span): Span | null {
  for (; start < end; start++) {
    const left = indexOfSource(after, sourceFrame(before, start));
    if (left < 0) continue;
    for (; end > start; end--) {
      const right = indexOfSource(after, sourceFrame(before, end - 1));
      if (right >= 0) return { start: left, end: right + 1 };
    }
  }
  return null;
}

export function splitAt(seq: Sequence, f: number): Sequence {
  const source = sourceFrame(seq, f);
  const clip = seq.clips.find(c => c.start < source && source < c.end);
  if (!clip) return seq;
  return { ...seq, clips: seq.clips.flatMap(c => c !== clip ? [c] :
    [{ ...c, end: source }, { ...c, start: source }]) };
}

export function trim(seq: Sequence, range: Span, remove: boolean): Sequence {
  const split = splitAt(splitAt(seq, range.start), range.end);
  const clips = split.clips.filter(c => contains(range, indexOfSource(seq, c.start)) !== remove);
  if (!clips.length || clips.length === seq.clips.length && clips.every((c,i) => c === seq.clips[i])) return seq;
  const next = { clips, markers: [] as number[] };
  next.markers = seq.markers.map(f => indexOfSource(next, sourceFrame(seq, f))).filter(n => n >= 0);
  return next;
}
