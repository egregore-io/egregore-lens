// A task description's text, before it is drawn: the open card renders it as
// Markdown (the chat renderer, a safe subset), the folded card face shows it
// as one line of clean text.
import { Lexer, type Token } from "marked";

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const LIST_ITEM = /^[ \t]*([-*+]|\d{1,9}[.)])[ \t]/;
const INDENTED = /^[ \t]+\S/;
const QUOTE = /^ {0,3}>/;
const TABLE_ROW = /^ {0,3}\|/;

/**
 * Every authored line its own paragraph, as descriptions were always shown:
 * a blank line goes between two adjacent lines, except where the lines
 * belong together in Markdown (inside a fenced block, the items of a list
 * and their indented continuations, a quote, a table).
 */
export function authoredLineBreaks(text: string): string {
  const lines = text.split(/\r\n|\r|\n/);
  const out: string[] = [];
  let fence: string | null = null;
  let previous = "";
  for (const line of lines) {
    const opener = FENCE.exec(line)?.[1];
    if (fence) {
      out.push(line);
      if (opener && opener[0] === fence[0] && opener.length >= fence.length && !line.trim().slice(opener.length)) fence = null;
      previous = line;
      continue;
    }
    const together =
      !previous.trim() ||
      !line.trim() ||
      LIST_ITEM.test(line) ||
      (INDENTED.test(line) && (LIST_ITEM.test(previous) || INDENTED.test(previous))) ||
      (QUOTE.test(line) && QUOTE.test(previous)) ||
      (TABLE_ROW.test(line) && TABLE_ROW.test(previous));
    if (!together) out.push("");
    out.push(line);
    if (opener) fence = opener;
    previous = line;
  }
  return out.join("\n");
}

type Walkable = Token & { tokens?: Token[]; items?: Token[]; text?: string };
type Cell = { tokens: Token[] };

// Blocks (paragraphs, list items, headings, quotes) read as separate words;
// inline runs inside one join as written.
const BLOCKS = new Set(["paragraph", "heading", "blockquote", "list_item", "code", "table"]);

function words(tokens: readonly Token[] | undefined, parts: string[], block: boolean) {
  for (const token of (tokens ?? []) as Walkable[]) {
    switch (token.type) {
      case "space":
      case "hr":
      case "image":
        break;
      case "list":
        words(token.items, parts, true);
        break;
      case "table": {
        const table = token as unknown as { header: Cell[]; rows: Cell[][] };
        for (const cell of [...table.header, ...table.rows.flat()]) {
          words(cell.tokens, parts, false);
          parts.push(" ");
        }
        break;
      }
      case "code":
      case "codespan":
      case "html":
        parts.push(token.text ?? token.raw);
        break;
      case "br":
        parts.push(" ");
        break;
      default:
        // A quote and a list item hold blocks; everything else holds an inline run.
        if (token.tokens?.length) words(token.tokens, parts, token.type === "blockquote" || token.type === "list_item");
        else parts.push(token.text ?? token.raw);
    }
    if (block || BLOCKS.has(token.type)) parts.push(" ");
  }
}

/** The full stop after an address belongs to the sentence. */
const ADDRESS = /\blens:\/\/[^\s<>()[\]"']*[^\s<>()[\]"'.,;:]/g;

/** An address inside Lens in words: a page by its name, anything without one as a link. */
function addressInWords(address: string): string {
  const last = address.replace(/[?#].*$/, "").replace(/\/+$/, "").split("/").at(-1) ?? "";
  return /^[A-Z]{1,3}-\d+$/.test(last) ? last
    : /^[a-z][a-z0-9]*([-_][a-z0-9]+)*$/i.test(last) && !/^[0-9a-f]{7,}$/i.test(last) ? last[0].toUpperCase() + last.slice(1).replace(/[-_]/g, " ")
    : "a link";
}

/** The description as one line of clean text (no Markdown marks), for the folded card face. */
export function descriptionPreviewText(text: string): string {
  if (!text.trim()) return "";
  const parts: string[] = [];
  words(Lexer.lex(authoredLineBreaks(text), { gfm: true }), parts, true);
  return parts.join("").replace(ADDRESS, addressInWords).replace(/\s+/g, " ").trim();
}
