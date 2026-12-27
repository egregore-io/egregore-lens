/**
 * One Markdown table as text: where its cells are, and the smallest change
 * for each edit. All positions count from the start of the table's first line.
 */
export type Align = "left" | "center" | "right" | null;
export type Cell = Readonly<{
  /** Between the pipes, spaces included. */
  rawFrom: number;
  rawTo: number;
  /** The words. For an empty cell, where they go. */
  from: number;
  to: number;
  /** The words as one writes them: an escaped pipe is a pipe. */
  text: string;
}>;
export type Row = Readonly<{ from: number; to: number; prefix: string; leads: boolean; ends: boolean; cells: readonly Cell[] }>;
export type TableModel = Readonly<{
  source: string;
  columns: number;
  align: readonly Align[];
  /** The heading row first. */
  rows: readonly Row[];
  marks: Row;
}>;
export type Change = Readonly<{ from: number; to: number; insert: string }>;

const PREFIX = /^[ \t>]*/;
const MARKS = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

/** A pair of backslashes stays a pair, so the pipe after it still ends the cell. */
export function readCell(raw: string): string {
  return raw.replace(/\\([\\|])/g, (pair, char: string) => (char === "|" ? "|" : pair));
}

/** The words of a cell as the table holds them: on one line, with every pipe escaped. */
export function writeCell(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, " ").replace(/\\[\\|]|\|/g, (found) => (found === "|" ? "\\|" : found));
}

function readRow(text: string, at: number): Row {
  const prefix = PREFIX.exec(text)![0];
  const end = text.replace(/[ \t]+$/, "").length;
  const pipes: number[] = [];
  for (let i = prefix.length, escaped = false; i < end; i += 1) {
    if (text[i] === "|" && !escaped) pipes.push(i);
    escaped = !escaped && text[i] === "\\";
  }
  const leads = pipes[0] === prefix.length;
  const ends = pipes.length > 0 && pipes.at(-1) === end - 1 && !(leads && pipes.length === 1);
  const inner = pipes.slice(leads ? 1 : 0, ends ? -1 : undefined);
  const edges = [leads ? prefix.length : prefix.length - 1, ...inner, ends ? end - 1 : end];
  const cells: Cell[] = [];
  for (let i = 1; i < edges.length; i += 1) {
    const rawFrom = edges[i - 1]! + 1;
    const rawTo = edges[i]!;
    const raw = text.slice(rawFrom, rawTo);
    const words = raw.trim();
    const from = words ? rawFrom + raw.indexOf(words) : rawFrom + Math.min(1, raw.length);
    cells.push({ rawFrom: at + rawFrom, rawTo: at + rawTo, from: at + from, to: at + from + words.length, text: readCell(words) });
  }
  return { from: at + prefix.length, to: at + Math.max(end, prefix.length), prefix, leads, ends, cells };
}

/** Null when this text is not a table. */
export function readTable(source: string): TableModel | null {
  const lines = source.split("\n");
  if (lines.length < 2 || !MARKS.test(lines[1]!.replace(PREFIX, "")) || !lines[0]!.includes("|")) return null;
  let at = 0;
  const rows = lines.map((line) => {
    const row = readRow(line, at);
    at += line.length + 1;
    return row;
  });
  const [head, marks, ...body] = rows as [Row, Row, ...Row[]];
  if (head.cells.length !== marks.cells.length || body.some((row) => row.from === row.to)) return null;
  const align = marks.cells.map((cell): Align => {
    const start = cell.text.startsWith(":");
    const end = cell.text.endsWith(":");
    return start && end ? "center" : end ? "right" : start ? "left" : null;
  });
  return { source, columns: head.cells.length, align, rows: [head, ...body], marks };
}

/** What would begin another kind of block, were it the first thing on the line. */
const BLOCK_START = /^(?:$|[-+*>#|]|\d+[.)]|```|~~~|<)/;

/** Where the words of a cell go, and what has to stand around them there. */
export function cellSlot(table: TableModel, row: number, column: number, words: string): Change & { before: string; after: string } {
  const line = table.rows[row]!;
  const cell = line.cells[column];
  const next = (to: number) => table.source[to] ?? "";
  if (!cell) {
    const missing = "  |".repeat(column - line.cells.length);
    const before = `${line.ends ? "" : " |"}${missing} `;
    return { from: line.to, to: line.to, insert: `${before}${words} |`, before, after: " |" };
  }
  const empty = cell.from === cell.to;
  const width = cell.rawTo - cell.rawFrom;
  let before = empty && width === 0 ? " " : "";
  let after = empty && width < 2 && words && next(cell.to) === "|" ? " " : "";
  if (column === 0 && !line.leads && BLOCK_START.test(words)) before = `| ${before}`;
  if (!after && /(?:^|[^\\])(?:\\\\)*\\$/.test(words) && next(cell.to) === "|") after = " ";
  return { from: cell.from, to: cell.to, insert: before + words + after, before, after };
}

/** An empty row under `row` (the heading row is 0). */
export function rowAfter(table: TableModel, row: number): Change {
  const line = row === 0 ? table.marks : table.rows[row]!;
  // Behind the spaces a line may end with: they are its own.
  const end = lineEnd(table.source, line.to);
  return { from: end, to: end, insert: `\n${table.marks.prefix}|${"  |".repeat(table.columns)}` };
}

/** An empty column at the end. */
export function columnAtEnd(table: TableModel): Change[] {
  const add = (line: Row, filled: string) => {
    const missing = Math.max(0, table.columns - line.cells.length);
    const text = `${"  |".repeat(missing)}${filled}`;
    // Without a closing pipe this one becomes the border between the two.
    return { from: line.to, to: line.to, insert: line.ends ? text : ` |${text}` };
  };
  return [table.rows[0]!, table.marks, ...table.rows.slice(1)].map((line) => add(line, line === table.marks ? " --- |" : "  |"));
}

function lineEnd(source: string, from: number) {
  const end = source.indexOf("\n", from);
  return end < 0 ? source.length : end;
}

/** What this table is known by, for its widths: its headings. */
export function tableName(table: TableModel): string {
  return table.rows[0]!.cells.map((cell) => cell.text).join(" | ");
}

/** Drawn at once and whole, so one beyond this stays text. */
export const MOST_ROWS = 400;
export const MOST_CELLS = 4000;

/** Tables of one file with the same headings are told apart by their order. */
export function namesInOrder() {
  const seen = new Map<string, number>();
  return (name: string) => {
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return count > 1 ? `${name} #${count}` : name;
  };
}

/** What each table of a text is known by, by its first line (counted from 1). For a view that has only the text. */
export function tableNames(text: string): ReadonlyMap<number, string> {
  const lines = text.split(/\r\n|\r|\n/);
  const names = new Map<number, string>();
  const nameOf = namesInOrder();
  let fence = "";
  for (let at = 0; at < lines.length; at += 1) {
    const mark = /^[ \t>]*(`{3,}|~{3,})/.exec(lines[at]!)?.[1];
    if (mark && (!fence || (mark[0] === fence[0] && mark.length >= fence.length))) fence = fence ? "" : mark;
    if (fence || !lines[at]!.includes("|") || !/-/.test(lines[at + 1] ?? "")) continue;
    const table = readTable(`${lines[at]}\n${lines[at + 1]}`);
    if (!table) continue;
    let end = at + 2;
    while (end < lines.length && lines[end]!.replace(PREFIX, "").trim()) end += 1;
    if (end - at - 1 <= MOST_ROWS && (end - at - 1) * table.columns <= MOST_CELLS) names.set(at + 1, nameOf(tableName(table)));
    at = end - 1;
  }
  return names;
}
