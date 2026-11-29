import type { Extension } from "@codemirror/state";
import { StreamLanguage, type StringStream } from "@codemirror/language";

interface TomlState {
  multilineQuote: '"""' | "'''" | null;
  inTableHeader: boolean;
  inValue: boolean;
}

function readSingleLineBasicString(stream: StringStream): void {
  let escaped = false;
  while (!stream.eol()) {
    const ch = stream.next();
    if (escaped) {
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === '"') {
      break;
    }
  }
}

function readSingleLineLiteralString(stream: StringStream): void {
  while (!stream.eol()) {
    if (stream.next() === "'") break;
  }
}

function readMultilineString(stream: StringStream, state: TomlState): string {
  const quote = state.multilineQuote!;
  const isBasic = quote === '"""';
  let escaped = false;
  while (!stream.eol()) {
    if (!escaped && stream.match(quote)) {
      state.multilineQuote = null;
      return "string";
    }
    const ch = stream.next();
    if (isBasic) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      }
    }
  }
  return "string";
}

const tomlStream = StreamLanguage.define<TomlState>({
  name: "toml",
  startState: () => ({
    multilineQuote: null,
    inTableHeader: false,
    inValue: false,
  }),
  copyState: (state) => ({
    multilineQuote: state.multilineQuote,
    inTableHeader: state.inTableHeader,
    inValue: state.inValue,
  }),
  token(stream, state) {
    if (state.multilineQuote) {
      return readMultilineString(stream, state);
    }

    if (stream.sol()) {
      state.inTableHeader = false;
      state.inValue = false;
    }

    if (stream.eatSpace()) return null;

    // Comment
    if (stream.peek() === "#") {
      stream.skipToEnd();
      return "lineComment";
    }

    // Table header open/close (only when `[` starts the line's first non-space token)
    if (!state.inValue && stream.pos === stream.indentation() && stream.match(/^\[\[?/)) {
      state.inTableHeader = true;
      return "squareBracket";
    }
    if (state.inTableHeader) {
      if (stream.match(/^\]\]?/)) {
        state.inTableHeader = false;
        return "squareBracket";
      }
      if (stream.eat(".")) return "punctuation";
      if (stream.eat('"')) {
        readSingleLineBasicString(stream);
        return "heading";
      }
      if (stream.eat("'")) {
        readSingleLineLiteralString(stream);
        return "heading";
      }
      if (stream.match(/^[A-Za-z0-9_-]+/)) {
        return "heading";
      }
      stream.next();
      return null;
    }

    // Multiline strings
    if (stream.match('"""')) {
      state.multilineQuote = '"""';
      return readMultilineString(stream, state);
    }
    if (stream.match("'''")) {
      state.multilineQuote = "'''";
      return readMultilineString(stream, state);
    }

    // Single-line strings (or quoted keys before `=`)
    if (stream.eat('"')) {
      readSingleLineBasicString(stream);
      if (!state.inValue && stream.match(/^\s*[.=]/, false)) {
        return "propertyName";
      }
      return "string";
    }
    if (stream.eat("'")) {
      readSingleLineLiteralString(stream);
      if (!state.inValue && stream.match(/^\s*[.=]/, false)) {
        return "propertyName";
      }
      return "string";
    }

    // Key assignment operator
    if (stream.eat("=")) {
      state.inValue = true;
      return "operator";
    }

    // Bare key (before `=`)
    if (!state.inValue && stream.match(/^[A-Za-z0-9_-]+(?=\s*[.=])/)) {
      return "propertyName";
    }

    // Booleans
    if (stream.match(/^(?:true|false)\b/)) {
      return "bool";
    }

    // ISO-8601 date / time / datetime literals
    if (
      stream.match(
        /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?/,
      ) ||
      stream.match(/^\d{2}:\d{2}:\d{2}(?:\.\d+)?/)
    ) {
      return "number";
    }

    // Numbers (hex, octal, binary, float, int, inf, nan)
    if (
      stream.match(
        /^[+-]?(?:0x[0-9a-fA-F][0-9a-fA-F_]*|0o[0-7][0-7_]*|0b[01][01_]*|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?|inf|nan)\b/,
      )
    ) {
      return "number";
    }

    // Inline table key (inside `{ key = val }`)
    if (state.inValue && stream.match(/^[A-Za-z0-9_-]+(?=\s*[.=])/)) {
      return "propertyName";
    }

    if (stream.eat(/[{}]/)) return "brace";
    if (stream.eat(/[[\]]/)) return "squareBracket";
    if (stream.eat(/[.,]/)) return "punctuation";

    stream.next();
    return null;
  },
});

export function tomlLanguage(): Extension {
  return tomlStream;
}
