import { expect, it } from "vitest";
import { opcodes, ratio, shortDiff } from "./sequence";

it("maps repeated lines by the earliest longest match", () => {
  expect(opcodes(["a","b","a"],["b","a","b"])).toEqual([
    ["insert",0,0,0,1], ["equal",0,2,1,3], ["delete",2,3,3,3],
  ]);
  expect(opcodes([],[])).toEqual([]);
});
it("counts Unicode code points and respects the directional tie break", () => {
  expect(ratio("😀x","😀z")).toBe(0.5);
  expect(ratio("tide","diet")).toBe(0.25);
  expect(ratio("diet","tide")).toBe(0.5);
  expect(ratio("","")).toBe(1);
});
it("formats unified hunks without a file header", () => {
  expect(shortDiff(["a","b","c","d","e","f"],["A","b","c","d","e","F"])).toEqual({
    text:"@@ -1,2 +1,2 @@\n-a\n+A\n b\n@@ -5,2 +5,2 @@\n e\n-f\n+F", added:2,removed:2,truncated:false,
  });
  expect(shortDiff(["one"],[]).text).toBe("@@ -1 +0,0 @@\n-one");
  expect(shortDiff([],["new"]).text).toBe("@@ -0,0 +1 @@\n+new");
});
it("bounds the preview without limiting counts", () => {
  const big = shortDiff([],Array.from({length:1000},(_,i)=>"line "+i),1,20);
  expect(big.added).toBe(1000);
  expect(big.truncated).toBe(true);
  expect(big.text.split("\n").at(-1)).toBe("… 981 more diff lines");
});
