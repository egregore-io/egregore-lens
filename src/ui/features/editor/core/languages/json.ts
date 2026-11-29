import type { Extension } from "@codemirror/state";
import { StreamLanguage, type StringStream } from "@codemirror/language";

interface JsonState {
  inBlockComment: boolean;
}

function readString(stream: StringStream): void {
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

const jsonStream = StreamLanguage.define<JsonState>({
  name: "json",
  startState: () => ({ inBlockComment: false }),
  copyState: (state) => ({ inBlockComment: state.inBlockComment }),
  token(stream, state) {
    if (state.inBlockComment) {
      while (!stream.eol()) {
        if (stream.match("*/")) {
          state.inBlockComment = false;
          return "blockComment";
        }
        stream.next();
      }
      return "blockComment";
    }

    if (stream.eatSpace()) return null;

    // JSONC line and block comments
    if (stream.match("//")) {
      stream.skipToEnd();
      return "lineComment";
    }
    if (stream.match("/*")) {
      state.inBlockComment = true;
      while (!stream.eol()) {
        if (stream.match("*/")) {
          state.inBlockComment = false;
          return "blockComment";
        }
        stream.next();
      }
      return "blockComment";
    }

    if (stream.eat('"')) {
      readString(stream);
      return stream.match(/^\s*:/, false) ? "propertyName" : "string";
    }

    if (stream.match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/)) {
      return "number";
    }

    if (stream.match(/^(?:true|false)\b/)) {
      return "bool";
    }

    if (stream.match(/^null\b/)) {
      return "null";
    }

    if (stream.eat(/[{}]/)) return "brace";
    if (stream.eat(/[[\]]/)) return "squareBracket";
    if (stream.eat(/[:,]/)) return "punctuation";

    stream.next();
    return null;
  },
});

export function jsonLanguage(): Extension {
  return jsonStream;
}
