// The tags in an agent's text. A whole tag that stands as a block of its own becomes a
// part that is drawn by itself; everything else (a tag in code, one inside a sentence,
// one that is broken or still arriving) stays in the text as it was written.
import { isHtmlTag } from "../rendering/htmlTags";
import { decodeXmlEntities } from "../rendering/xmlRenderers";

export type TagPart = {
  kind: "tag";
  name: string;
  attrs: readonly (readonly [name: string, value: string])[];
  body: string;
  /** The whole tag as it came. */
  source: string;
};
export type TextPart = { kind: "text"; text: string } | TagPart;

const TAG = /<(\/?)([A-Za-z][\w:.-]*)((?:\s+[^\s=<>"'/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>]+))?)*)\s*(\/?)>/g;
const ATTR = /([^\s=<>"'/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g;

/** Where the text is code: fenced blocks, and spans between backticks. */
function codeRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  let at = 0;
  let fence: { mark: string; from: number } | null = null;
  let prose = 0;
  const spans = (from: number, to: number) => {
    const part = text.slice(from, to);
    const ticks = /`+/g;
    for (let open = ticks.exec(part); open; open = ticks.exec(part)) {
      // The span ends at the next run of as many backticks, within its paragraph.
      const rest = part.slice(ticks.lastIndex);
      const paragraph = rest.split(/\n[ \t]*\n/, 1)[0]!;
      const close = new RegExp(`(?<!\`)\`{${open[0].length}}(?!\`)`).exec(paragraph);
      if (!close) continue;
      const end = ticks.lastIndex + close.index + close[0].length;
      ranges.push([from + open.index, from + end]);
      ticks.lastIndex = end;
    }
  };
  for (const line of text.split("\n")) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (mark && !fence && !(mark[1]![0] === "`" && mark[2]!.includes("`"))) {
      spans(prose, at);
      fence = { mark: mark[1]!, from: at };
    } else if (mark && fence && mark[1]![0] === fence.mark[0] && mark[1]!.length >= fence.mark.length && !mark[2]!.trim()) {
      ranges.push([fence.from, at + line.length]);
      fence = null;
      prose = at + line.length;
    }
    at += line.length + 1;
  }
  if (fence) ranges.push([fence.from, text.length]);
  else spans(prose, text.length);
  return ranges;
}

/** `text` in parts. `known` tags count anywhere; others only as a block on lines of their own. */
export function splitTags(text: string, known: (name: string) => boolean): TextPart[] {
  if (!text.includes("<")) return [{ kind: "text", text }];
  const code = codeRanges(text);
  const tags = Array.from(text.matchAll(TAG))
    .filter((match) => !code.some(([from, to]) => match.index >= from && match.index < to));
  const parts: TextPart[] = [];
  let done = 0;
  const words = (to: number) => {
    // Without the empty lines around the tag; the lines that stay are as written.
    const part = text.slice(done, to).replace(/^(?:[ \t]*\n)+/, "").trimEnd();
    if (part.trim()) parts.push({ kind: "text", text: part });
  };
  for (let index = 0; index < tags.length; index += 1) {
    const open = tags[index]!;
    if (open.index < done || open[1]) continue;
    const name = open[2]!;
    if (isHtmlTag(name)) continue;
    const isKnown = known(name.toLowerCase());
    const before = text.slice(text.lastIndexOf("\n", open.index - 1) + 1, open.index);
    if (!isKnown && !/^ {0,3}$/.test(before)) continue;
    let end = open.index + open[0].length;
    let body = "";
    if (!open[4]) {
      let depth = 1;
      const close = tags.slice(index + 1).find((tag) => {
        if (tag[2] !== name || tag[4]) return false;
        depth += tag[1] ? -1 : 1;
        return depth === 0;
      });
      if (!close) continue;
      body = text.slice(end, close.index);
      end = close.index + close[0].length;
    }
    if (!isKnown && !/^[ \t]*(?:\n|$)/.test(text.slice(end, end + 200))) continue;
    words(open.index);
    parts.push({
      kind: "tag", name, source: text.slice(open.index, end),
      attrs: Array.from(open[3]!.matchAll(ATTR), (attr) => [attr[1]!, decodeXmlEntities(attr[2] ?? attr[3] ?? attr[4] ?? "")] as const),
      body: body.replace(/^[ \t]*\n/, "").trimEnd(),
    });
    done = end;
  }
  if (!parts.length) return [{ kind: "text", text }];
  words(text.length);
  return parts;
}
