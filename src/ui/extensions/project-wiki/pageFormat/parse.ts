import { bindLocalComponents } from "./local";
// Nerve Center page parser (iteration 6, T-808, row C-044): frontmatter plus Markdown
// with component tags, as described in ./types.ts. Pages stay `.md`; nothing here runs
// code. The parser never throws: every problem is reported in `errors` and the best
// page it can read is still returned, so a page with a typo still reads.
//
// The rules, kept small on purpose:
// - Frontmatter is the leading `---` block, read the way the backend reads a header
//   (lens/domains/projects/docs.py `_document_header`): `key: value`, an inline
//   `[a, b]` list, or `- item` lines under an empty key; keys are lower-cased with `-`
//   read as `_`; `#` lines are comments. An unclosed block is reported and the whole
//   source is read as body, as the backend does.
// - A component tag is a capitalised tag (`<TicketClose …>`, `<Decision />`). At the top
//   level it must start a line (after indentation); inside a component, tags may follow
//   each other on one line (`<TicketClose id="T-1"><MessagePM /></TicketClose>`).
//   Lower-case HTML and anything inside a code fence stays Markdown.
// - Props are `name="value"`, `name='value'`, `name={value}`, `name=value` or a bare
//   `name` (the string "true").
// - Every node carries 1-based inclusive source lines of the whole file.
import type {
  PageComponentNode,
  PageFrontmatter,
  PageMarkdownNode,
  PageNode,
  PageParseError,
  PageSourceRange,
  ParsePage,
} from "./types";

type HeaderValue = string | readonly string[];

const FENCE = /^[ \t]*(`{3,}|~{3,})/;
const PLUGIN_START = /^ {0,3}:::lens\.plugins\b/;
const PLUGIN_TAG = /^lens\.plugins\.([a-z][a-z0-9-]{0,63})\.([a-z][a-z0-9-]{0,63})$/;
const PLUGIN_FIELDS = new Map([
  ["version", /^1$/],
  ["limit", /^(?:[1-9]|1[0-9]|20)$/],
  ["state", /^(?:all|online|working|idle|waiting)$/],
  ["period", /^now$/],
]);
const TAG_NAME = /[A-Z][A-Za-z0-9_.-]*/y;
const ATTR_NAME = /[A-Za-z_:][A-Za-z0-9_:.-]*/y;
const CLOSE_TAG = /<\/([A-Za-z][A-Za-z0-9_.-]*)\s*>/y;

/** Parse a page's source (see the file comment). Never throws. */
export const parsePage: ParsePage = (source) => {
  const text = String(source ?? "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const errors: PageParseError[] = [];
  const header = readFrontmatter(lines, errors);
  const bodyStartLine = header ? header.closeLine + 1 : 1;
  const body = lines.slice(bodyStartLine - 1).join("\n");
  const frontmatter = frontmatterFrom(header?.raw ?? {});
  const nodes = new BodyParser(body, bodyStartLine, errors, frontmatter).parse();
  bindLocalComponents(nodes, lines, errors);
  const heading = firstTitle(nodes);
  const title = frontmatter.title || heading?.title;
  if (frontmatter.title && heading && frontmatter.title.trim() !== heading.title.trim()) {
    errors.push({
      code: "title-mismatch",
      message: "Front matter title and # heading do not match. Match them or omit the duplicate # heading.",
      range: { startLine: heading.line, endLine: heading.line },
    });
  }
  if (title) {
    const titleLine = frontmatter.title ? frontmatterTitleLine(lines, header?.closeLine ?? 0) : heading!.line;
    validateTitleStandards(title, titleLine, errors);
  }
  validateHeadingStandards(lines, bodyStartLine, errors);
  validateDecisionPlacement(lines, bodyStartLine, errors);
  return {
    page: { frontmatter, nodes, ...(title ? { title } : {}), bodyStartLine },
    errors,
  };
};

const MAX_TITLE_CHARS = 60;
const TICKET_OR_DECISION_ID = /\b(?:T|D|TH)-[1-9][0-9]*\b/i;
const RAW_ANGLE_TAG = /<\/?[A-Za-z][A-Za-z0-9_.-]*(?:\s[^>\n]*)?\/?>/;

function frontmatterTitleLine(lines: readonly string[], closeLine: number): number {
  for (let i = 1; i < closeLine - 1; i += 1) {
    if (/^\s*title\s*:/i.test(lines[i] ?? "")) return i + 1;
  }
  return 2;
}

function validateTitleStandards(title: string, line: number, errors: PageParseError[]): void {
  const clean = title.trim();
  const reasons: string[] = [];
  if (clean.includes("`") || RAW_ANGLE_TAG.test(clean)) {
    reasons.push("keep code spans and raw tags out of the title");
  }
  if (TICKET_OR_DECISION_ID.test(clean)) {
    reasons.push("remove ticket or decision IDs (the ticket chip shows them)");
  }
  if (/[—–&]/.test(clean)) {
    reasons.push("avoid em-dashes and ampersands");
  }
  if (clean.length > MAX_TITLE_CHARS) {
    reasons.push(`keep titles to ${MAX_TITLE_CHARS} characters or fewer`);
  }
  if (!reasons.length) return;
  const detail = reasons.join("; ");
  errors.push({
    code: "title-invalid",
    message: `${detail[0]!.toUpperCase()}${detail.slice(1)}.`,
    range: { startLine: line, endLine: line },
  });
}

function validateHeadingStandards(lines: readonly string[], bodyStartLine: number, errors: PageParseError[]): void {
  let fence = "";
  for (let index = bodyStartLine - 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (fence) {
      if (trimmed.startsWith(fence[0]!.repeat(fence.length)) && /^[`~]+\s*$/.test(trimmed)) fence = "";
      continue;
    }
    const openFence = FENCE.exec(line);
    if (openFence) {
      fence = openFence[1]!;
      continue;
    }
    const headingMatch = /^#{2,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!headingMatch) continue;
    const text = headingMatch[1]!.trim();
    if (text.includes("`") || RAW_ANGLE_TAG.test(text)) {
      errors.push({
        code: "heading-invalid",
        message: "Keep code spans and raw tags out of headings. Use plain words instead.",
        range: { startLine: index + 1, endLine: index + 1 },
      });
    }
  }
}

const LIST_ITEM_PREFIX = /^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+/;
const THEMATIC_BREAK_OR_HEADING = /^(?:#{1,6}\s+|(?:-(?:[ \t]*-){2,}|\*(?:[ \t]*\*){2,}|_(?:[ \t]*_){2,})\s*$)/;
const INLINE_CODE_SPAN = /(`+)(?:(?!\1).)*?\1/g;
const DECISION_OPEN_TAG = /<Decision(?=[\s/>]|$)/g;
const PLUGIN_END = /^ {0,3}:::[ \t]*$/;
const DECISION_IN_LIST_MESSAGE =
  "Decision tags inside list items render as chips instead of live cards; put the Decision on its own line outside lists.";

function columnWidth(text: string): number {
  let col = 0;
  for (let i = 0; i < text.length; i += 1) {
    col += text[i] === "\t" ? 4 - (col % 4) : 1;
  }
  return col;
}

function leadingIndent(text: string): number {
  let col = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === " ") col += 1;
    else if (ch === "\t") col += 4 - (col % 4);
    else break;
  }
  return col;
}

function stripBlockquotePrefix(rawLine: string): { depth: number; rest: string } {
  let depth = 0;
  let rest = rawLine;
  while (true) {
    const match = /^[ \t]*>[ \t]?/.exec(rest);
    if (!match) break;
    depth += 1;
    rest = rest.slice(match[0].length);
  }
  return { depth, rest };
}

function validateDecisionPlacement(lines: readonly string[], bodyStartLine: number, errors: PageParseError[]): void {
  let fence = "";
  let pluginDepth = 0;
  const listStack: Array<{ quoteDepth: number; markerIndent: number; contentIndent: number }> = [];
  let afterBlank = false;

  const noteSkipped = (raw: string) => {
    if (!raw.trim()) {
      afterBlank = true;
      return;
    }
    const { depth, rest } = stripBlockquotePrefix(raw);
    const indent = leadingIndent(rest);
    while (listStack.length > 0) {
      const top = listStack[listStack.length - 1]!;
      if (depth < top.quoteDepth || indent < top.contentIndent) listStack.pop();
      else break;
    }
    afterBlank = false;
  };

  for (let index = bodyStartLine - 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (fence) {
      if (trimmed.startsWith(fence[0]!.repeat(fence.length)) && /^[`~]+\s*$/.test(trimmed)) fence = "";
      continue;
    }
    if (PLUGIN_START.test(line)) {
      if (pluginDepth === 0) noteSkipped(line);
      pluginDepth += 1;
      continue;
    }
    if (pluginDepth > 0) {
      if (PLUGIN_END.test(line)) pluginDepth -= 1;
      continue;
    }
    const openFence = FENCE.exec(line);
    if (openFence) {
      fence = openFence[1]!;
      noteSkipped(line);
      continue;
    }

    const { depth: quoteDepth, rest } = stripBlockquotePrefix(line);
    const restTrimmed = rest.trim();
    let inListItem = false;
    if (!restTrimmed) {
      afterBlank = true;
    } else {
      while (listStack.length > 0 && quoteDepth < listStack[listStack.length - 1]!.quoteDepth) {
        listStack.pop();
      }
      if (THEMATIC_BREAK_OR_HEADING.test(restTrimmed)) {
        listStack.length = 0;
        afterBlank = false;
      } else {
        const listMatch = LIST_ITEM_PREFIX.exec(rest);
        if (listMatch) {
          const markerIndent = columnWidth(listMatch[1] ?? "");
          const contentIndent = columnWidth(listMatch[0]);
          while (listStack.length > 0) {
            const top = listStack[listStack.length - 1]!;
            if (top.quoteDepth === quoteDepth && top.markerIndent >= markerIndent) listStack.pop();
            else break;
          }
          listStack.push({ quoteDepth, markerIndent, contentIndent });
          afterBlank = false;
          inListItem = true;
        } else {
          const indent = leadingIndent(rest);
          if (afterBlank) {
            while (listStack.length > 0) {
              const top = listStack[listStack.length - 1]!;
              if (top.quoteDepth !== quoteDepth || indent < top.contentIndent) listStack.pop();
              else break;
            }
            afterBlank = false;
            inListItem = listStack.length > 0;
          } else {
            while (listStack.length > 0) {
              const top = listStack[listStack.length - 1]!;
              if (top.quoteDepth !== quoteDepth || indent <= top.markerIndent) listStack.pop();
              else break;
            }
            inListItem = listStack.length > 0;
          }
        }
      }
    }

    if (!inListItem) continue;
    const withoutCode = line.replace(INLINE_CODE_SPAN, "");
    DECISION_OPEN_TAG.lastIndex = 0;
    while (DECISION_OPEN_TAG.exec(withoutCode)) {
      errors.push({
        code: "decision-in-list",
        message: DECISION_IN_LIST_MESSAGE,
        range: { startLine: index + 1, endLine: index + 1 },
      });
    }
  }
}

// ---------------------------------------------------------------- frontmatter

function readFrontmatter(
  lines: readonly string[],
  errors: PageParseError[],
): { raw: Record<string, HeaderValue>; closeLine: number } | null {
  if (!lines.length || lines[0].trim() !== "---") return null;
  const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (close < 0) {
    errors.push({
      code: "frontmatter-unclosed",
      message: "The header block opened with --- is never closed, so it is read as page text.",
      range: { startLine: 1, endLine: 1 },
    });
    return null;
  }
  const raw: Record<string, HeaderValue> = {};
  let current: string | null = null;
  for (let index = 1; index < close; index += 1) {
    const line = lines[index];
    const stripped = line.trim();
    const lineNo = index + 1;
    if (!stripped || stripped.startsWith("#")) continue;
    if (stripped.startsWith("- ") && current !== null && /^[ \t-]/.test(line)) {
      const existing = raw[current];
      raw[current] = [...(Array.isArray(existing) ? existing : []), headerScalar(stripped.slice(2))];
      continue;
    }
    const colon = stripped.indexOf(":");
    if (colon <= 0) {
      errors.push({
        code: "frontmatter-invalid",
        message: `Header line ${lineNo} is not "key: value" and is ignored.`,
        range: { startLine: lineNo, endLine: lineNo },
      });
      continue;
    }
    current = stripped.slice(0, colon).trim().toLowerCase().replace(/-/g, "_");
    const value = stripped.slice(colon + 1);
    raw[current] = value.trim() ? headerValue(value) : "";
  }
  return { raw, closeLine: close + 1 };
}

function headerScalar(value: string): string {
  return value.trim().replace(/^["']|["']$/g, "");
}

function headerValue(raw: string): HeaderValue {
  const value = raw.trim();
  if (value.startsWith("[") && value.endsWith("]")) {
    return value
      .slice(1, -1)
      .split(",")
      .map(headerScalar)
      .filter(Boolean);
  }
  return headerScalar(value);
}

function scalar(value: HeaderValue | undefined): string | undefined {
  if (value === undefined) return undefined;
  const text = Array.isArray(value) ? value.join(", ") : (value as string);
  return text || undefined;
}

/** `plugins: [a, b]`, `plugins: a, b` or `- a` lines; duplicates dropped, order kept. */
export function pluginList(value: HeaderValue | undefined): string[] {
  if (value === undefined) return [];
  const items = Array.isArray(value) ? value : String(value).split(/[,\s]+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const id = item.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** The typed frontmatter from header keys as written (also used for ProjectDocSummary.header). */
export function frontmatterFrom(raw: Readonly<Record<string, HeaderValue>>): PageFrontmatter {
  const title = scalar(raw.title);
  const template = scalar(raw.template);
  const author = scalar(raw.author);
  const owner = scalar(raw.owner);
  const range = scalar(raw.range);
  const section = scalar(raw.section);
  return {
    ...(title ? { title } : {}),
    ...(template ? { template } : {}),
    ...(author ? { author } : {}),
    ...(owner ? { owner } : {}),
    plugins: pluginList(raw.plugins),
    ...(range ? { range } : {}),
    ...(section ? { section } : {}),
    raw,
  };
}

// The illustrative document tags have a narrower grammar than legacy page
// tags. Keep JSON strings and arrays distinct until their type is checked.
const EXAMPLE_PROPS = new Map([
  ["Nexus.IdentityMap", ["example", "sessions"]],
  ["NerveCenter.Steps", ["items"]],
  ["NerveCenter.Reference", ["title", "section"]],
]);

function exampleProp(src: string, start: number, array: boolean) {
  if (src[start] !== "{") return null;
  let quoted = false;
  for (let i = start + 1; i < src.length && i <= start + 16385; i++) {
    const c = src[i];
    if (quoted && c === "\\") { i++; continue; }
    if (c === '"') quoted = !quoted;
    if (quoted) continue;
    if (c === "{") return null;
    if (c !== "}") continue;
    const raw = src.slice(start + 1, i);
    if (new TextEncoder().encode(raw).length > 16384) return null;
    try {
      const value: unknown = JSON.parse(raw);
      if (array && Array.isArray(value)) return { value: raw, end: i + 1 };
      if (!array && typeof value === "string") return { value, end: i + 1 };
    } catch { /* A malformed JSON literal is reported at its opening tag. */ }
    return null;
  }
  return null;
}

// ---------------------------------------------------------------- body

type SequenceEnd =
  | { kind: "eof" }
  /** A closing tag for this component or an ancestor, not consumed yet. */
  | { kind: "close"; name: string; start: number; end: number };

class BodyParser {
  private pos = 0;
  private readonly lineStarts: number[] = [0];

  constructor(
    private readonly src: string,
    private readonly firstLine: number,
    private readonly errors: PageParseError[],
    private readonly header: PageFrontmatter,
  ) {
    for (let index = 0; index < src.length; index += 1) {
      if (src[index] === "\n") this.lineStarts.push(index + 1);
    }
  }

  parse(): PageNode[] {
    const { nodes, end } = this.sequence([]);
    if (end.kind === "close") {
      // Only reachable through a stray close at the top level, which sequence() keeps as text.
      this.pos = end.end;
    }
    return nodes;
  }

  /** Absolute 1-based line of an offset in the body. */
  private lineOf(offset: number): number {
    let low = 0;
    let high = this.lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.lineStarts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return this.firstLine + low;
  }

  private range(start: number, endExclusive: number): PageSourceRange {
    return { startLine: this.lineOf(start), endLine: this.lineOf(Math.max(start, endExclusive - 1)) };
  }

  private atLineStart(offset: number): boolean {
    return offset === 0 || this.src[offset - 1] === "\n";
  }

  /** True when only spaces or tabs come between the line's start and `offset`. */
  private onlyIndentBefore(offset: number): boolean {
    let index = offset - 1;
    while (index >= 0 && (this.src[index] === " " || this.src[index] === "\t")) index -= 1;
    return index < 0 || this.src[index] === "\n";
  }

  private lineEnd(offset: number): number {
    const next = this.src.indexOf("\n", offset);
    return next < 0 ? this.src.length : next;
  }

  /** Skip a fenced code block starting at a line start; returns the offset after it. */
  private skipFence(start: number): number {
    const opening = FENCE.exec(this.src.slice(start, this.lineEnd(start)));
    if (!opening) return start;
    const marker = opening[1];
    let cursor = this.lineEnd(start) + 1;
    while (cursor <= this.src.length) {
      const end = this.lineEnd(cursor);
      const closer = this.src.slice(cursor, end).trim();
      if (closer.length >= marker.length && closer[0] === marker[0] && /^(?:`+|~+)$/.test(closer)) {
        return Math.min(end + 1, this.src.length);
      }
      if (end >= this.src.length) return this.src.length;
      cursor = end + 1;
    }
    return this.src.length;
  }

  /** A directive can request a registered renderer, never an import or a scope.
   * Consume the entire body even on error so embedded tags remain inert text. */
  private pluginBlock(start: number, opening: string, depth: number): PageComponentNode | null {
    const tag = opening.trim().slice(3);
    const match = PLUGIN_TAG.exec(tag);
    const allowed = this.header.raw.allowed_components;
    const props: Record<string, string> = {};
    let problem: PageParseError | undefined;
    const reject = (message: string, at = start) => {
      problem ??= { code: "tag-invalid-props", message, range: this.range(at, this.lineEnd(at)) };
    };
    if (depth || !match || tag.includes("--") || match[1].endsWith("-") || match[2].endsWith("-")) {
      reject("Use a standalone :::lens.plugins.<plugin>.<component> block.");
    } else if (!this.header.plugins.includes("lens." + match[1])) {
      reject(`Declare lens.${match[1]} in the plugins header.`);
    } else if (allowed !== undefined && (!Array.isArray(allowed) || !allowed.includes(tag))) {
      reject(`${tag} is not approved for this template.`);
    }
    let nested = 0;
    let cursor = start + opening.length + 1;
    while (cursor < this.src.length) {
      const end = this.lineEnd(cursor);
      const raw = this.src.slice(cursor, end);
      if (/^ {0,3}:::[ \t]*$/.test(raw) && nested === 0) {
        this.pos = Math.min(end + 1, this.src.length);
        if (!props.version) reject("Pin the component with version: 1.");
        if (problem) {
          this.errors.push(problem);
          return null;
        }
        return { type: "component", tag, props, selfClosing: true, children: [], range: this.range(start, end) };
      }
      if (PLUGIN_START.test(raw)) nested++;
      if (/^ {0,3}:::[ \t]*$/.test(raw)) nested--;
      if (raw.trim()) {
        const pair = /^([a-z]+):[ \t]*([a-z0-9]+)[ \t]*$/.exec(raw);
        if (!pair || !PLUGIN_FIELDS.get(pair[1])?.test(pair[2]) || Object.prototype.hasOwnProperty.call(props, pair[1])) {
          reject("Use each v1 field once. Check version, limit (1–20), state and period (now).", cursor);
        } else {
          props[pair[1]] = pair[2];
        }
      }
      cursor = end + 1;
    }
    this.pos = this.src.length;
    this.errors.push({ code: "tag-unclosed", message: "Close the plugin block with :::.",
      range: this.range(start, this.pos) });
    return null;
  }

  private sequence(open: readonly string[]): { nodes: PageNode[]; end: SequenceEnd } {
    const nodes: PageNode[] = [];
    const depth = open.length;
    let textStart = this.pos;
    const flush = (until: number) => {
      const node = this.markdown(textStart, until, depth > 0);
      if (node) nodes.push(node);
    };
    while (this.pos < this.src.length) {
      const at = this.pos;
      if (this.atLineStart(at)) {
        const line = this.src.slice(at, this.lineEnd(at));
        if (FENCE.test(line)) {
          this.pos = this.skipFence(at);
          continue;
        }
        if (PLUGIN_START.test(line)) {
          const node = this.pluginBlock(at, line, depth);
          if (node) {
            flush(at);
            nodes.push(node);
            textStart = this.pos;
          }
          continue;
        }
      }
      if (this.src[at] !== "<" || (depth === 0 && !this.onlyIndentBefore(at))) {
        this.pos += 1;
        continue;
      }
      CLOSE_TAG.lastIndex = at;
      const close = CLOSE_TAG.exec(this.src);
      if (close) {
        const name = close[1];
        if (open.includes(name)) {
          flush(at);
          return { nodes, end: { kind: "close", name, start: at, end: at + close[0].length } };
        }
        if (/^[A-Z]/.test(name)) {
          this.errors.push({
            code: "tag-mismatched",
            message: `</${name}> closes a tag that is not open here; it is shown as text.`,
            range: this.range(at, at + close[0].length),
          });
        }
        this.pos = at + close[0].length;
        continue;
      }
      if (!/[A-Z]/.test(this.src[at + 1] ?? "")) {
        this.pos += 1;
        continue;
      }
      const opened = this.openTag(at, depth);
      if (!opened) {
        // Reported by openTag; the `<` stays text.
        this.pos = at + 1;
        continue;
      }
      flush(at);
      nodes.push(this.component(at, opened, open));
      if (depth === 0) {
        // Whatever follows the tag on its line, if only whitespace, belongs to no block.
        const end = this.lineEnd(this.pos);
        if (!this.src.slice(this.pos, end).trim()) this.pos = Math.min(end + 1, this.src.length);
      }
      textStart = this.pos;
    }
    flush(this.src.length);
    return { nodes, end: { kind: "eof" } };
  }

  private component(
    start: number,
    opened: { name: string; props: Record<string, string>; selfClosing: boolean; end: number },
    open: readonly string[],
  ): PageComponentNode {
    this.pos = opened.end;
    if (opened.selfClosing) {
      return {
        type: "component",
        tag: opened.name,
        props: opened.props,
        children: [],
        range: this.range(start, opened.end),
        selfClosing: true,
      };
    }
    const inner = this.sequence([...open, opened.name]);
    let endOffset: number;
    if (inner.end.kind === "close" && inner.end.name === opened.name) {
      this.pos = inner.end.end;
      endOffset = inner.end.end;
    } else {
      // Unclosed: it ends where its content ends; an ancestor's close stays for the ancestor.
      const lastChild = inner.nodes[inner.nodes.length - 1];
      endOffset = inner.end.kind === "close" ? inner.end.start : this.src.length;
      const range = this.range(start, opened.end);
      this.errors.push({
        code: "tag-unclosed",
        message: `<${opened.name}> is never closed; it ends where its content ends.`,
        range,
      });
      if (lastChild) {
        return {
          type: "component",
          tag: opened.name,
          props: opened.props,
          children: inner.nodes,
          range: { startLine: range.startLine, endLine: lastChild.range.endLine },
          selfClosing: false,
        };
      }
      endOffset = opened.end;
    }
    return {
      type: "component",
      tag: opened.name,
      props: opened.props,
      children: inner.nodes,
      range: this.range(start, endOffset),
      selfClosing: false,
    };
  }

  /** Read `<Name props… >` or `<Name props… />` at `start`; null (and an error) when it is not a well-formed tag. */
  private openTag(
    start: number, depth: number,
  ): { name: string; props: Record<string, string>; selfClosing: boolean; end: number } | null {
    TAG_NAME.lastIndex = start + 1;
    const nameMatch = TAG_NAME.exec(this.src);
    if (!nameMatch) return null;
    const name = nameMatch[0];
    const props: Record<string, string> = {};
    let cursor = start + 1 + name.length;
    const fail = (message: string): null => {
      this.errors.push({
        code: cursor >= this.src.length ? "tag-unclosed" : "tag-invalid-props",
        message,
        range: this.range(start, Math.min(Math.max(cursor, start + 1), this.src.length)),
      });
      return null;
    };
    const required = EXAMPLE_PROPS.get(name);
    if (required) {
      const invalid = () => fail(`<${name}> needs a standalone, self-closing tag with braced JSON values.`);
      if (depth || !this.onlyIndentBefore(start)) return invalid();
      for (let i = 0; i < required.length; i++) {
        if (!/\s/.test(this.src[cursor] ?? "")) return invalid();
        while (/\s/.test(this.src[cursor] ?? "")) cursor++;
        ATTR_NAME.lastIndex = cursor;
        const key = ATTR_NAME.exec(this.src)?.[0];
        if (!key || !required.includes(key) || Object.prototype.hasOwnProperty.call(props, key)) return invalid();
        cursor += key.length;
        while (/[ \t]/.test(this.src[cursor] ?? "")) cursor++;
        if (this.src[cursor] !== "=") return invalid();
        cursor++;
        while (/[ \t]/.test(this.src[cursor] ?? "")) cursor++;
        const part = exampleProp(this.src, cursor, key === "items" || key === "sessions");
        if (!part) return invalid();
        props[key] = part.value;
        cursor = part.end;
      }
      while (/\s/.test(this.src[cursor] ?? "")) cursor++;
      if (!this.src.startsWith("/>", cursor) || this.src.slice(cursor + 2, this.lineEnd(cursor)).trim()) return invalid();
      return { name, props, selfClosing: true, end: cursor + 2 };
    }
    // A name must be followed by whitespace, `/` or `>`.
    if (cursor < this.src.length && !/[\s/>]/.test(this.src[cursor])) {
      return fail(`<${name}…> is not a component tag; it is shown as text.`);
    }
    while (cursor < this.src.length) {
      while (cursor < this.src.length && /\s/.test(this.src[cursor])) cursor += 1;
      if (this.src.startsWith("/>", cursor)) return { name, props, selfClosing: true, end: cursor + 2 };
      if (this.src[cursor] === ">") return { name, props, selfClosing: false, end: cursor + 1 };
      ATTR_NAME.lastIndex = cursor;
      const attr = ATTR_NAME.exec(this.src);
      if (!attr) return fail(`<${name}> has a prop it cannot read; the tag is shown as text.`);
      cursor += attr[0].length;
      let value = "true";
      let probe = cursor;
      while (probe < this.src.length && (this.src[probe] === " " || this.src[probe] === "\t")) probe += 1;
      if (this.src[probe] === "=") {
        cursor = probe + 1;
        while (cursor < this.src.length && (this.src[cursor] === " " || this.src[cursor] === "\t")) cursor += 1;
        const quote = this.src[cursor];
        if (quote === '"' || quote === "'") {
          const close = this.src.indexOf(quote, cursor + 1);
          if (close < 0) {
            cursor = this.src.length;
            return fail(`<${name}> has a ${attr[0]} value that is never closed.`);
          }
          value = this.src.slice(cursor + 1, close);
          cursor = close + 1;
        } else if (quote === "{") {
          const close = this.src.indexOf("}", cursor + 1);
          if (close < 0) {
            cursor = this.src.length;
            return fail(`<${name}> has a ${attr[0]} value that is never closed.`);
          }
          value = this.src.slice(cursor + 1, close).trim().replace(/^(["'])(.*)\1$/s, "$2");
          cursor = close + 1;
        } else {
          const bare = /[^\s"'=<>`/]+/y;
          bare.lastIndex = cursor;
          const match = bare.exec(this.src);
          if (!match) return fail(`<${name}> has an empty ${attr[0]} value.`);
          value = match[0];
          cursor += match[0].length;
        }
      }
      if (Object.prototype.hasOwnProperty.call(props, attr[0])) {
        this.errors.push({
          code: "tag-invalid-props",
          message: `<${name}> sets ${attr[0]} twice; the last one is used.`,
          range: this.range(start, cursor),
        });
      }
      props[attr[0]] = value;
    }
    return fail(`<${name}> is never closed with > or />.`);
  }

  /** A Markdown node from [start, end), without blank edge lines; children are dedented. */
  private markdown(start: number, end: number, dedent: boolean): PageMarkdownNode | null {
    let first = start;
    let last = end;
    // Drop whole blank lines at the start (keep the indentation of the first real line).
    while (first < last) {
      const lineEnd = Math.min(this.lineEnd(first), last);
      if (this.src.slice(first, lineEnd).trim()) break;
      first = lineEnd + 1;
    }
    if (first >= last) return null;
    // Drop trailing whitespace and blank lines.
    while (last > first && /\s/.test(this.src[last - 1])) last -= 1;
    if (last <= first) return null;
    let markdown = this.src.slice(first, last);
    // Text that started mid-line (after a tag on the same line) keeps no leading spaces.
    if (!this.atLineStart(first)) markdown = markdown.replace(/^[ \t]+/, "");
    if (dedent) markdown = dedentBlock(markdown);
    return { type: "markdown", markdown, range: this.range(first, last) };
  }
}

function dedentBlock(text: string): string {
  const lines = text.split("\n");
  let indent = Infinity;
  for (const line of lines) {
    if (!line.trim()) continue;
    indent = Math.min(indent, /^[ \t]*/.exec(line)![0].length);
  }
  if (!indent || indent === Infinity) return text;
  return lines.map((line) => line.slice(Math.min(indent, /^[ \t]*/.exec(line)![0].length))).join("\n");
}

function firstTitle(nodes: readonly PageNode[]): { title: string; line: number } | undefined {
  for (const node of nodes) {
    if (node.type !== "markdown") continue;
    let inFence = false;
    const nodeLines = node.markdown.split("\n");
    for (let index = 0; index < nodeLines.length; index += 1) {
      const line = nodeLines[index];
      if (FENCE.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const match = /^#\s+(.+?)\s*#*\s*$/.exec(line);
      if (match) return { title: match[1].trim(), line: node.range.startLine + index };
    }
  }
  return undefined;
}
