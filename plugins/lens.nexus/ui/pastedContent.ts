// The Claude Code harness wraps text it injects into a user turn (Nexus bus
// batches, pasted text) in a paste envelope, each tag on its own line:
//
//   <pasted_content id="7be1">
//   …the pasted text…
//   </pasted_content id="7be1">
//
// The close repeats the opener's id (not valid XML or HTML). The envelope is
// transport framing, never the user's content, so an agent session lane
// draws what is inside it. Display only: nothing here changes what is sent
// to an agent.
//
// Only a well-formed envelope is removed: an opening line that is exactly
// `<pasted_content id="X">` and a later closing line that is exactly
// `</pasted_content id="X">` with the same id (surrounding spaces or tabs on
// those lines allowed), matched like brackets so a nested envelope with the
// same id stays inside. Exactly that pair of lines goes; everything between
// them is kept byte for byte, and text outside them stays where it was. A
// tag anywhere else (mid-sentence, unclosed, a close with another id, a
// bare tag without an id) leaves the turn exactly as typed.

const OPEN_LINE = /^[ \t]*<pasted_content id="([^"\r\n]+)">[ \t]*$/;

function lineBody(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/** Cheap guard: could the text hold a paste envelope at all? */
export function hasPastedContentWrapper(text: string): boolean {
  return text.includes("<pasted_content id=");
}

/** The text with every well-formed paste envelope removed, or the text
 * unchanged (the same string) when it holds none. */
export function unwrapPastedContent(text: string): string {
  if (!hasPastedContentWrapper(text)) return text;
  const lines = text.split("\n");
  // Each output piece is a run of source lines, marked inside or outside an
  // envelope; whitespace-only runs outside, at the turn's edges, are framing.
  const pieces: Array<{ lines: string[]; inside: boolean }> = [];
  let removed = false;
  let index = 0;
  while (index < lines.length) {
    const open = OPEN_LINE.exec(lineBody(lines[index]!));
    if (open) {
      const id = open[1]!;
      const openTag = `<pasted_content id="${id}">`;
      const closeTag = `</pasted_content id="${id}">`;
      let depth = 1;
      let close = -1;
      for (let at = index + 1; at < lines.length; at += 1) {
        const body = lineBody(lines[at]!).trim();
        if (body === openTag) depth += 1;
        else if (body === closeTag && --depth === 0) {
          close = at;
          break;
        }
      }
      if (close >= 0) {
        const inner = lines.slice(index + 1, close);
        // The line break that ends the inside belongs to the closing line.
        if (inner.length > 0) inner[inner.length - 1] = lineBody(inner[inner.length - 1]!);
        pieces.push({ lines: inner, inside: true });
        removed = true;
        index = close + 1;
        continue;
      }
    }
    const last = pieces[pieces.length - 1];
    if (last && !last.inside) last.lines.push(lines[index]!);
    else pieces.push({ lines: [lines[index]!], inside: false });
    index += 1;
  }
  if (!removed) return text;
  const blank = (piece: { lines: string[]; inside: boolean }) =>
    !piece.inside && piece.lines.every((line) => line.trim() === "");
  while (pieces.length > 0 && blank(pieces[0]!)) pieces.shift();
  while (pieces.length > 0 && blank(pieces[pieces.length - 1]!)) pieces.pop();
  // Outside text keeps its own spacing, less the blank lines that only
  // separated it from a removed envelope at the turn's edge.
  if (pieces.length > 0 && !pieces[0]!.inside) {
    const first = pieces[0]!.lines;
    while (first.length > 0 && first[0]!.trim() === "") first.shift();
  }
  const tail = pieces[pieces.length - 1];
  if (tail && !tail.inside) {
    while (tail.lines.length > 0 && tail.lines[tail.lines.length - 1]!.trim() === "") tail.lines.pop();
  }
  return pieces.map((piece) => piece.lines.join("\n")).join("\n");
}
