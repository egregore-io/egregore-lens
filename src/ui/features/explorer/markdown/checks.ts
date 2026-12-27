/** Check boxes of a Markdown text, found by their line. */
const BOX = /^((?:[ \t]*>)*[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)+\[)([ xX])\](?=[ \t]+(\S.*)$)/;

export type Box = Readonly<{ /** Where its one character is. */ at: number; checked: boolean; words: string }>;

type Line = Readonly<{ from: number; text: string }>;

function linesOf(text: string): Line[] {
  const lines: Line[] = [];
  let from = 0;
  for (const part of text.split(/(\r\n|\r|\n)/)) {
    if (/^[\r\n]+$/.test(part)) from += part.length;
    else {
      lines.push({ from, text: part });
      from += part.length;
    }
  }
  return lines;
}

function boxOf(line: Line | undefined): Box | null {
  const found = line && BOX.exec(line.text);
  return found ? { at: line.from + found[1]!.length, checked: found[2] !== " ", words: found[3]!.trim() } : null;
}

/** The box on a line (counted from 1), or null when it has none. */
export function boxOnLine(text: string, line: number): Box | null {
  return boxOf(linesOf(text)[line - 1]);
}

export function setBox(text: string, box: Box, checked: boolean): string {
  return text.slice(0, box.at) + (checked ? "x" : " ") + text.slice(box.at + 1);
}

/**
 * The same item in a text that may have changed since `shown`. Whether boxes
 * are ticked does not count. Found by its place where everything above or
 * below it is as it was, else by its own words when only one item has them;
 * null when neither proves it.
 */
export function sameBox(shown: string, line: number, now: string): Box | null {
  const plain = ({ text }: Line) => text.replace(BOX, "$1 ]");
  const before = linesOf(shown);
  const after = linesOf(now);
  const wanted = before[line - 1];
  if (!boxOf(wanted)) return null;
  const old = before.map(plain);
  const fresh = after.map(plain);
  const least = Math.min(old.length, fresh.length);
  let head = 0;
  while (head < least && old[head] === fresh[head]) head += 1;
  if (line <= head) return boxOf(after[line - 1]);
  let tail = 0;
  while (tail < least && old[old.length - 1 - tail] === fresh[fresh.length - 1 - tail]) tail += 1;
  const fromEnd = old.length - line;
  if (fromEnd < tail) return boxOf(after[after.length - 1 - fromEnd]);
  const words = old[line - 1];
  const places = fresh.flatMap((text, i) => (text === words ? [i] : []));
  return places.length === 1 && old.filter((text) => text === words).length === 1 ? boxOf(after[places[0]!]) : null;
}
