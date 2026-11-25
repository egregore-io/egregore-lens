// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Text } from "@codemirror/state";
import { undo, undoDepth } from "@codemirror/commands";
import {
  createEditorDocument,
  createdDocumentCount,
  documentInternals,
  liveDocumentCount,
  liveDocuments,
} from "./document";
import { MIXED_LINE_ENDINGS_REASON, fullSerializationCount } from "./serialize";
import { livePagehideFlushCount } from "./pagehide";
import type { EditorChangeNotice, EditorSaveRequest } from "./types";

type Doc = ReturnType<typeof createEditorDocument>;
const insertAt = (doc: Doc, from: number, insert: string) =>
  documentInternals(doc).dispatch({ changes: { from, insert }, userEvent: "input.type" });

describe("editor document model", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const frames: Array<() => void> = [];
  const deps = (extra = {}) => ({
    requestAnimationFrame: (fn: () => void) => {
      frames.push(fn);
    },
    ...extra,
  });

  it("mints a new identity per document and starts at version 0, not dirty", () => {
    const beforeCreated = createdDocumentCount();
    const beforeLive = liveDocumentCount();
    const a = createEditorDocument({ label: "a", text: "x" }, deps());
    const b = createEditorDocument({ label: "a", text: "x" }, deps());
    expect(a.id).not.toBe(b.id);
    expect(createdDocumentCount()).toBe(beforeCreated + 2);
    expect(liveDocumentCount()).toBe(beforeLive + 2);
    expect(liveDocuments()).toContain(a);
    expect(a.state()).toEqual({
      version: 0,
      savedVersion: null,
      dirty: false,
      disposed: false,
      readOnly: false,
      lineBreaks: "none",
      mixedLineEndings: false,
    });
    a.dispose({ unsaved: "consumer-owns" });
    b.dispose({ unsaved: "consumer-owns" });
    expect(liveDocumentCount()).toBe(beforeLive);
  });

  it("acknowledgeSaved: ok, older, unknown-version, and dirty follows version !== savedVersion", () => {
    const doc = createEditorDocument({ label: "a", text: "" }, deps());
    expect(doc.acknowledgeSaved({ version: 0, revision: "r0" })).toBe("ok");
    insertAt(doc, 0, "a");
    insertAt(doc, 1, "b");
    expect(doc.acknowledgeSaved({ version: 5, revision: "r5" })).toBe("unknown-version");
    expect(doc.acknowledgeSaved({ version: 2, revision: "r2" })).toBe("ok");
    expect(doc.state()).toMatchObject({ savedVersion: 2, dirty: false });
    expect(doc.acknowledgeSaved({ version: 1, revision: "r1" })).toBe("older");
    expect(() => doc.acknowledgeSaved({ version: 2, revision: "x".repeat(129) })).toThrow(TypeError);
    doc.dispose({ unsaved: "consumer-owns" });
  });

  it("delivers exactly one idle notice after idleMs without edits (P8), and notices use the serializer", () => {
    const onChange = vi.fn<(n: EditorChangeNotice) => void>();
    const doc = createEditorDocument({ label: "a", text: "x\r\ny", onChange, idleMs: 500 }, deps());
    insertAt(doc, 3, "a");
    vi.advanceTimersByTime(300);
    insertAt(doc, 4, "b");
    vi.advanceTimersByTime(499);
    expect(onChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onChange.mock.calls).toEqual([
      [{ documentId: doc.id, version: 2, text: "x\r\nyab", reason: "idle" }],
    ]);
    vi.advanceTimersByTime(5_000);
    expect(onChange).toHaveBeenCalledTimes(1);
    doc.dispose({ unsaved: "consumer-owns" });
  });

  it("an edit made inside onChange stays pending and is delivered afterwards", () => {
    const seen: number[] = [];
    let doc!: Doc;
    doc = createEditorDocument(
      {
        label: "a",
        text: "",
        onChange: (n) => {
          seen.push(n.version);
          if (n.version === 1) insertAt(doc, 1, "!");
        },
      },
      deps(),
    );
    insertAt(doc, 0, "a");
    vi.advanceTimersByTime(500);
    expect(seen).toEqual([1]);
    vi.advanceTimersByTime(500);
    expect(seen).toEqual([1, 2]);
    insertAt(doc, 2, "?");
    expect(doc.flush()).toEqual({ status: "delivered", version: 3 });
    expect(seen).toEqual([1, 2, 3]);
    doc.dispose({ unsaved: "consumer-owns" });
  });

  it("flush inside onChange returns busy and does not recurse", () => {
    const results: unknown[] = [];
    let doc!: Doc;
    const onChange = vi.fn(() => {
      results.push(doc.flush());
    });
    doc = createEditorDocument({ label: "a", text: "", onChange }, deps());
    insertAt(doc, 0, "a");
    doc.flush();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(results).toEqual([{ status: "busy", version: 1 }]);
    doc.dispose({ unsaved: "consumer-owns" });
  });

  it("dispose inside onChange finalizes once and never re-delivers the in-flight notice", () => {
    const warnUnsaved = vi.fn();
    let doc!: Doc;
    const onChange = vi.fn(() => {
      doc.dispose();
      doc.dispose();
    });
    doc = createEditorDocument({ label: "a", text: "", onChange }, deps({ warnUnsaved }));
    insertAt(doc, 0, "a");
    doc.flush();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(warnUnsaved).toHaveBeenCalledTimes(1);
    expect(doc.state().disposed).toBe(true);
    insertAt(doc, 0, "z");
    expect(doc.text()).toBe("a");
  });

  it("a throw after an edit keeps the newer version pending; the next flush delivers it", () => {
    const reportCallbackError = vi.fn();
    let doc!: Doc;
    let fail = true;
    const onChange = vi.fn((n: EditorChangeNotice) => {
      if (fail) {
        insertAt(doc, 1, "b");
        throw new Error("boom");
      }
      return n;
    });
    doc = createEditorDocument({ label: "a", text: "", onChange }, deps({ reportCallbackError }));
    insertAt(doc, 0, "a");
    expect(doc.flush().status).toBe("failed");
    fail = false;
    expect(doc.flush()).toEqual({ status: "delivered", version: 2 });
    expect(onChange.mock.lastCall?.[0].text).toBe("ab");
    expect(reportCallbackError).toHaveBeenCalledTimes(1);
    doc.dispose({ unsaved: "consumer-owns" });
  });

  it("a throwing subscriber, dispose listener or reporter cannot block finalization", () => {
    frames.length = 0;
    const doc = createEditorDocument(
      {
        label: "a",
        text: "",
        onChange: () => {
          throw new Error("x");
        },
      },
      deps({
        reportCallbackError: () => {
          throw new Error("reporter");
        },
      }),
    );
    const healthy = vi.fn();
    doc.subscribe(() => {
      throw new Error("subscriber");
    });
    doc.subscribe(healthy);
    documentInternals(doc).onDisposed(() => {
      throw new Error("listener");
    });
    insertAt(doc, 0, "a");
    frames.splice(0).forEach((frame) => frame());
    expect(healthy).toHaveBeenCalled();
    const before = livePagehideFlushCount();
    expect(() => doc.dispose({ unsaved: "consumer-owns" })).not.toThrow();
    expect(doc.state().disposed).toBe(true);
    expect(livePagehideFlushCount()).toBe(before - 1);
  });

  it("serializes once per notice and never per transaction (P2 uncontrolled)", () => {
    const doc = createEditorDocument({ label: "a", text: "x".repeat(10_000), onChange: () => {} }, deps());
    const spy = vi.spyOn(Text.prototype, "toString");
    const before = fullSerializationCount();
    for (let i = 0; i < 200; i += 1) insertAt(doc, i, "y");
    expect(fullSerializationCount()).toBe(before);
    doc.flush();
    expect(fullSerializationCount()).toBe(before + 1);
    expect(spy).toHaveBeenCalledTimes(0);
    spy.mockRestore();
    doc.dispose({ unsaved: "consumer-owns" });
  });

  it("a save request carries the serialized text, counts as delivery and cancels the idle notice", () => {
    const onChange = vi.fn();
    const onSaveRequest = vi.fn<(req: EditorSaveRequest) => void>(() => {
      throw new Error("save handler");
    });
    const doc = createEditorDocument({ label: "a", text: "a\r\nb", onChange, onSaveRequest }, deps());
    insertAt(doc, 3, "!");
    expect(documentInternals(doc).requestSave()).toBe("failed");
    expect(onSaveRequest).toHaveBeenCalledWith({ documentId: doc.id, version: 1, text: "a\r\nb!" });
    onSaveRequest.mockImplementation(() => {});
    insertAt(doc, 4, "?");
    expect(documentInternals(doc).requestSave()).toBe("requested");
    vi.advanceTimersByTime(5_000);
    expect(onChange).not.toHaveBeenCalled();
    doc.dispose({ unsaved: "consumer-owns" });
  });

  it("an edit inside onSaveRequest is delivered later as v2 with no duplicate v1 notice", () => {
    const onChange = vi.fn<(n: EditorChangeNotice) => void>();
    let doc!: Doc;
    const onSaveRequest = vi.fn<(req: EditorSaveRequest) => void>(() => {
      insertAt(doc, 1, "!");
    });
    doc = createEditorDocument({ label: "a", text: "", onChange, onSaveRequest }, deps());
    insertAt(doc, 0, "a");
    expect(documentInternals(doc).requestSave()).toBe("requested");
    expect(onSaveRequest.mock.calls[0][0]).toMatchObject({ version: 1, text: "a" });
    vi.advanceTimersByTime(500);
    expect(onChange.mock.calls.map(([n]) => n.version)).toEqual([2]);
    expect(onChange.mock.calls[0][0].text).toBe("a!");
    doc.dispose({ unsaved: "consumer-owns" });
  });

  it("a throw after an edit inside onSaveRequest keeps v2 pending", () => {
    const onChange = vi.fn<(n: EditorChangeNotice) => void>();
    let doc!: Doc;
    doc = createEditorDocument(
      {
        label: "a",
        text: "",
        onChange,
        onSaveRequest: () => {
          insertAt(doc, 1, "!");
          throw new Error("save");
        },
      },
      deps(),
    );
    insertAt(doc, 0, "a");
    expect(documentInternals(doc).requestSave()).toBe("failed");
    expect(doc.flush()).toEqual({ status: "delivered", version: 2 });
    expect(onChange.mock.calls.map(([n]) => n.version)).toEqual([2]);
    doc.dispose({ unsaved: "consumer-owns" });
  });

  it("dispose inside onSaveRequest finalizes once, and a nested flush or save returns busy", () => {
    const warnUnsaved = vi.fn();
    const nested: unknown[] = [];
    let doc!: Doc;
    doc = createEditorDocument(
      {
        label: "a",
        text: "",
        onChange: vi.fn(),
        onSaveRequest: () => {
          nested.push(doc.flush().status, documentInternals(doc).requestSave());
          doc.dispose();
        },
      },
      deps({ warnUnsaved }),
    );
    insertAt(doc, 0, "a");
    expect(documentInternals(doc).requestSave()).toBe("requested");
    expect(nested).toEqual(["busy", "busy"]);
    expect(doc.state().disposed).toBe(true);
    expect(warnUnsaved).toHaveBeenCalledTimes(1);
  });

  it("a mixed document's save request and post-dispose text are its original bytes, and no notice is sent", () => {
    for (const original of ["a\r\nb\nc", "x\r\ny", "x\ry"]) {
      const onChange = vi.fn<(n: EditorChangeNotice) => void>();
      const onSaveRequest = vi.fn();
      const doc = createEditorDocument({ label: "m", text: original, onChange, onSaveRequest }, deps());
      documentInternals(doc).requestSave();
      expect(onSaveRequest.mock.calls[0][0].text).toBe(original);
      doc.dispose({ unsaved: "consumer-owns" });
      expect(doc.text()).toBe(original);
      expect(onChange).not.toHaveBeenCalled();
    }
  });

  it("a throwing onSaveRequest acknowledges nothing: the next flush delivers v1", () => {
    const onChange = vi.fn<(n: EditorChangeNotice) => void>();
    const doc = createEditorDocument(
      {
        label: "a",
        text: "",
        onChange,
        onSaveRequest: () => {
          throw new Error("save");
        },
      },
      deps({ reportCallbackError: vi.fn() }),
    );
    insertAt(doc, 0, "a");
    expect(documentInternals(doc).requestSave()).toBe("failed");
    expect(doc.flush()).toEqual({ status: "delivered", version: 1 });
    expect(onChange.mock.calls.map(([n]) => n.version)).toEqual([1]);
    doc.dispose({ unsaved: "consumer-owns" });
  });

  it("subscribers get at most one event of each type per animation frame during a 200-key burst (P3)", () => {
    frames.length = 0;
    const doc = createEditorDocument({ label: "a", text: "" }, deps());
    const seen: string[] = [];
    doc.subscribe((event) => {
      seen.push(event.type);
    });
    for (let i = 0; i < 200; i += 1) insertAt(doc, i, "x");
    frames.splice(0).forEach((frame) => frame());
    for (const type of ["version", "selection", "dirty"]) {
      expect(seen.filter((t) => t === type).length).toBeLessThanOrEqual(1);
    }
    expect(seen).toContain("version");
    doc.dispose({ unsaved: "consumer-owns" });
  });

  it("applyExternalChange applies minimal diff outside Undo history and respects line endings", () => {
    const doc = createEditorDocument({ label: "a", text: "one\r\ntwo\r\nthree" }, deps());
    const internals = documentInternals(doc);
    insertAt(doc, 0, "!");
    expect(undoDepth(internals.currentState())).toBe(1);
    expect(doc.text()).toBe("!one\r\ntwo\r\nthree");

    const res = internals.applyExternalChange("!one\r\nTWO\r\nthree");
    expect(res).toEqual({ status: "applied", version: 2 });
    expect(doc.text()).toBe("!one\r\nTWO\r\nthree");
    // External change must not add an undo entry.
    expect(undoDepth(internals.currentState())).toBe(1);

    // Undo reverts the user edit "!", leaving the external change intact.
    undo({
      state: internals.currentState(),
      dispatch: (tr) => internals.dispatch(tr),
    });
    expect(doc.text()).toBe("one\r\nTWO\r\nthree");

    // No-op when identical.
    expect(internals.applyExternalChange("one\r\nTWO\r\nthree")).toEqual({ status: "noop" });

    // Pure CRLF -> single line keeps handle and separator.
    expect(internals.applyExternalChange("single")).toEqual({ status: "applied", version: 4 });
    expect(doc.text()).toBe("single");

    // Pure CRLF -> LF signals replacement required.
    expect(internals.applyExternalChange("a\nb")).toEqual({
      status: "replace-required",
      reason: "line-ending-change",
    });

    // Pure -> mixed signals replacement required.
    expect(internals.applyExternalChange("a\r\nb\nc")).toEqual({
      status: "replace-required",
      reason: "mixed-line-endings",
    });

    doc.dispose({ unsaved: "consumer-owns" });
    expect(internals.applyExternalChange("after")).toEqual({ status: "disposed" });
  });

  it("dispose delivers a final notice and warns when dirty; consumer-owns skips the warning", () => {
    const warnUnsaved = vi.fn();
    const onChange = vi.fn();
    const doc = createEditorDocument({ label: "Chapter 3", text: "", onChange }, deps({ warnUnsaved }));
    insertAt(doc, 0, "a");
    expect(doc.dispose()).toEqual({ status: "disposed", dirty: true });
    expect(onChange.mock.calls.at(-1)?.[0].reason).toBe("dispose");
    expect(warnUnsaved).toHaveBeenCalledWith("Chapter 3");
    expect(doc.flush().status).toBe("disposed");
    expect(doc.selection()).toBeNull();
    const quiet = createEditorDocument({ label: "b", text: "" }, deps({ warnUnsaved }));
    insertAt(quiet, 0, "b");
    quiet.dispose({ unsaved: "consumer-owns" });
    expect(warnUnsaved).toHaveBeenCalledTimes(1);
  });

  it("dispose inside onChange followed by a throw leaves no pagehide registration, no timer and no later callback", () => {
    const before = livePagehideFlushCount();
    let doc!: Doc;
    const onChange = vi.fn(() => {
      doc.dispose({ unsaved: "consumer-owns" });
      throw new Error("after dispose");
    });
    doc = createEditorDocument({ label: "a", text: "", onChange }, deps({ reportCallbackError: vi.fn() }));
    insertAt(doc, 0, "a");
    expect(doc.flush().status).toBe("failed");
    expect(doc.state().disposed).toBe(true);
    expect(livePagehideFlushCount()).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
    window.dispatchEvent(new Event("pagehide"));
    vi.advanceTimersByTime(10_000);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(doc.dispose()).toEqual({ status: "disposed", dirty: true });
  });

  const disposedDoc = (text: string, edit = true) => {
    const doc = createEditorDocument({ label: "a", text, onSaveRequest: () => {} }, deps());
    if (edit) insertAt(doc, 0, "X");
    const result = doc.dispose({ unsaved: "consumer-owns" });
    return { doc, result };
  };

  it("after disposal, id and state() are retained, with disposed true", () => {
    const doc = createEditorDocument({ label: "a", text: "ab\r\ncd", onSaveRequest: () => {} }, deps());
    const before = doc.id;
    insertAt(doc, 0, "X");
    doc.dispose({ unsaved: "consumer-owns" });
    expect(doc.id).toBe(before);
    expect(doc.state()).toEqual({
      version: 1,
      savedVersion: null,
      dirty: true,
      disposed: true,
      readOnly: false,
      lineBreaks: "crlf",
      mixedLineEndings: false,
    });
  });

  it("after disposal, text() is byte-exact for CRLF, CR, LF and mixed documents", () => {
    expect(disposedDoc("ab\r\ncd").doc.text()).toBe("Xab\r\ncd");
    expect(disposedDoc("ab\rcd").doc.text()).toBe("Xab\rcd");
    expect(disposedDoc("ab\ncd").doc.text()).toBe("Xab\ncd");
    expect(disposedDoc("a\r\nb\nc", false).doc.text()).toBe("a\r\nb\nc");
  });

  it("after disposal, slice() reads the final snapshot", () => {
    expect(disposedDoc("ab\r\ncd").doc.slice({ from: 1, to: 5 })).toBe("ab\r\nc");
    expect(disposedDoc("a\r\nb\nc", false).doc.slice({ from: 0, to: 3 })).toBe("a\r\nb");
    expect(() => disposedDoc("ab").doc.slice({ from: 2, to: 1 })).toThrow(RangeError);
  });

  it("after disposal, selection(), reveal(), focus(), subscribe() and dispose() behave per L7", () => {
    frames.length = 0;
    const { doc, result } = disposedDoc("ab");
    expect(doc.selection()).toBeNull();
    expect(doc.reveal({ from: 0, to: 1 })).toBe(false);
    expect(doc.focus()).toBe(false);
    const listener = vi.fn();
    const unsubscribe = doc.subscribe(listener);
    expect(() => unsubscribe()).not.toThrow();
    frames.splice(0).forEach((frame) => frame());
    expect(listener).not.toHaveBeenCalled();
    expect(result).toEqual({ status: "disposed", dirty: true });
    expect(doc.dispose()).toEqual(result);
    expect(doc.dispose({ unsaved: "warn" })).toEqual(result);
  });

  it("after disposal, flush, requestSave and acknowledgeSaved report disposal and validate args", () => {
    const onSaveRequest = vi.fn();
    const doc = createEditorDocument({ label: "a", text: "ab", onSaveRequest }, deps());
    insertAt(doc, 0, "X");
    doc.dispose({ unsaved: "consumer-owns" });
    expect(doc.flush()).toEqual({ status: "disposed", version: 1 });
    expect(documentInternals(doc).requestSave()).toBe("disposed");
    expect(onSaveRequest).not.toHaveBeenCalled();
    expect(doc.acknowledgeSaved({ version: 1, revision: "r" })).toBe("disposed");
    expect(() => doc.acknowledgeSaved({ version: 1, revision: "" })).toThrow(TypeError);
    expect(() => doc.acknowledgeSaved({ version: 1, revision: "x".repeat(129) })).toThrow(TypeError);
    expect(() => doc.acknowledgeSaved({ version: 0.5, revision: "r" })).toThrow(TypeError);
  });

  it("flush with nothing pending is clean", () => {
    const doc = createEditorDocument({ label: "a", text: "ab", onChange: vi.fn() }, deps());
    expect(doc.flush()).toEqual({ status: "clean", version: 0 });
    doc.dispose({ unsaved: "consumer-owns" });
  });

  it("internals report the attach state and view currency by scope", () => {
    const doc = createEditorDocument({ label: "a", text: "ab" }, deps());
    const internals = documentInternals(doc);
    expect(internals.attachState()).toBe("free");
    expect(internals.isViewCurrent(0)).toBe(false);
    doc.dispose({ unsaved: "consumer-owns" });
    expect(internals.attachState()).toBe("disposed");
    expect(internals.canAttach()).toBe(false);
  });

  it("accepts an acknowledgment made inside the final dispose notice", () => {
    let doc!: Doc;
    doc = createEditorDocument(
      {
        label: "a",
        text: "",
        onChange: (n) => {
          if (n.reason === "dispose") doc.acknowledgeSaved({ version: n.version, revision: "r" });
        },
      },
      deps({ warnUnsaved: vi.fn() }),
    );
    insertAt(doc, 0, "a");
    expect(doc.dispose()).toEqual({ status: "disposed", dirty: false });
  });

  it("validates inputs and opens mixed documents read-only with original bytes", () => {
    expect(() => createEditorDocument(null as never)).toThrow(TypeError);
    expect(() => createEditorDocument({ label: "", text: "" })).toThrow(TypeError);
    expect(() => createEditorDocument({ label: "x".repeat(121), text: "" })).toThrow(TypeError);
    expect(() => createEditorDocument({ label: "a", text: 123 as never })).toThrow(TypeError);
    expect(() => createEditorDocument({ label: "a", text: "x".repeat(8_388_609) })).toThrow(RangeError);
    expect(() => createEditorDocument({ label: "a", text: "", onChange: "x" as never })).toThrow(TypeError);
    expect(() => createEditorDocument({ label: "a", text: "", onSaveRequest: 1 as never })).toThrow(TypeError);

    const doc = createEditorDocument({ label: "a", text: "x" }, deps());
    expect(() => doc.acknowledgeSaved({ version: 0.5, revision: "r" })).toThrow(TypeError);
    expect(() => doc.slice({ from: 2, to: 1 })).toThrow(RangeError);
    doc.dispose({ unsaved: "consumer-owns" });

    const mixed = createEditorDocument({ label: "m", text: "a\r\nb\nc" }, deps());
    expect(mixed.text()).toBe("a\r\nb\nc");
    expect(mixed.slice({ from: 0, to: 3 })).toBe("a\r\nb");
    expect(mixed.state()).toMatchObject({
      readOnly: true,
      readOnlyReason: MIXED_LINE_ENDINGS_REASON,
      lineBreaks: "mixed",
      mixedLineEndings: true,
    });
    mixed.dispose({ unsaved: "consumer-owns" });
  });

  it("flushes every pending document on pagehide (L9)", () => {
    const onChange = vi.fn();
    const doc = createEditorDocument({ label: "a", text: "", onChange }, deps());
    insertAt(doc, 0, "a");
    window.dispatchEvent(new Event("pagehide"));
    expect(onChange.mock.calls[0][0]).toMatchObject({ reason: "pagehide", version: 1 });
    doc.dispose({ unsaved: "consumer-owns" });
  });
});
