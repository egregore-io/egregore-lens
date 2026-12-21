import { describe, expect, it, vi } from "vitest";
import { createEditorDocument } from "./document";
import { lensCursorColumnToC39, toC39Anchor } from "./ranges";
import type { EditorRange, TrackedRange } from "./types";

describe("C39 range conversion and anchors", () => {
  it("converts 1-based cursor column to 0-based C39 column", () => {
    expect(lensCursorColumnToC39(1)).toBe(0);
    expect(lensCursorColumnToC39(5)).toBe(4);
  });

  it("converts between EditorRange and C39FileRange with non-BMP, combining marks, CJK, and CRLF", () => {
    const doc = createEditorDocument({
      label: "unicode.md",
      text: "a😀b\r\ne\u0301中文",
    });
    // Line 1: "a😀b" (len 4: 'a'=1, '😀'=2, 'b'=1), break=1, Line 2 starts at 5: "e\u0301中文" (len 4)
    const range: EditorRange = { from: 1, to: 3 }; // "😀"
    expect(doc.slice(range)).toBe("😀");
    expect(doc.toFileRange(range)).toEqual({
      startLine: 1,
      endLine: 1,
      startColumn: 1,
      endColumn: 3,
    });
    expect(doc.fromFileRange({ startLine: 1, endLine: 1, startColumn: 1, endColumn: 3 })).toEqual(range);

    // Whole-lines form maps to line(startLine).from .. line(endLine).to
    expect(doc.fromFileRange({ startLine: 1, endLine: 2 })).toEqual({ from: 0, to: 9 });

    // Refusals: only one column, out of range, or splitting a surrogate pair
    expect(doc.fromFileRange({ startLine: 1, endLine: 1, startColumn: 1 })).toBeNull();
    expect(doc.fromFileRange({ startLine: 1, endLine: 1, endColumn: 2 })).toBeNull();
    expect(doc.fromFileRange({ startLine: 1, endLine: 1, startColumn: 2, endColumn: 3 })).toBeNull(); // splits 😀
    expect(doc.fromFileRange({ startLine: 0, endLine: 1 })).toBeNull();
    expect(doc.fromFileRange({ startLine: 1, endLine: 3 })).toBeNull();

    // Invalid range throws RangeError
    expect(() => doc.toFileRange({ from: -1, to: 1 })).toThrow(RangeError);
    expect(() => doc.toFileRange({ from: 3, to: 2 })).toThrow(RangeError);

    doc.dispose({ unsaved: "consumer-owns" });
    // Retained reads still work against final snapshot after disposal
    expect(doc.toFileRange(range)).toEqual({
      startLine: 1,
      endLine: 1,
      startColumn: 1,
      endColumn: 3,
    });
    expect(doc.fromFileRange({ startLine: 1, endLine: 2 })).toEqual({ from: 0, to: 9 });
  });

  it("toC39Anchor normalizes to LF and refuses whitespace-only or > 4000-char quotes", () => {
    const doc = createEditorDocument({ label: "crlf.txt", text: "alpha\r\nbeta\r\ngamma" });
    doc.acknowledgeSaved({ version: 0, revision: "r0" });
    const tracked = doc.trackRange({ from: 0, to: 10 }); // "alpha\r\nbeta" in CM doc units (5+1+4)
    expect(tracked.status).toBe("ok");
    if (tracked.status !== "ok") throw new Error("expected ok");
    const frozen = tracked.range.freeze();
    expect("quote" in frozen).toBe(true);
    if (!("quote" in frozen)) throw new Error("expected FrozenAnchor");
    const c39 = toC39Anchor(frozen);
    expect(c39.status).toBe("ok");
    if (c39.status === "ok") {
      expect(c39.anchor.quote).toBe("alpha\nbeta");
    }

    // Whitespace-only quote refused
    const empty = toC39Anchor({ ...frozen, quote: "  \r\n\t " });
    expect(empty).toEqual({ status: "refused", reason: "empty-quote" });

    // > 4000 chars refused
    const tooLong = toC39Anchor({ ...frozen, quote: "x".repeat(4001) });
    expect(tooLong).toEqual({ status: "refused", reason: "too-long" });

    doc.dispose({ unsaved: "consumer-owns" });
  });
});

describe("tracked ranges, freeze, and replaceRange", () => {
  it("tracks edits, deletes when emptied, and freezes only when savedVersion === version", () => {
    const doc = createEditorDocument({ label: "notes.md", text: "hello world" });
    const res = doc.trackRange({ from: 6, to: 11 });
    expect(res.status).toBe("ok");
    if (res.status !== "ok") throw new Error("expected ok");
    const tracked = res.range;

    // Unsaved at revision 0 (savedVersion is null) -> unsaved
    expect(tracked.freeze()).toEqual({ status: "unsaved", version: 0, savedVersion: null });

    // Edit before range shifts it
    const rep = doc.replaceRange({
      target: { from: 0, to: 5 },
      expectText: "hello",
      insert: "greetings",
    });
    expect(rep.status).toBe("applied");
    expect(tracked.current()).toEqual({
      status: "live",
      version: 1,
      range: { from: 10, to: 15 },
      text: "world",
    });

    // Save acknowledgment at revision 1 allows freeze
    expect(doc.acknowledgeSaved({ version: 1, revision: "rev-1" })).toBe("ok");
    const frozen = tracked.freeze();
    expect("quote" in frozen).toBe(true);
    if ("quote" in frozen) {
      expect(frozen.quote).toBe("world");
      expect(frozen.revision).toBe("rev-1");
      expect(frozen.before).toBe("greetings ");
      expect(frozen.after).toBe("");
    }
    // Tracking stops at freeze
    expect(tracked.current()).toEqual({ status: "released" });

    // Deleting tracked range marks it deleted
    const secondResult = doc.trackRange({ from: 0, to: 9 });
    expect(secondResult.status).toBe("ok");
    if (secondResult.status !== "ok") throw new Error("expected ok");
    doc.replaceRange({ target: { from: 0, to: 9 }, expectText: "greetings", insert: "" });
    expect(secondResult.range.current()).toEqual({ status: "deleted" });
    expect(
      doc.replaceRange({ target: secondResult.range, expectText: "greetings", insert: "hi" }),
    ).toEqual({ status: "stale", reason: "range-deleted" });

    doc.dispose({ unsaved: "consumer-owns" });
    expect(secondResult.range.current()).toEqual({ status: "disposed" });
    expect(secondResult.range.freeze()).toEqual({ status: "disposed" });
  });

  it("enforces 10-step replaceRange validation, WeakMap ownership, and single-Undo atomicity", () => {
    const docA = createEditorDocument({ label: "a.txt", text: "foo\r\nbar" });
    const docB = createEditorDocument({ label: "b.txt", text: "foo\r\nbar" });

    // Foreign tracked range is refused/invalid even if expectVersion is stale
    const foreignRes = docB.trackRange({ from: 0, to: 3 });
    if (foreignRes.status !== "ok") throw new Error("expected ok");
    expect(
      docA.replaceRange({
        target: foreignRes.range,
        expectText: "foo",
        expectVersion: 999,
        insert: "baz",
      }),
    ).toEqual({ status: "refused", reason: "invalid" });

    // Accessor-bearing plain target is refused WITHOUT invoking the getter
    const getterSpy = vi.fn(() => 0);
    const accessorTarget = {};
    Object.defineProperty(accessorTarget, "from", { get: getterSpy, enumerable: true });
    Object.defineProperty(accessorTarget, "to", { value: 3, enumerable: true });
    expect(
      docA.replaceRange({
        target: accessorTarget as unknown as EditorRange,
        expectText: "foo",
        insert: "baz",
      }),
    ).toEqual({ status: "refused", reason: "invalid" });
    expect(getterSpy).not.toHaveBeenCalled();

    // Plain record with own `current` property is refused WITHOUT invoking it
    const currentSpy = vi.fn(() => ({ status: "live" }));
    const forged = { from: 0, to: 3, current: currentSpy };
    expect(
      docA.replaceRange({
        target: forged as unknown as TrackedRange,
        expectText: "foo",
        insert: "baz",
      }),
    ).toEqual({ status: "refused", reason: "invalid" });
    expect(currentSpy).not.toHaveBeenCalled();

    // Stale version and stale text refusals
    expect(
      docA.replaceRange({ target: { from: 0, to: 3 }, expectText: "foo", expectVersion: 99, insert: "baz" }),
    ).toEqual({ status: "stale", reason: "version-mismatch" });
    expect(
      docA.replaceRange({ target: { from: 0, to: 3 }, expectText: "nope", insert: "baz" }),
    ).toEqual({ status: "stale", reason: "text-mismatch" });

    // Normalizes inserted breaks to CRLF and applies as a single Undo step
    const applied = docA.replaceRange({
      target: { from: 0, to: 3 },
      expectText: "foo",
      insert: "one\ntwo",
    });
    expect(applied.status).toBe("applied");
    expect(docA.text()).toBe("one\r\ntwo\r\nbar");
    expect(docA.runCommand("edit.undo")).toBe("ran");
    expect(docA.text()).toBe("foo\r\nbar");

    // Read-only refuses even with stale version (step 7 before step 8)
    const ro = createEditorDocument({ label: "ro.txt", text: "abc", readOnly: true });
    expect(
      ro.replaceRange({ target: { from: 0, to: 3 }, expectText: "abc", expectVersion: 99, insert: "xyz" }),
    ).toEqual({ status: "refused", reason: "read-only" });

    docA.dispose({ unsaved: "consumer-owns" });
    docB.dispose({ unsaved: "consumer-owns" });
    ro.dispose({ unsaved: "consumer-owns" });
    expect(
      docA.replaceRange({ target: { from: 0, to: 3 }, expectText: "foo", insert: "x" }),
    ).toEqual({ status: "refused", reason: "disposed" });
  });
});
