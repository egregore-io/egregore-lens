import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createEditorDocument } from "./document";
import { MARK_TONE_TOKENS } from "./marks";
import { EDITOR_LIMITS, MARK_TONES } from "./types";

describe("marks service and tone token mapping", () => {
  it("maps every MarkTone to a CSS token actually defined in tokens.css", () => {
    const tokensCss = readFileSync(
      resolve(__dirname, "../../../design/foundations/tokens.css"),
      "utf8",
    );
    for (const tone of MARK_TONES) {
      const token = MARK_TONE_TOKENS[tone];
      expect(token).toMatch(/^--lens-/);
      expect(tokensCss).toContain(`${token}:`);
    }
  });

  it("validates layer names, enforces 8-layer cap, drops invalid marks, and rejects stale versions", () => {
    const doc = createEditorDocument({ label: "marks.md", text: "hello world" });

    // Invalid layer name refused
    expect(doc.setMarks("bad layer!", [])).toEqual({
      status: "refused",
      reason: "invalid-layer",
    });

    // Valid marks applied, invalid marks dropped individually
    const res = doc.setMarks("proofing", [
      { id: "m1", range: { from: 0, to: 5 }, kind: "underline", tone: "danger", hint: "typo" },
      { id: "bad id", range: { from: 0, to: 5 }, kind: "underline", tone: "danger" },
      { id: "m2", range: { from: 0, to: 999 }, kind: "highlight", tone: "info" },
      { id: "m3", range: { from: 6, to: 11 }, kind: "highlight", tone: "positive", className: "ok-mark" },
    ]);
    expect(res).toEqual({ status: "applied", applied: 2, dropped: 2 });

    // Stale version refused
    expect(doc.setMarks("proofing", [], { version: 99 })).toEqual({ status: "stale" });

    // Fill up to 8 layers, 9th layer refused
    for (let i = 2; i <= EDITOR_LIMITS.markLayers; i += 1) {
      const r = doc.setMarks(`layer-${i}`, [
        { id: `id-${i}`, range: { from: 0, to: 1 }, kind: "highlight", tone: "neutral" },
      ]);
      expect(r).toEqual({ status: "applied", applied: 1, dropped: 0 });
    }
    expect(
      doc.setMarks("layer-9", [
        { id: "id-9", range: { from: 0, to: 1 }, kind: "highlight", tone: "neutral" },
      ]),
    ).toEqual({ status: "refused", reason: "layer-limit" });

    // Clearing one layer frees its slot
    expect(doc.setMarks("layer-2", [])).toEqual({ status: "applied", applied: 0, dropped: 0 });
    expect(
      doc.setMarks("layer-9", [
        { id: "id-9", range: { from: 0, to: 1 }, kind: "highlight", tone: "neutral" },
      ]),
    ).toEqual({ status: "applied", applied: 1, dropped: 0 });

    doc.dispose({ unsaved: "consumer-owns" });
    expect(doc.setMarks("proofing", [])).toEqual({ status: "disposed" });
  });
});
