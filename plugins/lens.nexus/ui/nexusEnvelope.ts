// Daemon openers use quoted attributes on one line. A partial opener cannot
// borrow the closing bracket of a later message.
const ATTRIBUTES = String.raw`(?:[ \t]+[\w-]+="[^"<\r\n]*")*[ \t]*`;
const BATCH_OPEN = new RegExp(`<nexus-batch(${ATTRIBUTES})>`, "y");
const CHILD_OPEN = new RegExp(`<nexus(${ATTRIBUTES})>`, "y");
const CHILD_CLOSE = "</nexus>";
// Discussion payloads are JSON. Markup inside a JSON string belongs to the payload.
const JSON_BODY = /\s*\{(?:[^"<]|"(?:[^"\\]|\\.)*")*?\}\s*(?=<\/nexus>)/y;

/** Match each backtick run to the next run of the same width on its line.
 * Unmatched backticks are prose and cannot hide a missing message boundary. */
function codeSpanEnds(text: string, start: number, lineEnd: number): Map<number, number> {
  const runs = [...text.slice(start, lineEnd).matchAll(/`+|<\/nexus>[ \t]*(?=<\/?nexus(?:-batch)?[\s>])/g)];
  const next = new Map<number, number>();
  const ends = new Map<number, number>();
  for (const run of runs.reverse()) {
    if (run[0][0] === "<") {
      // Compact envelopes can put the next child or wrapper on this line.
      // A backtick from that next message cannot close this one's span.
      next.clear();
      continue;
    }
    const at = start + run.index!;
    const width = run[0].length;
    const end = next.get(width);
    if (end !== undefined) ends.set(at, end);
    next.set(width, at + width);
  }
  return ends;
}

/** Unwrapped historical records have no enclosing batch or declared count. */
function bareClose(text: string, start: number): number {
  JSON_BODY.lastIndex = start;
  const json = JSON_BODY.exec(text);
  if (json) return JSON_BODY.lastIndex;

  const tokens = /`+|<\/nexus>|<nexus(?=[\s>])/g;
  tokens.lastIndex = start;
  let depth = 0;
  let inlineClose = -1;
  const boundary = /[ \t]*(?:$|\r?\n|<\/?nexus(?:-batch)?[\s>])/y;
  let codeLineEnd = -1;
  let spans: Map<number, number> | undefined;
  for (let token; (token = tokens.exec(text)); ) {
    const at = token.index;
    if (token[0][0] === "`") {
      if (at >= codeLineEnd) {
        const newline = text.indexOf("\n", at);
        codeLineEnd = newline < 0 ? text.length : newline;
        spans = codeSpanEnds(text, at, codeLineEnd);
      }
      tokens.lastIndex = spans?.get(at) ?? tokens.lastIndex;
      continue;
    }
    if (token[0] === CHILD_CLOSE) {
      if (depth > 0) {
        depth--;
        continue;
      }
      boundary.lastIndex = tokens.lastIndex;
      if (boundary.test(text)) return at;
      if (inlineClose < 0) inlineClose = at;
      continue;
    }
    if (inlineClose >= 0) return inlineClose;
    let before = at - 1;
    while (text[before] === " " || text[before] === "\t") before--;
    if (text[before] === "\n" || text[before] === "\r" || /[ \t]/.test(text[tokens.lastIndex]!)) depth++;
  }
  return inlineClose;
}

export type NexusBlock = {
  from: string;
  kind: string;
  scope: string;
  thread: string | null;
  id: string | null;
  body: string;
};

export type NexusSegment =
  | { type: "nexus"; block: NexusBlock }
  | { type: "text"; text: string };

function attributes(header: string): Record<string, string> {
  return Object.fromEntries(Array.from(header.matchAll(/([\w-]+)="([^"]*)"/g), match => [match[1]!, match[2]!]));
}

function block(attrs: Record<string, string>, body: string): NexusBlock {
  return { from: attrs.from ?? "?", kind: attrs.kind ?? "", scope: attrs.scope ?? "",
    thread: attrs.thread ?? null, id: attrs.id ?? null, body };
}

type Envelope = { end: number; blocks: NexusBlock[] };
const BATCH_CLOSE = "</nexus-batch>";

type ChildHeader = { attrs: Record<string, string>; bodyStart: number };
type Separator = ChildHeader & { close: number; depth: number };

function isLookahead({ attrs }: ChildHeader): boolean {
  return attrs.from === "nexus" && attrs.kind === "notification" && attrs.scope === "dm" && attrs.id === "";
}

/** The producer writes raw bodies, the durable record count, and an optional
 * uncounted lookahead. A separator inside an XML example has greater depth
 * than a real sibling. If the count cannot distinguish candidates at equal
 * depth, keep the original turn intact. */
function directChildren(first: ChildHeader, separators: Separator[], total: number | null): Separator[] | null {
  if (total === null) return separators.filter(s => s.depth <= 1);
  const durable = separators.filter(s => !isLookahead(s));
  const needed = total - (isLookahead(first) ? 0 : 1);
  if (needed < 0 || durable.length < needed) return null;
  if (durable.length === needed) return separators;
  let cutoff = -1;
  if (needed > 0) {
    const depths = durable.map(s => s.depth).sort((a, b) => a - b);
    cutoff = depths[needed - 1]!;
    if (cutoff === depths[needed]) return null;
  }
  return separators.filter(s => isLookahead(s) ? s.depth <= 1 : s.depth <= cutoff);
}

// An old wrapper without a count may contain a quoted unmatched opener.
function legacyChildren(text: string, first: ChildHeader, lastClose: number, header: RegExp): NexusBlock[] | null {
  const blocks: NexusBlock[] = [];
  let child = first;
  for (;;) {
    const end = bareClose(text, child.bodyStart);
    if (end < 0 || end > lastClose) return null;
    blocks.push(block(child.attrs, text.slice(child.bodyStart, end)));
    if (end === lastClose) return blocks;
    header.lastIndex = end + CHILD_CLOSE.length;
    const next = header.exec(text);
    if (!next) return null;
    child = { attrs: attributes(next[1]!), bodyStart: header.lastIndex };
  }
}

/** Locate the wrapper's closing pair before slicing any message. Only a
 * child close and the next header separated by whitespace can divide two
 * payloads. Content between them is never reparsed as Markdown or XML. */
function batchAt(text: string, start: number, total: number | null): Envelope | null {
  const header = new RegExp(`\\s*<nexus(${ATTRIBUTES})>`, "y");
  header.lastIndex = start;
  const firstMatch = header.exec(text);
  if (!firstMatch) return null;
  const first = { attrs: attributes(firstMatch[1]!), bodyStart: header.lastIndex };
  const tokens = new RegExp(`<nexus(${ATTRIBUTES})>|<nexus-batch${ATTRIBUTES}>|</nexus(?:-batch)?>|<nexus(?=[\\s>])`, "g");
  tokens.lastIndex = first.bodyStart;
  const separators: Separator[] = [];
  let depth = 1;
  let nestedBatches = 0;
  let precedingClose: { at: number; depth: number } | null = null;
  for (let token; (token = tokens.exec(text)); ) {
    if (token[0] === CHILD_CLOSE) {
      precedingClose = { at: token.index, depth };
      if (!nestedBatches) depth = Math.max(0, depth - 1);
      continue;
    }
    const close = precedingClose;
    precedingClose = null;
    const adjacent = close && !/\S/.test(text.slice(close.at + CHILD_CLOSE.length, token.index));
    if (token[0] === BATCH_CLOSE) {
      if (!adjacent) continue; // A mention in the payload has no closing pair.
      if (nestedBatches) {
        nestedBatches--;
        continue;
      }
      // A second closing pair before another envelope starts could be PA's
      // real ending or text Earl typed after the first. Preserve both.
      const nextFrame = /<nexus(?:-batch)?(?=[\s>])|<\/nexus>\s*<\/nexus-batch>/g;
      nextFrame.lastIndex = tokens.lastIndex;
      if (nextFrame.exec(text)?.[0].startsWith(CHILD_CLOSE)) return null;
      if (total === null && close.depth > 1) {
        const blocks = legacyChildren(text, first, close.at, header);
        return blocks && { blocks, end: tokens.lastIndex };
      }
      const candidates = close.depth <= 1 ? separators.filter(s => s.depth <= 1) : separators;
      const siblings = directChildren(first, candidates, total);
      if (!siblings) return null;
      const blocks: NexusBlock[] = [];
      let child: ChildHeader = first;
      for (const sibling of siblings) {
        blocks.push(block(child.attrs, text.slice(child.bodyStart, sibling.close)));
        child = sibling;
      }
      blocks.push(block(child.attrs, text.slice(child.bodyStart, close.at)));
      return { end: tokens.lastIndex, blocks };
    }
    if (token[0] === "<nexus") {
      // Retain a damaged child opener as evidence of incomplete framing.
      if (!nestedBatches) depth++;
      continue;
    }
    if (token[1] === undefined) {
      // A literal batch opener can appear in prose. Only a wrapper with a
      // child header introduces an embedded envelope.
      header.lastIndex = tokens.lastIndex;
      if (header.test(text)) nestedBatches++;
      continue;
    }
    if (nestedBatches) continue;
    if (adjacent) {
      separators.push({ attrs: attributes(token[1]), bodyStart: tokens.lastIndex, close: close.at, depth: close.depth });
    }
    depth++;
  }
  return null;
}

export function nexusEnvelopeAt(text: string, at: number): Envelope | null {
  BATCH_OPEN.lastIndex = at;
  const batch = BATCH_OPEN.exec(text);
  if (batch) {
    const declared = attributes(batch[1]!).total;
    if (declared !== undefined && !/^\d+$/.test(declared)) return null;
    return batchAt(text, BATCH_OPEN.lastIndex, declared === undefined ? null : Number(declared));
  }
  CHILD_OPEN.lastIndex = at;
  const child = CHILD_OPEN.exec(text);
  if (!child) return null;
  const bodyStart = CHILD_OPEN.lastIndex;
  const end = bareClose(text, bodyStart);
  if (end < 0) return null;
  return { end: end + CHILD_CLOSE.length, blocks: [block(attributes(child[1]!), text.slice(bodyStart, end))] };
}

/** A turn's envelopes and the ordinary text around them in delivery order. */
export function parseNexusSegments(text: string): NexusSegment[] {
  const segments: NexusSegment[] = [];
  const openers = /<nexus(?:-batch)?(?=[\s>])/g;
  let cursor = 0;
  for (let match; (match = openers.exec(text)); ) {
    const envelope = nexusEnvelopeAt(text, match.index);
    if (!envelope) {
      BATCH_OPEN.lastIndex = match.index;
      if (BATCH_OPEN.test(text)) break;
      continue;
    }
    const before = text.slice(cursor, match.index).trim();
    if (before) segments.push({ type: "text", text: before });
    for (const item of envelope.blocks) segments.push({ type: "nexus", block: item });
    cursor = openers.lastIndex = envelope.end;
  }
  const after = text.slice(cursor).trim();
  if (after) segments.push({ type: "text", text: after });
  return segments;
}
