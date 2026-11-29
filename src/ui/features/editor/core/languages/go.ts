import type { Extension } from "@codemirror/state";
import { StreamLanguage, type StringStream } from "@codemirror/language";

interface GoState {
  inBlockComment: boolean;
  inRawString: boolean;
}

const GO_KEYWORDS = new Set([
  "break",
  "case",
  "chan",
  "const",
  "continue",
  "default",
  "defer",
  "else",
  "fallthrough",
  "for",
  "func",
  "go",
  "goto",
  "if",
  "import",
  "interface",
  "map",
  "package",
  "range",
  "return",
  "select",
  "struct",
  "switch",
  "type",
  "var",
]);

const GO_TYPES = new Set([
  "any",
  "bool",
  "byte",
  "comparable",
  "complex64",
  "complex128",
  "error",
  "float32",
  "float64",
  "int",
  "int8",
  "int16",
  "int32",
  "int64",
  "rune",
  "string",
  "uint",
  "uint8",
  "uint16",
  "uint32",
  "uint64",
  "uintptr",
]);

const GO_BUILTINS = new Set([
  "append",
  "cap",
  "clear",
  "close",
  "complex",
  "copy",
  "delete",
  "imag",
  "len",
  "make",
  "max",
  "min",
  "new",
  "panic",
  "print",
  "println",
  "real",
  "recover",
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

function continueBlockComment(stream: StringStream, state: GoState): string {
  while (!stream.eol()) {
    if (stream.match("*/")) {
      state.inBlockComment = false;
      return "blockComment";
    }
    stream.next();
  }
  return "blockComment";
}

function continueRawString(stream: StringStream, state: GoState): string {
  while (!stream.eol()) {
    if (stream.next() === "`") {
      state.inRawString = false;
      return "string";
    }
  }
  return "string";
}

const goStream = StreamLanguage.define<GoState>({
  name: "go",
  startState: () => ({
    inBlockComment: false,
    inRawString: false,
  }),
  copyState: (state) => ({
    inBlockComment: state.inBlockComment,
    inRawString: state.inRawString,
  }),
  token(stream, state) {
    if (state.inBlockComment) {
      return continueBlockComment(stream, state);
    }
    if (state.inRawString) {
      return continueRawString(stream, state);
    }

    if (stream.eatSpace()) return null;

    // Comments
    if (stream.match("//")) {
      stream.skipToEnd();
      return "lineComment";
    }
    if (stream.match("/*")) {
      state.inBlockComment = true;
      return continueBlockComment(stream, state);
    }

    // Raw string
    if (stream.eat("`")) {
      state.inRawString = true;
      return continueRawString(stream, state);
    }

    // Interpreted string and rune literals
    if (stream.eat('"')) {
      readQuoted(stream, '"');
      return "string";
    }
    if (stream.eat("'")) {
      readQuoted(stream, "'");
      return "string";
    }

    // Numbers (hex, octal, binary, decimal, float, imaginary)
    if (
      stream.match(
        /^(?:0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)i?/,
      )
    ) {
      return "number";
    }

    // Identifiers, keywords, types, builtins
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_]*/)) {
      const word = stream.current();
      if (word === "true" || word === "false") return "bool";
      if (word === "nil") return "null";
      if (word === "iota") return "atom";
      if (GO_KEYWORDS.has(word)) return "keyword";
      if (GO_TYPES.has(word)) return "typeName";
      if (GO_BUILTINS.has(word) || stream.match(/^\s*\(/, false)) {
        return "variableName.function";
      }
      return "variableName";
    }

    // Operators & punctuation
    if (stream.match(/^(?::=|<-|\.\.\.|&&|\|\||<<=|>>=|&\^=|&\^|<<|>>|\+\+|--|[+\-*/%&|^!=<>]=?)/)) {
      return "operator";
    }
    if (stream.eat(/[{}]/)) return "brace";
    if (stream.eat(/[[\]]/)) return "squareBracket";
    if (stream.eat(/[()]/)) return "paren";
    if (stream.eat(/[,;:.]/)) return "punctuation";

    stream.next();
    return null;
  },
});

export function goLanguage(): Extension {
  return goStream;
}
