import type { Extension } from "@codemirror/state";
import { StreamLanguage, type StringStream } from "@codemirror/language";

interface YamlState {
  /** Minimum indentation required to stay inside a block scalar (`|` / `>`). -1 when inactive. */
  blockIndent: number;
  /** True when the current line has already passed a mapping `:` into the value position. */
  inValue: boolean;
}

function readDoubleQuoted(stream: StringStream): void {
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

function readSingleQuoted(stream: StringStream): void {
  while (!stream.eol()) {
    const ch = stream.next();
    if (ch === "'") {
      if (stream.peek() === "'") {
        stream.next();
      } else {
        break;
      }
    }
  }
}

const yamlStream = StreamLanguage.define<YamlState>({
  name: "yaml",
  startState: () => ({ blockIndent: -1, inValue: false }),
  copyState: (state) => ({
    blockIndent: state.blockIndent,
    inValue: state.inValue,
  }),
  token(stream, state) {
    if (stream.sol()) {
      state.inValue = false;
      if (state.blockIndent >= 0) {
        if (stream.match(/^\s*$/)) {
          return null;
        }
        if (stream.indentation() > state.blockIndent) {
          stream.skipToEnd();
          return "string";
        }
        state.blockIndent = -1;
      }
    }

    if (stream.eatSpace()) return null;

    // Comment
    if (stream.peek() === "#") {
      stream.skipToEnd();
      return "lineComment";
    }

    // Document start/end markers and directives
    if (stream.sol()) {
      if (stream.match(/^(?:---|\.\.\.)(?=\s|$)/)) {
        return "meta";
      }
      if (stream.match(/^%(?:YAML|TAG)\b.*/)) {
        return "meta";
      }
    }

    // Quoted strings (may be mapping keys if followed by `:`)
    if (stream.eat('"')) {
      readDoubleQuoted(stream);
      if (!state.inValue && stream.match(/^\s*:(?=\s|$)/, false)) {
        return "propertyName";
      }
      return "string";
    }
    if (stream.eat("'")) {
      readSingleQuoted(stream);
      if (!state.inValue && stream.match(/^\s*:(?=\s|$)/, false)) {
        return "propertyName";
      }
      return "string";
    }

    // Block scalar indicator (`|`, `>`, `|-`, `>+`, etc.) at end of mapping line
    if (state.inValue && stream.match(/^[|>][+-]?\d*(?=\s*(?:#.*)?$)/)) {
      state.blockIndent = stream.indentation();
      return "operator";
    }

    // Anchors, aliases, and tags
    if (stream.match(/^[&*][^\s,[\]{}]+/)) {
      return "atom";
    }
    if (stream.match(/^![^\s,[\]{}]*/)) {
      return "typeName";
    }

    // List item marker
    if (!state.inValue && stream.match(/^-(?=\s|$)/)) {
      return "punctuation";
    }

    // Mapping key (unquoted key followed by `:` + space or EOL)
    if (!state.inValue && stream.match(/^[^:#\s[\]{},][^:#\n]*?(?=\s*:(?:\s|$))/)) {
      return "propertyName";
    }

    // Mapping separator
    if (stream.match(/^:(?=\s|$)/)) {
      state.inValue = true;
      return "punctuation";
    }

    // Flow punctuation
    if (stream.eat(/[{}]/)) return "brace";
    if (stream.eat(/[[\]]/)) return "squareBracket";
    if (stream.eat(/[:,]/)) return "punctuation";

    // Scalar literals in value position (or flow sequences)
    if (stream.match(/^(?:true|false|yes|no|on|off)(?=\s*(?:[,\]}#]|$))/i)) {
      return "bool";
    }
    if (stream.match(/^(?:null|~)(?=\s*(?:[,\]}#]|$))/i)) {
      return "null";
    }
    if (
      stream.match(
        /^(?:[-+]?(?:0x[0-9a-fA-F]+|0o[0-7]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.inf|\.nan))(?=\s*(?:[,\]}#]|$))/i,
      )
    ) {
      return "number";
    }

    // Plain scalar text chunk up to comment/flow delimiter
    if (stream.match(/^[^\s#[\]{},]+/)) {
      return "string";
    }

    stream.next();
    return null;
  },
});

export function yamlLanguage(): Extension {
  return yamlStream;
}
