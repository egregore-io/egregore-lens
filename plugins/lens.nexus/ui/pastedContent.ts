// The Claude Code harness wraps text it injects into a user turn (Nexus bus
// batches, pasted text) in a paste envelope:
//
//   <pasted_content id="7be1">
//   …the pasted text…
//   </pasted_content id="7be1">
//
// The close repeats the opener's attributes (not valid XML or HTML), and the
// id varies. The envelope is transport framing, never the user's content, so
// an agent session lane draws what is inside it. Display only: nothing here
// changes what is sent to an agent.

const OPEN = /<pasted_content((?:\s+[\w:-]+\s*=\s*"[^"]*")*)\s*>/g;
const ANY_TAG = /<\/?pasted_content(?:\s+[\w:-]+\s*=\s*"[^"]*")*\s*>/g;

/** Cheap guard: does the text carry a paste envelope tag at all? */
export function hasPastedContentWrapper(text: string): boolean {
  return text.includes("<pasted_content") || text.includes("</pasted_content");
}

/** The close for an opener with `attrs`: `</pasted_content>` or the close
 * that repeats the opener's attributes exactly (whitespace-insensitive). */
function findClose(text: string, from: number, attrs: string): { start: number; end: number } | null {
  const wanted = attrs.trim().replace(/\s+/g, " ");
  const close = /<\/pasted_content((?:\s+[\w:-]+\s*=\s*"[^"]*")*)\s*>/g;
  close.lastIndex = from;
  for (let match = close.exec(text); match; match = close.exec(text)) {
    const got = match[1]!.trim().replace(/\s+/g, " ");
    if (!got || got === wanted) return { start: match.index, end: match.index + match[0].length };
  }
  return null;
}

/**
 * The text with every paste envelope removed and its contents kept in place.
 * Text before and after an envelope stays. A newline just inside an envelope
 * belongs to the framing and goes with it; a stray envelope tag (one with no
 * partner, as in a cut-off turn) is dropped too, so no envelope markup is
 * ever drawn. The result is trimmed only when an envelope was removed.
 */
export function unwrapPastedContent(text: string): string {
  if (!hasPastedContentWrapper(text)) return text;
  let out = "";
  let cursor = 0;
  OPEN.lastIndex = 0;
  for (let open = OPEN.exec(text); open; open = OPEN.exec(text)) {
    const innerStart = open.index + open[0].length;
    const close = findClose(text, innerStart, open[1] ?? "");
    if (!close) continue;
    let inner = text.slice(innerStart, close.start);
    inner = inner.replace(/^[ \t]*\r?\n/, "").replace(/\r?\n[ \t]*$/, "");
    out += text.slice(cursor, open.index) + inner;
    cursor = close.end;
    OPEN.lastIndex = close.end;
  }
  out += text.slice(cursor);
  return out.replace(ANY_TAG, "").trim();
}
