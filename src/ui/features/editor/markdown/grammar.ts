import { Language, LanguageDescription, LanguageSupport, defineLanguageFacet } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import type { Parser } from "@lezer/common";
import { tags } from "@lezer/highlight";
import { extractHighlightLanguage, loadLanguageSupport, syntaxLanguageForFence } from "../core/language";

type MarkdownOptions = NonNullable<Parameters<typeof markdown>[0]>;
type Grammar = NonNullable<MarkdownOptions["extensions"]>;

const HIGHLIGHT = { resolve: "Highlight", mark: "HighlightMark" };
const EQUALS = 61;

/** `==marked==`, matched as `**strong**` is: the marks stand against the words. */
const highlight: Grammar = {
  defineNodes: [{ name: "Highlight" }, { name: "HighlightMark", style: tags.processingInstruction }],
  parseInline: [{
    name: "Highlight",
    after: "Emphasis",
    parse(cx, next, pos) {
      if (next !== EQUALS || cx.char(pos + 1) !== EQUALS || cx.char(pos + 2) === EQUALS) return -1;
      const before = cx.slice(pos - 1, pos);
      const after = cx.slice(pos + 2, pos + 3);
      const opens = after !== "" && !/\s/.test(after);
      const closes = before !== "" && !/\s/.test(before);
      return cx.addDelimiter(HIGHLIGHT, pos, pos + 2, opens, closes);
    },
  }],
};

const FENCE = /^(?:---|\.\.\.)[ \t]*$/;

/** The properties between two `---` at the very top: not a line and a heading. */
const frontMatter: Grammar = {
  defineNodes: [{ name: "FrontMatter", block: true }],
  parseBlock: [{
    name: "FrontMatter",
    before: "HorizontalRule",
    parse(cx, line) {
      if (cx.lineStart !== 0 || !/^---[ \t]*$/.test(line.text) || !/^[\w"'-][^:]*:(?:\s|$)/.test(cx.peekLine())) return false;
      let end = line.text.length;
      while (cx.nextLine()) {
        if (/^\s*$/.test(line.text)) break;
        end = cx.lineStart + line.text.length;
        if (FENCE.test(line.text)) {
          cx.nextLine();
          break;
        }
      }
      cx.addElement(cx.elt("FrontMatter", 0, end));
      return true;
    },
  }],
};

const fenceLanguages = new Map<string, LanguageDescription>();

function fenceLanguage(info: string): LanguageDescription | null {
  const id = syntaxLanguageForFence(info.split(/[\s{,]/)[0] ?? "");
  if (!id) return null;
  let known = fenceLanguages.get(id);
  if (!known) {
    known = LanguageDescription.of({
      name: id,
      load: async () => {
        const extension = await loadLanguageSupport(id);
        if (extension instanceof LanguageSupport) return extension;
        const language = extractHighlightLanguage(extension);
        if (!language) throw new Error(`No grammar for ${id}`);
        return new LanguageSupport(language);
      },
    });
    fenceLanguages.set(id, known);
  }
  return known;
}

// What the reading view does not know either: `~a~`, `^a^` and `:a:` stay text.
const AS_READ: Grammar = { remove: ["Subscript", "Superscript", "Emoji"] };

/** The Markdown of the Files pane, as its reading view understands it. */
export const documentMarkdown = markdown({
  base: markdownLanguage,
  extensions: [AS_READ, highlight, frontMatter],
  codeLanguages: fenceLanguage,
});

const cellParser = (markdownLanguage.parser as Parser & { configure(grammar: Grammar): Parser }).configure([AS_READ, highlight, {
  remove: [
    "LinkReference", "IndentedCode", "FencedCode", "Blockquote", "HorizontalRule", "BulletList", "OrderedList",
    "ATXHeading", "HTMLBlock", "SetextHeading", "Table", "TaskList",
  ],
}]);

/** The text of one table cell: words with marks, never a heading or a list. */
export const cellMarkdown = new Language(defineLanguageFacet(), cellParser, [], "markdown-cell");
