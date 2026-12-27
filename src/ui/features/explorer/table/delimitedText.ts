// A table kept in a text file (CSV, TSV). Every field remembers how it is
// written, so what is not changed is given back byte for byte: quotes, spaces,
// line ends, rows of uneven length, a byte order mark.

type Cell = Readonly<{ value: string; raw: string }>;
type Row = Readonly<{ cells: readonly Cell[]; end: string }>;
export type DelimitedTable = Readonly<{
  /** What stands before the first field. */
  lead: string;
  delimiter: string;
  /** The line end this file uses. */
  lineEnd: string;
  rows: readonly Row[];
}>;
export type TableProblem = Readonly<{ problem: string }>;

const MOST_FIELDS = 300_000;
const EMPTY: Cell = { value: "", raw: "" };

export const isTablePath = (path: string) => /\.(csv|tsv)$/i.test(path);

/** The separator that splits the first line into the most fields. */
function delimiterOf(text: string, path: string): string {
  if (/\.tsv$/i.test(path)) return "\t";
  const counts = new Map([[",", 0], [";", 0], ["\t", 0], ["|", 0]]);
  let quoted = false;
  for (const mark of text.slice(0, 10_000)) {
    if (mark === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (mark === "\n" || mark === "\r") break;
    else if (counts.has(mark)) counts.set(mark, counts.get(mark)! + 1);
  }
  return [...counts].reduce((most, next) => next[1] > most[1] ? next : most)[0];
}

const linesIn = (text: string) => text.match(/\r\n|\n|\r/g)?.length ?? 0;

export function readTable(contents: string, path: string): DelimitedTable | TableProblem {
  const lead = contents.startsWith("\uFEFF") ? "\uFEFF" : "";
  const text = contents.slice(lead.length);
  if (!text.trim()) return { problem: "The file is empty." };
  const delimiter = delimiterOf(text, path);
  const plain = new RegExp(`[^${delimiter === "|" ? "\\|" : delimiter}\\r\\n]*`, "y");
  const rows: Row[] = [];
  let cells: Cell[] = [];
  let fields = 0;
  let at = 0;
  const line = () => linesIn(text.slice(0, at)) + 1;
  while (at < text.length || cells.length) {
    const from = at;
    let value: string;
    if (text[at] === '"') {
      let close = at + 1;
      for (;;) {
        close = text.indexOf('"', close);
        if (close < 0) return { problem: `A quote in line ${line()} is never closed.` };
        if (text[close + 1] !== '"') break;
        close += 2;
      }
      value = text.slice(at + 1, close).replaceAll('""', '"');
      at = close + 1;
      if (at < text.length && text[at] !== delimiter && text[at] !== "\n" && text[at] !== "\r") {
        return { problem: `Line ${line()} has text after a closing quote.` };
      }
    } else {
      plain.lastIndex = at;
      value = plain.exec(text)![0];
      at += value.length;
    }
    cells.push({ value, raw: text.slice(from, at) });
    if ((fields += 1) > MOST_FIELDS) return { problem: "The table is too large to show." };
    if (text[at] === delimiter) {
      at += 1;
      // A separator at the very end has an empty field after it.
      if (at < text.length) continue;
      cells.push(EMPTY);
    }
    const end = text[at] === "\r" && text[at + 1] === "\n" ? "\r\n" : text[at] ?? "";
    at += end.length;
    rows.push({ cells, end });
    cells = [];
  }
  return { lead, delimiter, lineEnd: rows[0]!.end || "\n", rows };
}

export function tableText({ lead, delimiter, rows }: DelimitedTable): string {
  return lead + rows.map((row) => row.cells.map((cell) => cell.raw).join(delimiter) + row.end).join("");
}

function written(value: string, before: Cell, table: DelimitedTable, alone: boolean): Cell {
  const text = value.replace(/\r\n|\n|\r/g, table.lineEnd);
  // An empty field alone in its row would be no row at all.
  const quoted = before.raw.startsWith('"') || text.includes(table.delimiter) || /["\r\n]/.test(text) || (alone && !text);
  return { value: text, raw: quoted ? `"${text.replaceAll('"', '""')}"` : text };
}

/** The table with one field changed; the same table when nothing changed. */
export function setCell(table: DelimitedTable, row: number, column: number, value: string): DelimitedTable {
  const { cells, end } = table.rows[row]!;
  const before = cells[column] ?? EMPTY;
  if (before.value === value || before.value.replace(/\r\n/g, "\n") === value) return table;
  const next = [...cells];
  while (next.length < column) next.push(EMPTY);
  next[column] = written(value, before, table, cells.length <= 1 && column === 0);
  const rows = [...table.rows];
  rows[row] = { cells: next, end };
  return { ...table, rows };
}

/** First and last line of each row in the file. */
export function rowLines({ rows }: DelimitedTable): [number, number][] {
  let line = 1;
  return rows.map(({ cells }) => {
    const first = line;
    for (const { raw } of cells) if (raw.startsWith('"')) line += linesIn(raw);
    line += 1;
    return [first, line - 1];
  });
}

const words = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const amount = (value: string) => value.trim() ? Number(value) : Number.NaN;

/** Numbers by size, words as people sort them, empty fields last in both directions. */
export function compareCells(a: string, b: string, direction: 1 | -1): number {
  if (!a || !b) return a ? -1 : b ? 1 : 0;
  const difference = amount(a) - amount(b);
  return (Number.isNaN(difference) ? words.compare(a, b) : difference) * direction;
}
