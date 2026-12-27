import { describe, expect, it } from "vitest";
import { cellSlot, columnAtEnd, readCell, readTable, rowAfter, tableNames, writeCell, type Change } from "./tableModel";

const table = (source: string) => readTable(source)!;
const apply = (source: string, changes: readonly Change[]) =>
  [...changes].sort((a, b) => b.from - a.from).reduce((text, { from, to, insert }) => text.slice(0, from) + insert + text.slice(to), source);
const write = (source: string, row: number, column: number, words: string) =>
  apply(source, [cellSlot(table(source), row, column, writeCell(words))]);
const words = (source: string) => table(source).rows.map((row) => row.cells.map((cell) => cell.text));

const TIGHT = "|a|b|\n|-|-|\n|c||";
const WIDE = "| Part  | State |\n| :---- | ----: |\n| One   |       |";
const BARE = "a | b\n--- | ---\nc | d";

describe("a Markdown table as text", () => {
  it("knows its cells, with an escaped pipe as a pipe and a pair of backslashes as it is", () => {
    expect(words("| a \\| b | c \\\\ |\n|---|---|\n| `x\\|y` | |")).toEqual([["a | b", "c \\\\"], ["`x|y`", ""]]);
    expect(table(WIDE).align).toEqual(["left", "right"]);
    expect(readTable("a | b\nc | d")).toBeNull();
    expect(readTable("| a | b |\n| --- |")).toBeNull();
  });

  it.each([
    ["a pipe", "x | y", "| x \\| y  | State |"],
    ["one that is escaped already", "x \\| y", "| x \\| y  | State |"],
    ["a pipe behind a pair", "x\\\\|", "| x\\\\\\|  | State |"],
    ["a line break", "x\ny", "| x y  | State |"],
  ])("writes %s so that the cell still ends where it did", (_name, typed, line) => {
    const next = write(WIDE, 0, 0, typed);
    expect(next.split("\n")[0]).toBe(line);
    expect(words(next)[0]![1]).toBe("State");
    expect(readCell(writeCell(typed))).toBe(readCell(writeCell(readCell(writeCell(typed)))));
  });

  it("keeps a backslash at the end away from the border", () => {
    const next = write(TIGHT, 0, 0, "a\\");
    expect(next.split("\n")[0]).toBe("|a\\ |b|");
    expect(words(next)[0]).toEqual(["a\\", "b"]);
  });

  it("changes nothing but the cell, in an empty one, a tight one and one that is not there", () => {
    expect(write(WIDE, 1, 1, "x")).toBe(WIDE.replace("|       |", "| x      |"));
    expect(write(TIGHT, 1, 1, "x")).toBe("|a|b|\n|-|-|\n|c| x |");
    expect(write("| a | b | c |\n|--|--|--|\n| d |", 1, 2, "x")).toBe("| a | b | c |\n|--|--|--|\n| d |  | x |");
    expect(write("a | b | c\n--|--|--\nd", 1, 2, "x")).toBe("a | b | c\n--|--|--\nd |  | x |");
  });

  it("keeps a row without outer pipes a row when its first cell is emptied or looks like a list", () => {
    expect(words(write(BARE, 1, 0, ""))[1]).toEqual(["", "d"]);
    expect(write(BARE, 1, 0, "- c")).toBe("a | b\n--- | ---\n| - c | d");
  });

  it("adds a row and a column in the table's own hand, also in a quote", () => {
    expect(apply(BARE, columnAtEnd(table(BARE)))).toBe("a | b |  |\n--- | --- | --- |\nc | d |  |");
    expect(words(apply(BARE, columnAtEnd(table(BARE))))).toEqual([["a", "b", ""], ["c", "d", ""]]);
    const quoted = "> | a | b |\n> |---|---|\n> | c |  ";
    expect(apply(quoted, [rowAfter(table(quoted), 1)])).toBe(`${quoted}\n> |  |  |`);
    expect(apply(quoted, columnAtEnd(table(quoted)))).toBe("> | a | b |  |\n> |---|---| --- |\n> | c |  |  |  ");
    expect(apply(WIDE, [rowAfter(table(WIDE), 0)])).toBe(WIDE.replace("----: |\n", "----: |\n|  |  |\n"));
  });

  it("is known by its headings and its order, wherever it stands but in code", () => {
    const one = "| a | b |\n|---|---|\n| c | d |";
    const text = `${one}\r\n\r\n\`\`\`\n${one}\n\`\`\`\n\n> ${one.replaceAll("\n", "\n> ")}\n\n| a \\| b |\n|---|\n`;
    expect([...tableNames(text)]).toEqual([[1, "a | b"], [11, "a | b #2"], [15, "a | b #3"]]);
  });
});
