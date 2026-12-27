import { describe, expect, it } from "vitest";
import { compareCells, isTablePath, readTable, rowLines, setCell, tableText, type DelimitedTable } from "./delimitedText";

const read = (text: string, path = "/repo/crew.csv") => {
  const table = readTable(text, path);
  if ("problem" in table) throw new Error(table.problem);
  return table;
};
const values = (table: DelimitedTable) => table.rows.map((row) => row.cells.map((cell) => cell.value));

describe("a table in a text file", () => {
  it("reads quoted fields, separators and line ends inside them, and rows of any length", () => {
    expect(values(read('name,note\r\n"Ada, captain","said ""no""\r\ntwice"\r\nBen\r\n\r\nCy,,x'))).toEqual([
      ["name", "note"], ["Ada, captain", 'said "no"\r\ntwice'], ["Ben"], [""], ["Cy", "", "x"],
    ]);
  });

  it("finds the separator of the file, and takes a tab for tsv", () => {
    expect(read("a;b;c\n1,5;2;3\n").delimiter).toBe(";");
    expect(read("a|b\n1|2\n").delimiter).toBe("|");
    expect(read('"a;b",c\n').delimiter).toBe(",");
    expect(values(read("a,b\tc\n", "/repo/crew.TSV"))).toEqual([["a,b", "c"]]);
    expect(["/r/a.csv", "/r/a.TSV", "/r/csv", "/r/a.csv.md"].map(isTablePath)).toEqual([true, true, false, false]);
  });

  it("gives back every byte of a file it did not change", () => {
    const texts = [
      "", "a", "a\n", "a,b\r\n1,2", '\uFEFF"a" ,b\n', ' spaced , "x" \n5" pipe,ok\n', "a\rb\r", '"",""\n\n\n,\n', "ä,漢\n😀,\"\n\"\r\n",
    ];
    for (const text of texts) {
      const table = readTable(text, "/r/a.csv");
      if (!("problem" in table)) expect(tableText(table)).toBe(text);
    }
    // Any mixture of the characters that matter.
    let seed = 7;
    const next = (below: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % below;
    let readable = 0;
    for (let turn = 0; turn < 6000; turn += 1) {
      const text = Array.from({ length: next(24) }, () => ["a", "1", ",", ";", '"', '""', "\n", "\r\n", " ", "é"][next(10)]).join("");
      const table = readTable(text, "/r/a.csv");
      if ("problem" in table) continue;
      readable += 1;
      expect(tableText(table)).toBe(text);
      const row = next(table.rows.length || 1), column = next(4), value = ["", "x", 'q"q', "a,b;c", "two\nlines"][next(5)]!;
      if (!table.rows.length) continue;
      const changed = read(tableText(setCell(table, row, column, value)), "/r/a.csv");
      if (changed.delimiter === table.delimiter) expect(changed.rows[row]!.cells[column]!.value.replace(/\r\n/g, "\n")).toBe(value);
    }
    expect(readable).toBeGreaterThan(1000);
  });

  it("changes one field and nothing around it", () => {
    const table = read('id, name,"note"\r\n1, Ada,"x"\r\n2,Ben');
    const say = (row: number, column: number, value: string) => tableText(setCell(table, row, column, value));
    expect(say(1, 1, "Eve")).toBe('id, name,"note"\r\n1,Eve,"x"\r\n2,Ben');
    // What was quoted stays quoted; what needs quotes gets them.
    expect(say(1, 2, "y")).toBe('id, name,"note"\r\n1, Ada,"y"\r\n2,Ben');
    expect(say(2, 1, 'B, "en"')).toBe('id, name,"note"\r\n1, Ada,"x"\r\n2,"B, ""en"""');
    // A line end typed in a field is the one the file uses.
    expect(say(2, 1, "B\nen")).toBe('id, name,"note"\r\n1, Ada,"x"\r\n2,"B\r\nen"');
    // A field past the end of a short row brings its separators.
    expect(say(2, 2, "late")).toBe('id, name,"note"\r\n1, Ada,"x"\r\n2,Ben,late');
    expect(setCell(table, 1, 1, " Ada")).toBe(table);
    // The last field of the last row does not take the row with it.
    expect(values(read(tableText(setCell(read("a\nb"), 1, 0, ""))))).toEqual([["a"], [""]]);
  });

  it("leaves a file it cannot read as a table to the text, and says why", () => {
    const problem = (text: string) => { const table = readTable(text, "/r/a.csv"); return "problem" in table ? table.problem : null; };
    expect(problem('a,b\n1,"open\n2,3\n')).toBe("A quote in line 2 is never closed.");
    expect(problem('a,b\n"x"y,3\n')).toBe("Line 2 has text after a closing quote.");
    expect(problem("")).toBe("The file is empty.");
    expect(problem(`${",".repeat(400)}\n`.repeat(900))).toBe("The table is too large to show.");
  });

  it("knows the lines of each row, also where a field has several", () => {
    expect(rowLines(read('a,b\n"x\ny",1\n\nz,2'))).toEqual([[1, 1], [2, 3], [4, 4], [5, 5]]);
  });

  it("puts numbers by size, words as people do, and empty fields last", () => {
    const up = (cells: string[]) => [...cells].sort((a, b) => compareCells(a, b, 1));
    expect(up(["10", "9", "-1", "", "1.25", "1.5"])).toEqual(["-1", "1.25", "1.5", "9", "10", ""]);
    expect(up(["file 10", "File 9", "älter", "zu", "alt"])).toEqual(["alt", "älter", "File 9", "file 10", "zu"]);
    expect(["", "b", "a"].sort((a, b) => compareCells(a, b, -1))).toEqual(["b", "a", ""]);
  });
});
