/**
 * The widths people pulled the columns of a Markdown table to. Markdown has
 * no place for them, so they are kept here, by file and table, and never
 * written into the file.
 */
const STORAGE_KEY = "lens.files.tableWidths";
const MOST_FILES = 200;
const MOST_TABLES = 40;

type Kept = [path: string, tables: [table: string, widths: number[]][]][];

const isWidths = (value: unknown): value is number[] =>
  Array.isArray(value) && value.length > 0 && value.every((width) => Number.isFinite(width) && width > 0 && width < 10_000);

function read(): Kept {
  try {
    const kept: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(kept)) return [];
    return kept.flatMap((entry): Kept => {
      if (!Array.isArray(entry) || typeof entry[0] !== "string" || !Array.isArray(entry[1])) return [];
      const tables = entry[1].filter((table): table is [string, number[]] =>
        Array.isArray(table) && typeof table[0] === "string" && isWidths(table[1]));
      return [[entry[0], tables]];
    });
  } catch {
    return [];
  }
}

export function readTableWidths(path: string, table: string): readonly number[] | null {
  return read().find(([file]) => file === path)?.[1].find(([name]) => name === table)?.[1] ?? null;
}

export function writeTableWidths(path: string, table: string, widths: readonly number[]): void {
  const kept = read();
  const tables = kept.find(([file]) => file === path)?.[1].filter(([name]) => name !== table) ?? [];
  const next: Kept = [
    ...kept.filter(([file]) => file !== path),
    [path, [...tables, [table, widths.map((width) => Math.ceil(width * 100) / 100)] as [string, number[]]].slice(-MOST_TABLES)],
  ];
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next.slice(-MOST_FILES)));
  } catch {
    // Without storage the widths hold for as long as the table is shown.
  }
}
