import { describe, expect, it } from "vitest";
import { relocate, splitLines } from "./fileAnchors";

const placed = (start_line: number, end_line = start_line) => ({ start_line, end_line, state: "placed", drift_line: null });

describe("file comment relocation", () => {
  it("retains trailing lines and maps the full extent of a truncated anchor", () => {
    expect(splitLines("a\rb\r\nc\n")).toEqual(["a", "b", "c", ""]);
    const old_lines = Array.from({ length: 20 }, (_, i) => "row " + (i + 1));
    expect(relocate({ anchor: "row 4\nrow 5", start_line: 4, end_line: 9, old_lines, new_lines: ["top", ...old_lines] }))
      .toEqual(placed(5, 10));
  });
  it.each([["- [ ] one", "- [x] one"], ["> 1. [X] one", "> 1. [ ] one"]])(
    "keeps the same task when its checkbox changes (%s)", (anchor, changed) => {
      expect(relocate({ anchor, block: "list_item", start_line: 1, end_line: 1,
        old_lines: [anchor], new_lines: ["intro", changed] })).toEqual(placed(2));
    },
  );
  it("finds the displayed quote through Markdown highlights", () => {
    expect(relocate({ anchor: "may be ever.", quote: "may be ever.", page: true,
      start_line: 1, end_line: 1, old_lines: null, new_lines: ["# Head", "", "Nothing may be ==ever==."] }))
      .toEqual(placed(3));
  });
  it("disambiguates repeated anchors by mapped position", () => {
    const old_lines = ["intro", "same", "mid", "same"];
    const base = { anchor: "same", start_line: 4, end_line: 4, old_lines };
    expect(relocate({ ...base, new_lines: ["new", ...old_lines] })).toEqual(placed(5));
    expect(relocate({ ...base, old_lines: null, new_lines: ["same", "x", "same", "y", "same"] })).toEqual(placed(3));
  });
  it.each([
    ["Intro  paragraph that explains   the plan. ", "placed"],
    ["Intro paragraph that explains the new plan.", "edited"],
    ["Totally different words now.", "drifted"],
  ])("classifies a revised paragraph as %s (%s)", (line, state) => {
    const anchor = "Intro paragraph that explains the plan.";
    expect(relocate({ anchor, start_line: 3, end_line: 3, old_lines: ["# Plan", "", anchor], new_lines: ["# Plan", "", line] }))
      .toMatchObject({ start_line: 3, state });
  });
  it("tracks a unique page quote across reflow and later edits", () => {
    const anchor = "Move this **specific passage**.";
    const old_lines = ["# Plan", "", anchor, "", "## Details"];
    const moved = ["# Plan", "", "## Details", "", anchor];
    const changed = ["# Plan", "", "## Details", "", "Review this **specific", "passage** today."];
    const base = { anchor, start_line: 3, end_line: 3, page: true };
    expect(relocate({ ...base, old_lines, new_lines: moved })).toEqual(placed(5));
    const quoted = { ...base, start_line: 5, end_line: 5, quote: "specific passage" };
    expect(relocate({ ...quoted, old_lines: moved, new_lines: changed })).toEqual(placed(5, 6));
    expect(relocate({ ...quoted, end_line: 6, old_lines: changed, new_lines: changed.slice(2) })).toEqual(placed(3, 4));
  });
  it("rejects duplicate blocks, a surviving twin, separated words and fuzzy page matches", () => {
    const anchor = "We release to the pilot group after review.";
    const old_lines = ["# Plan", "", anchor];
    const copies = [...old_lines, "", "## Elsewhere", "", anchor.replace("pilot", " pilot")];
    const base = { anchor, start_line: 3, end_line: 3, page: true, old_lines };
    expect(relocate({ ...base, new_lines: copies }).state).toBe("drifted");
    expect(relocate({ ...base, old_lines: copies, new_lines: ["# Elsewhere", anchor] }).state).toBe("drifted");
    for (const text of ["pilot group or pilot group?", "pilot\n\ngroup", anchor.replace("group", "team")]) {
      expect(relocate({ ...base, new_lines: splitLines(text), quote: "pilot group" }).state).toBe("drifted");
    }
  });
  it("finds selected words through markup and across lines", () => {
    const base = { anchor: "gone", old_lines: null, start_line: 1, end_line: 1,
      new_lines: ["- Hook scripts are not safe to repeat. `after_receipt` is already",
        "  documented as **at-least-once**; the custom script is not."] };
    expect(relocate({ ...base, quote: "after_receipt is already" })).toEqual(placed(1));
    expect(relocate({ ...base, quote: "is already\ndocumented as at-least-once" })).toEqual(placed(1, 2));
    expect(relocate({ ...base, quote: "- Hook scripts are" })).toEqual(placed(1));
    expect(relocate({ ...base, quote: "ship & review", new_lines: ["> [Ship](url) &amp; <b>review</b>"] })).toEqual(placed(1));
  });
  it("keeps a renumbered item under its heading and refuses a surviving twin elsewhere", () => {
    const old = "# First\n\n1. Audit\n2. Follow up\n\n# Second\n\n1. Scope\n2. Follow up";
    const base = { anchor: "2. Follow up", start_line: 4, end_line: 4, block: "list_item", old_lines: splitLines(old) };
    expect(relocate({ ...base, new_lines: splitLines(old.replace("2. Follow up", "2. Plan\n3. Follow up")) })).toEqual(placed(5));
    expect(relocate({ ...base, new_lines: splitLines(old.replace("2. Follow up\n", "")) }).state).toBe("drifted");
  });
  it("refuses an ambiguous adjacent twin and a delayed pick on a different revision", () => {
    const old_lines = ["# Work", "", "1. Follow up", "2. Ship", ""];
    const base = { anchor: "1. Follow up", start_line: 3, end_line: 3, block: "list_item", old_lines };
    expect(relocate({ ...base, new_lines: ["# Work", "", "1. Follow up", "2. Follow up", "3. Ship", ""] }).state).toBe("drifted");
    expect(relocate({ ...base, old_lines: null, new_lines: old_lines, capture_hash: "a", current_hash: "b" }).state).toBe("drifted");
  });
  it("restores an EOF insertion point only under the same heading occurrence", () => {
    const old_lines = ["# Notes", "- Scope", "# Notes", "- Follow up"];
    const kept = old_lines.slice(0, 3);
    const anchor = { anchor: "- Follow up", block: "list_item", start_line: 4, end_line: 4 };
    const gone = relocate({ ...anchor, old_lines, new_lines: kept });
    expect(gone).toEqual({ start_line: 3, end_line: 3, state: "drifted", drift_line: 4 });
    const drift = { ...anchor, ...gone, current_state: gone.state, old_lines: kept };
    expect(relocate({ ...drift, new_lines: ["# Notes", "- Scope", "- Follow up", "# Notes"] }).state).toBe("drifted");
    expect(relocate({ ...drift, new_lines: ["# Notes", "- Revised Scope", "# Notes", "- Follow up"] })).toEqual(placed(4));
  });
});
