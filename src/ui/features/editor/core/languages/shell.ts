import type { Extension } from "@codemirror/state";
import { StreamLanguage, type StringStream } from "@codemirror/language";

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
}

interface ShellState {
  quote: '"' | "'" | null;
  activeHeredoc: PendingHeredoc | null;
  pendingHeredocs: PendingHeredoc[];
}

const SHELL_KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "case",
  "esac",
  "for",
  "select",
  "while",
  "until",
  "do",
  "done",
  "in",
  "function",
  "time",
  "coproc",
  "local",
  "export",
  "readonly",
  "declare",
  "typeset",
  "unset",
  "return",
  "exit",
  "break",
  "continue",
  "shift",
  "source",
  "trap",
  "eval",
  "exec",
  "set",
]);

const SHELL_BUILTINS = new Set([
  "alias",
  "bg",
  "cd",
  "command",
  "echo",
  "fg",
  "getopts",
  "jobs",
  "kill",
  "printf",
  "pwd",
  "read",
  "test",
  "ulimit",
  "umask",
  "unalias",
  "wait",
]);

function continueQuote(stream: StringStream, state: ShellState): string {
  const quote = state.quote!;
  if (quote === "'") {
    while (!stream.eol()) {
      if (stream.next() === "'") {
        state.quote = null;
        return "string";
      }
    }
    return "string";
  }

  let escaped = false;
  while (!stream.eol()) {
    const ch = stream.next();
    if (escaped) {
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === '"') {
      state.quote = null;
      return "string";
    }
  }
  return "string";
}

function unescapeHeredocDelimiter(raw: string): string {
  return raw.replace(/\\(.)/g, "$1");
}

function isHeredocTerminator(line: string, heredoc: PendingHeredoc): boolean {
  const candidate = heredoc.stripTabs ? line.replace(/^\t+/, "") : line;
  return candidate === heredoc.delimiter;
}

const shellStream = StreamLanguage.define<ShellState>({
  name: "shell",
  startState: () => ({
    quote: null,
    activeHeredoc: null,
    pendingHeredocs: [],
  }),
  copyState: (state) => ({
    quote: state.quote,
    activeHeredoc: state.activeHeredoc ? { ...state.activeHeredoc } : null,
    pendingHeredocs: state.pendingHeredocs.map((item) => ({ ...item })),
  }),
  blankLine(state) {
    if (!state.activeHeredoc && state.pendingHeredocs.length > 0) {
      state.activeHeredoc = state.pendingHeredocs.shift()!;
    }
  },
  token(stream, state) {
    if (stream.sol()) {
      if (!state.activeHeredoc && state.pendingHeredocs.length > 0) {
        state.activeHeredoc = state.pendingHeredocs.shift()!;
      }
      if (state.activeHeredoc) {
        if (isHeredocTerminator(stream.string, state.activeHeredoc)) {
          state.activeHeredoc = null;
          stream.skipToEnd();
          return "meta";
        }
        stream.skipToEnd();
        return "string";
      }
    }

    if (state.quote) {
      return continueQuote(stream, state);
    }

    if (stream.eatSpace()) return null;

    // Shebang
    if (stream.sol() && stream.match("#!")) {
      stream.skipToEnd();
      return "meta";
    }

    // Comment
    if (stream.peek() === "#") {
      stream.skipToEnd();
      return "lineComment";
    }

    // Here-string (`<<<`) must be matched before heredoc (`<<`)
    if (stream.match("<<<")) {
      return "operator";
    }

    // Heredoc opener (`<<EOF`, `<<'EOF'`, `<<"EOF"`, `<<\EOF`, `<<-'EOF'`, etc.)
    const heredocMatch = stream.match(
      /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|((?:\\.|[^\s'"#;|&()<>])+))/,
    );
    if (heredocMatch && Array.isArray(heredocMatch)) {
      const stripTabs = heredocMatch[1] === "-";
      const delimiter =
        heredocMatch[2] ??
        heredocMatch[3] ??
        unescapeHeredocDelimiter(heredocMatch[4]);
      if (delimiter) {
        state.pendingHeredocs.push({ delimiter, stripTabs });
      }
      return "operator";
    }

    // Strings
    if (stream.eat('"')) {
      state.quote = '"';
      return continueQuote(stream, state);
    }
    if (stream.eat("'")) {
      state.quote = "'";
      return continueQuote(stream, state);
    }

    // Variables: `$VAR`, `${VAR}`, `$1`, `$?`, `$@`, `$*`, `$#`, `$$`, `$!`
    if (stream.match(/^\$(?:\{[^}\n]*\}|[A-Za-z_][A-Za-z0-9_]*|[0-9?@*#$!-])/)) {
      return "atom";
    }

    // Flags (`--flag`, `-f`)
    if (stream.match(/^--?[A-Za-z0-9][A-Za-z0-9_-]*/)) {
      return "attributeName";
    }

    // Variable assignment (`FOO=...`)
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_]*(?=\+?=)/)) {
      return "propertyName";
    }

    // Numbers
    if (stream.match(/^\d+(?:\.\d+)?(?=\s|[;|&)<>]|$)/)) {
      return "number";
    }

    // Words: keywords, booleans, builtins, identifiers
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_-]*/)) {
      const word = stream.current();
      if (word === "true" || word === "false") return "bool";
      if (SHELL_KEYWORDS.has(word)) return "keyword";
      if (SHELL_BUILTINS.has(word)) return "variableName.function";
      return "variableName";
    }

    // Redirections and shell operators
    if (stream.match(/^(?:&&|\|\||;;|<<-?|>>|\d?>&\d|\d?<>|[|&;<>!=+])/)) {
      return "operator";
    }
    if (stream.eat(/[{}]/)) return "brace";
    if (stream.eat(/[[\]]/)) return "squareBracket";
    if (stream.eat(/[()]/)) return "paren";

    stream.next();
    return null;
  },
});

export function shellLanguage(): Extension {
  return shellStream;
}
