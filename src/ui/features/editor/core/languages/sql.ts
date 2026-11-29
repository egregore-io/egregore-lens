import type { Extension } from "@codemirror/state";
import { StreamLanguage, type StringStream } from "@codemirror/language";

interface SqlState {
  inBlockComment: boolean;
  inSingleQuote: boolean;
}

const SQL_KEYWORDS = new Set([
  "all",
  "alter",
  "analyze",
  "and",
  "as",
  "asc",
  "begin",
  "between",
  "by",
  "cascade",
  "case",
  "check",
  "commit",
  "conflict",
  "constraint",
  "create",
  "cross",
  "current",
  "database",
  "default",
  "delete",
  "desc",
  "distinct",
  "do",
  "drop",
  "else",
  "end",
  "except",
  "exists",
  "explain",
  "fetch",
  "first",
  "following",
  "foreign",
  "from",
  "full",
  "function",
  "group",
  "having",
  "if",
  "ilike",
  "in",
  "index",
  "inner",
  "insert",
  "intersect",
  "into",
  "is",
  "join",
  "key",
  "last",
  "left",
  "like",
  "limit",
  "not",
  "nothing",
  "nulls",
  "offset",
  "on",
  "or",
  "order",
  "outer",
  "over",
  "partition",
  "pragma",
  "preceding",
  "primary",
  "procedure",
  "range",
  "recursive",
  "references",
  "replace",
  "restrict",
  "returning",
  "right",
  "rollback",
  "row",
  "rows",
  "schema",
  "select",
  "set",
  "table",
  "temp",
  "temporary",
  "then",
  "transaction",
  "trigger",
  "unbounded",
  "union",
  "unique",
  "update",
  "using",
  "values",
  "view",
  "when",
  "where",
  "window",
  "with",
]);

const SQL_TYPES = new Set([
  "array",
  "bigint",
  "bigserial",
  "blob",
  "bool",
  "boolean",
  "bytea",
  "char",
  "date",
  "decimal",
  "double",
  "float",
  "int",
  "integer",
  "interval",
  "json",
  "jsonb",
  "numeric",
  "real",
  "serial",
  "smallint",
  "text",
  "time",
  "timestamp",
  "timestamptz",
  "tinyint",
  "uuid",
  "varchar",
]);

function continueBlockComment(stream: StringStream, state: SqlState): string {
  while (!stream.eol()) {
    if (stream.match("*/")) {
      state.inBlockComment = false;
      return "blockComment";
    }
    stream.next();
  }
  return "blockComment";
}

function continueSingleQuote(stream: StringStream, state: SqlState): string {
  while (!stream.eol()) {
    if (stream.next() === "'") {
      if (stream.peek() === "'") {
        stream.next();
      } else {
        state.inSingleQuote = false;
        return "string";
      }
    }
  }
  return "string";
}

function readIdentifierQuote(stream: StringStream, quote: '"' | "`"): void {
  while (!stream.eol()) {
    if (stream.next() === quote) {
      if (stream.peek() === quote) {
        stream.next();
      } else {
        break;
      }
    }
  }
}

const sqlStream = StreamLanguage.define<SqlState>({
  name: "sql",
  startState: () => ({
    inBlockComment: false,
    inSingleQuote: false,
  }),
  copyState: (state) => ({
    inBlockComment: state.inBlockComment,
    inSingleQuote: state.inSingleQuote,
  }),
  token(stream, state) {
    if (state.inBlockComment) {
      return continueBlockComment(stream, state);
    }
    if (state.inSingleQuote) {
      return continueSingleQuote(stream, state);
    }

    if (stream.eatSpace()) return null;

    // Comments
    if (stream.match("--")) {
      stream.skipToEnd();
      return "lineComment";
    }
    if (stream.match("/*")) {
      state.inBlockComment = true;
      return continueBlockComment(stream, state);
    }

    // String literals
    if (stream.eat("'")) {
      state.inSingleQuote = true;
      return continueSingleQuote(stream, state);
    }

    // Quoted identifiers
    if (stream.eat('"')) {
      readIdentifierQuote(stream, '"');
      return "propertyName";
    }
    if (stream.eat("`")) {
      readIdentifierQuote(stream, "`");
      return "propertyName";
    }

    // Parameter placeholders (`$1`, `:name`, `?`)
    if (stream.match(/^(?:\$\d+|:[A-Za-z_][A-Za-z0-9_]*|\?)/)) {
      return "atom";
    }

    // Numbers
    if (stream.match(/^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/)) {
      return "number";
    }

    // Words: keywords, types, booleans, null, functions, identifiers
    if (stream.match(/^[A-Za-z_][A-Za-z0-9_]*/)) {
      const lower = stream.current().toLowerCase();
      if (lower === "true" || lower === "false") return "bool";
      if (lower === "null") return "null";
      if (SQL_KEYWORDS.has(lower)) return "keyword";
      if (SQL_TYPES.has(lower)) return "typeName";
      if (stream.match(/^\s*\(/, false)) return "variableName.function";
      return "variableName";
    }

    // Operators and punctuation
    if (stream.match(/^(?:<>|!=|<=|>=|\|\||::|[=<>+\-*/%])/)) {
      return "operator";
    }
    if (stream.eat(/[()]/)) return "paren";
    if (stream.eat(/[,;.]/)) return "punctuation";

    stream.next();
    return null;
  },
});

export function sqlLanguage(): Extension {
  return sqlStream;
}
