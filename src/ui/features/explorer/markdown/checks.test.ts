import { describe, expect, it } from "vitest";
import { boxOnLine, sameBox, setBox } from "./checks";

const LIST = "# Next\n\n- [x] one\n- [ ] two\n- [ ] three\n";

describe("a check box in a text", () => {
  it("is known by its line, in lists of every kind, and changes one character", () => {
    expect(setBox(LIST, boxOnLine(LIST, 4)!, true)).toBe(LIST.replace("[ ] two", "[x] two"));
    expect(boxOnLine("> 1. [X] quoted", 1)).toEqual({ at: 6, checked: true, words: "quoted" });
    expect(boxOnLine("a\r\n\t* [ ] tab", 2)?.at).toBe(7);
    for (const none of ["- [ ]", "- [y] a", "[ ] a", "- [ ]a", "text - [ ] a"]) expect(boxOnLine(none, 1)).toBeNull();
  });

  it("is found again after lines came or went around it, and whatever other boxes say", () => {
    const now = "# Next\n\nNew words.\n\n- [ ] one\n- [ ] two\n- [ ] three\n";
    expect(sameBox(LIST, 4, now)?.words).toBe("two");
    expect(sameBox(LIST, 4, now)?.at).toBe(now.indexOf("] two") - 1);
    expect(sameBox(LIST, 4, "# Now\n- [ ] three\n- [ ] two\n- [ ] four\n")?.words).toBe("two");
  });

  it("is not guessed between twins, nor when its words changed", () => {
    const twins = "- [ ] same\nA\n- [ ] same\nB\n";
    expect(sameBox(twins, 3, "X\n- [ ] same\nC\n- [ ] same\nD\n")).toBeNull();
    expect(sameBox(LIST, 4, LIST.replace("two", "2").replace("Next", "Now").replace("three", "3"))).toBeNull();
  });
});
