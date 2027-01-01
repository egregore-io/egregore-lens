/** The measures of the pile of folders, in pixels. */
export const TAB = 32;
export const STEP = 36;
export const EDIT_STEP = 38;
export const ROW = 50;
/** What the last folder needs: its tab and its foot. */
const LAST = 84;
const LAST_AT_MOST = 148;
/** Folders side by side need this much room for three tabs. */
export const NARROW = 372;

export type Pile = Readonly<{
  /** How many rows the raised folder shows. */
  rows: number;
  /** By how much the raised folder pushes the next ones down. */
  push: number;
  /** The height of a whole folder. */
  deep: number;
  /** How many of the windows have a folder of their own. The others lie in "More". */
  own: number;
  folders: number;
  /** How much of the last folder can be seen while another one is raised. */
  end: number;
  height: number;
}>;

/**
 * The pile is never higher than its room: a raised folder shows fewer rows
 * first, then the windows that do not fit share the last folder.
 */
export function measurePile(windows: number, room: number): Pile {
  let rows = 3;
  let push = 0;
  let fit = 0;
  for (; rows > 0; rows -= 1) {
    push = TAB + 8 + ROW * rows;
    fit = Math.floor((room - LAST - push) / STEP) + 1;
    if (fit >= Math.min(windows, 4) || rows === 1) break;
  }
  fit = Math.max(2, fit);
  const all = windows <= fit;
  const folders = all ? windows : fit;
  const above = (folders - 1) * STEP + push;
  const end = Math.max(LAST, Math.min(LAST_AT_MOST, room - above));
  return { rows, push, deep: push + LAST, own: all ? windows : fit - 1, folders, end, height: above + end };
}

/** By how much the pile gets shorter while its last folder is raised. */
export const spareWhenLastIsUp = (pile: Pile) => pile.end - LAST;

export type TabSlot = Readonly<{ first: boolean; last: boolean; left: number; width: number }>;

/** The tabs lie beside each other in turn, each a little wider than its share: the next one lies lower. */
export function tabSlot(index: number, width: number, narrow: boolean): TabSlot {
  const inTurn = narrow ? 2 : 3;
  const seat = index % inTurn;
  const tab = width * (narrow ? 0.53 : 0.385);
  return { first: seat === 0, last: seat === inTurn - 1, left: (seat * (width - tab)) / (inTurn - 1), width: tab };
}

/** The outline of a folder with its tab. */
export function folderOutline(slot: TabSlot, width: number, deep: number): string {
  const slope = 11;
  const corner = 13;
  const top = 0.5;
  const body = TAB + top;
  const right = slot.left + slot.width;
  const start = slot.first
    ? `M.5 ${deep}V${corner}Q.5 ${top} ${corner} ${top}`
    : `M.5 ${deep}V${body + corner}Q.5 ${body} ${corner} ${body}H${slot.left - slope}` +
      `C${slot.left - 2} ${body} ${slot.left + 1} ${top} ${slot.left + slope + 3} ${top}`;
  return start + (slot.last
    ? `H${width - corner}Q${width - 0.5} ${top} ${width - 0.5} ${corner}V${deep}`
    : `H${right - slope - 3}C${right - 1} ${top} ${right + 2} ${body} ${right + slope} ${body}` +
      `H${width - corner}Q${width - 0.5} ${body} ${width - 0.5} ${body + corner}V${deep}`);
}

export type Fitted<Entry> = Readonly<{ /** How many rows the one in front shows. */ rows: number; own: readonly Entry[]; /** Those that do not fit. */ more: readonly Entry[] }>;

/** For themes with a form of their own: fewer rows first, then the windows that do not fit share the last place. */
export function fitWindows<Entry>(entries: readonly Entry[], room: number, step: number, around: number, beside = false): Fitted<Entry> {
  let rows = 3, fit = 0;
  for (; rows > 0; rows -= 1) {
    const front = around + rows * ROW;
    fit = Math.floor((beside ? room : room - front) / step) + (beside ? 0 : 1);
    if (rows === 1 || (front <= room && fit >= Math.min(entries.length, 4)) || (beside && front <= room)) break;
  }
  fit = Math.max(2, fit);
  const own = entries.length <= fit ? entries : entries.slice(0, fit - 1);
  return { rows, own, more: entries.slice(own.length) };
}
