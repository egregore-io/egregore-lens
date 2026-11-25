import { describe, expect, it, vi } from "vitest";
import { Annotation, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, isolateHistory, undo } from "@codemirror/commands";
import {
  MIXED_LINE_ENDINGS_REASON,
  analyzeLineEndings,
  createMixedSource,
  detectLineBreaks,
  fullSerializationCount,
  lineSeparatorExtension,
  lineSeparatorFor,
  normalizeInsertedBreaks,
  serializeDoc,
  serializeDocument,
  serializeRange,
  toSeparator,
} from "./serialize";

const crlf = (doc: string) => EditorState.create({ doc, extensions: lineSeparatorExtension("crlf") });

describe("line-ending detection and analysis", () => {
  it("classifies none, lf, crlf, cr, and mixed in one pass", () => {
    expect(detectLineBreaks("")).toBe("none");
    expect(detectLineBreaks("single line")).toBe("none");
    expect(detectLineBreaks("a\nb\n")).toBe("lf");
    expect(detectLineBreaks("a\r\nb\r\n")).toBe("crlf");
    expect(detectLineBreaks("a\rb\r")).toBe("cr");
    expect(detectLineBreaks("a\r\nb\nc")).toBe("mixed");
    expect(detectLineBreaks("a\nb\rc")).toBe("mixed");
    expect(detectLineBreaks("a\r\nb\rc")).toBe("mixed");
  });

  it("reports mixedLineEndings and readOnlyReason for mixed inputs without converting", () => {
    expect(analyzeLineEndings("a\r\nb\nc")).toEqual({
      lineBreaks: "mixed",
      mixedLineEndings: true,
      readOnlyReason: MIXED_LINE_ENDINGS_REASON,
      separator: "\n",
    });
    expect(analyzeLineEndings("a\r\nb")).toEqual({
      lineBreaks: "crlf",
      mixedLineEndings: false,
      separator: "\r\n",
    });
    expect(analyzeLineEndings("a\rb")).toEqual({
      lineBreaks: "cr",
      mixedLineEndings: false,
      separator: "\r",
    });
    expect(analyzeLineEndings("abc")).toEqual({
      lineBreaks: "none",
      mixedLineEndings: false,
      separator: "\n",
    });
  });

  it("maps lineSeparatorFor only for crlf and cr", () => {
    expect(lineSeparatorFor("crlf")).toBe("\r\n");
    expect(lineSeparatorFor("cr")).toBe("\r");
    expect(lineSeparatorFor("lf")).toBeUndefined();
    expect(lineSeparatorFor("none")).toBeUndefined();
    expect(lineSeparatorFor("mixed")).toBeUndefined();
  });
});

describe("the one serializer", () => {
  it("exports serializeDoc as an alias of serializeDocument and exports normalizeInsertedBreaks", () => {
    expect(serializeDoc).toBe(serializeDocument);
    expect(typeof normalizeInsertedBreaks).toBe("function");
    expect(toSeparator("a\r\nb\rc\nd", "\r\n")).toBe("a\r\nb\r\nc\r\nd");
  });

  it("serializes CRLF and CR with the separator (Text.toString does not)", () => {
    const state = crlf("one\r\ntwo");
    expect(state.doc.toString()).toBe("one\ntwo");
    expect(serializeDocument(state)).toBe("one\r\ntwo");
    const cr = EditorState.create({ doc: "a\rb", extensions: lineSeparatorExtension("cr") });
    expect(serializeDocument(cr)).toBe("a\rb");
    const before = fullSerializationCount();
    serializeDocument(state);
    expect(fullSerializationCount()).toBe(before + 1);
  });

  it("keeps CM offsets distinct from serialized offsets", () => {
    const state = crlf("ab\r\ncd");
    expect(state.doc.length).toBe(5);
    expect(serializeRange(state, { from: 1, to: 4 })).toBe("b\r\nc");
    expect(serializeDocument(state).slice(1, 4)).toBe("b\r\n");
  });

  it("backstop: one lone LF typed into a CRLF document serializes as CRLF and adds a line", () => {
    const state = crlf("one\r\ntwo");
    const next = state.update({ changes: { from: 3, insert: "\n" }, userEvent: "input.type" }).state;
    expect(serializeDocument(next)).toBe("one\r\n\r\ntwo");
    expect(next.doc.lines).toBe(3);
  });

  it("backstop: a lone LF inserted into a CRLF document serializes as CRLF and adds a line", () => {
    const state = crlf("one\r\ntwo");
    const next = state.update({
      changes: { from: 7, insert: "\nx\ny" },
      selection: { anchor: 11 },
      userEvent: "input.paste",
    }).state;
    expect(serializeDocument(next)).toBe("one\r\ntwo\r\nx\r\ny");
    expect(next.doc.lines).toBe(4);
    expect(next.selection.main.head).toBe(11);
  });

  it("backstop in a CR document maps the selection through a shrinking rewrite", () => {
    const state = EditorState.create({ doc: "a\rb", extensions: lineSeparatorExtension("cr") });
    const next = state.update({
      changes: { from: 3, insert: "\r\nz" },
      selection: { anchor: 6 },
      userEvent: "input.paste",
    }).state;
    expect(serializeDocument(next)).toBe("a\rb\rz");
    expect(next.selection.main.head).toBe(5);
  });

  it("backstop keeps isolateHistory, so a rewritten replacement stays one undo step", () => {
    let state = EditorState.create({
      doc: "one\r\ntwo",
      extensions: [history(), lineSeparatorExtension("crlf")],
    });
    state = state.update({ changes: { from: 7, insert: "!" }, userEvent: "input.type" }).state;
    state = state.update({
      changes: { from: 0, to: 3, insert: "1\n1" },
      annotations: isolateHistory.of("full"),
      userEvent: "input.replace",
    }).state;
    expect(serializeDocument(state)).toBe("1\r\n1\r\ntwo!");
    let undone = state;
    undo({
      state,
      dispatch: (tr) => {
        undone = tr.state;
      },
    });
    expect(serializeDocument(undone)).toBe("one\r\ntwo!");
  });

  it("backstop drops and reports a transaction with unknown annotations that inserts raw breaks", () => {
    const customAnnotation = Annotation.define<string>();
    const report = vi.fn();
    const state = EditorState.create({
      doc: "one\r\ntwo",
      extensions: [EditorState.lineSeparator.of("\r\n"), normalizeInsertedBreaks("\r\n", report)],
    });
    const next = state.update({
      changes: { from: 3, insert: "\n" },
      annotations: customAnnotation.of("foreign"),
    }).state;
    expect(serializeDocument(next)).toBe("one\r\ntwo");
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("native paste converts breaks before the change is built (clipboardInputFilter)", () => {
    const state = crlf("one\r\ntwo");
    const filtered = state
      .facet(EditorView.clipboardInputFilter)
      .reduce((text, filter) => filter(text, state), "p\nq\rr");
    expect(filtered).toBe("p\r\nq\r\nr");
  });

  it("createMixedSource preserves original bytes for text() and slice()", () => {
    const original = "a\r\nb\nc\rd";
    const state = EditorState.create({ doc: original });
    const mixed = createMixedSource(original);
    expect(mixed.text()).toBe(original);
    // CM doc units: "a"(0..1) + \n(1..2) + "b"(2..3) + \n(3..4) + "c"(4..5) + \n(5..6) + "d"(6..7)
    expect(mixed.slice(state.doc, { from: 0, to: 4 })).toBe("a\r\nb\n");
    expect(mixed.slice(state.doc, { from: 0, to: 3 })).toBe("a\r\nb");
    expect(mixed.slice(state.doc, { from: 4, to: 7 })).toBe("c\rd");
    expect(mixed.slice(state.doc, { from: 1, to: 6 })).toBe("\r\nb\nc\r");
  });
});
