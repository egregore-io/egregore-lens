import type { Extension } from "@codemirror/state";
import { StreamLanguage, type StringStream } from "@codemirror/language";

interface RustState {
  commentDepth: number;
  inString: boolean;
  /** Non-negative when inside a raw string `r#*"..."#*`; -1 otherwise. */
  rawStringHashes: number;
}

const RUST_KEYWORDS = new Set([
  "as",
  "async",
  "await",
  "break",
  "const",
  "continue",
  "crate",
  "dyn",
  "else",
  "enum",
  "extern",
  "fn",
  "for",
  "if",
  "impl",
  "in",
  "let",
  "loop",
  "match",
  "mod",
  "move",
  "mut",
  "pub",
  "ref",
  "return",
  "self",
  "Self",
  "static",
  "struct",
  "super",
  "trait",
  "type",
  "unsafe",
  "use",
  "where",
  "while",
  "yield",
]);

const RUST_TYPES = new Set([
  "bool",
  "char",
  "str",
  "i8",
  "i16",
  "i32",
  "i64",
  "i128",
  "isize",
  "u8",
  "u16",
  "u32",
  "u64",
  "u128",
  "usize",
  "f32",
  "f64",
  "String",
  "Vec",
  "Option",
  "Result",
  "Box",
  "Rc",
  "Arc",
  "HashMap",
  "HashSet",
  "BTreeMap",
  "BTreeSet",
  "Path",
  "PathBuf",
]);

const RUST_ATOMS = new Set(["Some", "None", "Ok", "Err"]);

function continueBlockComment(stream: StringStream, state: RustState): string {
  while (!stream.eol() && state.commentDepth > 0) {
    if (stream.match("/*")) {
      state.commentDepth += 1;
    } else if (stream.match("*/")) {
      state.commentDepth -= 1;
    } else {
      stream.next();
    }
  }
  return "blockComment";
}

function continueString(stream: StringStream, state: RustState): string {
  let escaped = false;
  while (!stream.eol()) {
    const ch = stream.next();
    if (escaped) {
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === '"') {
      state.inString = false;
      break;
    }
  }
  return "string";
}

function continueRawString(stream: StringStream, state: RustState): string {
  const closing = '"' + "#".repeat(state.rawStringHashes);
  while (!stream.eol()) {
    if (stream.match(closing)) {
      state.rawStringHashes = -1;
      break;
    }
    stream.next();
  }
  return "string";
}

const rustStream = StreamLanguage.define<RustState>({
  name: "rust",
  startState: () => ({
    commentDepth: 0,
    inString: false,
    rawStringHashes: -1,
  }),
  copyState: (state) => ({
    commentDepth: state.commentDepth,
    inString: state.inString,
    rawStringHashes: state.rawStringHashes,
  }),
  token(stream, state) {
    if (state.commentDepth > 0) {
      return continueBlockComment(stream, state);
    }
    if (state.inString) {
      return continueString(stream, state);
    }
    if (state.rawStringHashes >= 0) {
      return continueRawString(stream, state);
    }

    if (stream.eatSpace()) return null;

    // Comments
    if (stream.match("//")) {
      stream.skipToEnd();
      return "lineComment";
    }
    if (stream.match("/*")) {
      state.commentDepth = 1;
      return continueBlockComment(stream, state);
    }

    // Attributes (`#[...]` / `#![...]`)
    if (stream.match(/^#!?\[/)) {
      return "meta";
    }

    // Raw strings: `r"..."`, `r#"..."#`, `br#"..."#`
    const rawMatch = stream.match(/^b?r(#*)"/);
    if (rawMatch && Array.isArray(rawMatch)) {
      state.rawStringHashes = rawMatch[1].length;
      return continueRawString(stream, state);
    }

    // Byte / normal strings
    if (stream.match(/^b?"/)) {
      state.inString = true;
      return continueString(stream, state);
    }

    // Char literals (`'a'`, `'\n'`, `'\u{1F600}'`, `b'a'`) vs lifetimes (`'a`, `'static`, `'_`)
    if (stream.match(/^b?'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/)) {
      return "string";
    }
    if (stream.match(/^'(?:_|[A-Za-z_][A-Za-z0-9_]*)/)) {
      return "atom";
    }

    // Numbers with optional Rust type suffix
    if (
      stream.match(
        /^(?:0x[0-9a-fA-F_]+|0o[0-7_]+|0b[01_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)(?:[iu](?:8|16|32|64|128|size)|f(?:32|64))?/,
      )
    ) {
      return "number";
    }

    // Identifiers, keywords, types, macros, function calls
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_]*/)) {
      const word = stream.current();
      if (word === "true" || word === "false") return "bool";
      if (RUST_KEYWORDS.has(word)) return "keyword";
      if (RUST_ATOMS.has(word)) return "atom";
      if (RUST_TYPES.has(word)) return "typeName";
      if (stream.eat("!")) return "meta";
      if (/^[A-Z][A-Za-z0-9_]*$/.test(word)) return "typeName";
      if (stream.match(/^\s*\(/, false)) return "variableName.function";
      return "variableName";
    }

    // Operators and punctuation
    if (stream.match(/^(?:=>|->|::|\.\.=|\.\.|&&|\|\||<<=|>>=|<<|>>|[+\-*/%&|^!=<>]=?)/)) {
      return "operator";
    }
    if (stream.eat(/[{}]/)) return "brace";
    if (stream.eat(/[[\]]/)) return "squareBracket";
    if (stream.eat(/[()]/)) return "paren";
    if (stream.eat(/[,;:.?]/)) return "punctuation";

    stream.next();
    return null;
  },
});

export function rustLanguage(): Extension {
  return rustStream;
}
