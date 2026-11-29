import type { Extension } from "@codemirror/state";
import { StreamLanguage, type StringStream } from "@codemirror/language";

interface ScssState {
  inBlockComment: boolean;
}

const SCSS_KEYWORDS = new Set([
  "and",
  "as",
  "from",
  "in",
  "not",
  "only",
  "or",
  "through",
  "to",
  "with",
]);

function readQuoted(stream: StringStream, quote: '"' | "'"): void {
  let escaped = false;
  while (!stream.eol()) {
    const ch = stream.next();
    if (escaped) {
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === quote) {
      break;
    }
  }
}

function continueBlockComment(stream: StringStream, state: ScssState): string {
  while (!stream.eol()) {
    if (stream.match("*/")) {
      state.inBlockComment = false;
      return "blockComment";
    }
    stream.next();
  }
  return "blockComment";
}

const scssStream = StreamLanguage.define<ScssState>({
  name: "scss",
  startState: () => ({ inBlockComment: false }),
  copyState: (state) => ({ inBlockComment: state.inBlockComment }),
  token(stream, state) {
    if (state.inBlockComment) {
      return continueBlockComment(stream, state);
    }

    if (stream.eatSpace()) return null;

    // SCSS single-line comment and CSS block comment
    if (stream.match("//")) {
      stream.skipToEnd();
      return "lineComment";
    }
    if (stream.match("/*")) {
      state.inBlockComment = true;
      return continueBlockComment(stream, state);
    }

    // Quoted strings
    if (stream.eat('"')) {
      readQuoted(stream, '"');
      return "string";
    }
    if (stream.eat("'")) {
      readQuoted(stream, "'");
      return "string";
    }

    // SCSS interpolation opener `#{`
    if (stream.match("#{")) {
      return "punctuation";
    }

    // SCSS variables (`$accent`, `$space-md`)
    if (stream.match(/^\$[A-Za-z_][A-Za-z0-9_-]*/)) {
      return "atom";
    }

    // At-rules (`@use`, `@mixin`, `@include`, `@media`, `@if`, etc.)
    if (stream.match(/^@[A-Za-z_-][A-Za-z0-9_-]*/)) {
      return "keyword";
    }

    // Flags (`!important`, `!default`, `!global`, `!optional`)
    if (stream.match(/^!(?:important|default|global|optional)\b/)) {
      return "keyword";
    }

    // Hex color literals vs ID selectors
    if (stream.match(/^#[0-9a-fA-F]{3,8}\b/)) {
      return "atom";
    }
    if (stream.match(/^#[A-Za-z_-][A-Za-z0-9_-]*/)) {
      return "tagName";
    }

    // Numbers with optional units (`12px`, `1.5rem`, `50%`, `-4px`)
    if (stream.match(/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[A-Za-z%]+)?/)) {
      return "number";
    }

    // Pseudo-elements and pseudo-classes (`::before`, `:hover`)
    if (stream.match(/^::?[A-Za-z_-][A-Za-z0-9_-]*/)) {
      return "attributeName";
    }

    // Class selectors (`.panel`, `.btn-primary`)
    if (stream.match(/^\.[A-Za-z_-][A-Za-z0-9_-]*/)) {
      return "tagName";
    }

    // Custom properties (`--lens-accent`) and standard CSS properties (`display:`)
    if (stream.match(/^--[A-Za-z0-9_-]+/)) {
      return "propertyName";
    }
    if (stream.match(/^[A-Za-z_-][A-Za-z0-9_-]*(?=\s*:(?!:)(?:\s|$))/)) {
      return "propertyName";
    }

    // Identifiers: booleans, null, keywords, functions, values/tag names
    if (stream.match(/^[A-Za-z_-][A-Za-z0-9_-]*/)) {
      const word = stream.current();
      if (word === "true" || word === "false") return "bool";
      if (word === "null") return "null";
      if (SCSS_KEYWORDS.has(word)) return "keyword";
      if (stream.match(/^\s*\(/, false)) return "variableName.function";
      return "variableName";
    }

    // Nesting parent selector and combinators/operators
    if (stream.eat("&")) return "keyword";
    if (stream.match(/^(?:==|!=|<=|>=|[+\-*/%>~])/)) return "operator";
    if (stream.eat(/[{}]/)) return "brace";
    if (stream.eat(/[[\]]/)) return "squareBracket";
    if (stream.eat(/[()]/)) return "paren";
    if (stream.eat(/[:;,]/)) return "punctuation";

    stream.next();
    return null;
  },
});

export function scssLanguage(): Extension {
  return scssStream;
}
