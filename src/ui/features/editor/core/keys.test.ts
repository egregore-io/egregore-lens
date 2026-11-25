import { describe, expect, it, vi } from "vitest";
import { isReservedChord, normalizeKeyBinding, validateKeyBindings } from "./keys";

describe("editor key normalization and reserved chord protection", () => {
  it("normalizes CodeMirror modifier spellings and refuses Command- and Option-", () => {
    expect(normalizeKeyBinding("Mod-b", "linux")).toBe("Ctrl-b");
    expect(normalizeKeyBinding("Mod-b", "mac")).toBe("Meta-b");
    expect(normalizeKeyBinding("c-s-j", "linux")).toBe("Ctrl-Shift-j");
    expect(normalizeKeyBinding("cmd-alt-p", "linux")).toBe("Alt-Meta-p");

    // Unknown modifiers refused
    expect(normalizeKeyBinding("Command-b", "mac")).toBeNull();
    expect(normalizeKeyBinding("Option-b", "mac")).toBeNull();
    // Uppercase single-letter key refused (Shift must be explicit)
    expect(normalizeKeyBinding("Ctrl-B", "linux")).toBeNull();
  });

  it("reserves both Ctrl and Meta forms of core chords and all 12 palette k strokes on all platforms", () => {
    const coreReserved = [
      "Ctrl-s", "Meta-s",
      "Ctrl-f", "Meta-f",
      "Ctrl-z", "Meta-z",
      "Ctrl-y", "Meta-y",
      "Ctrl-Shift-z", "Meta-Shift-z",
      "Ctrl-a", "Meta-a",
    ];
    for (const chord of coreReserved) {
      expect(isReservedChord(chord)).toBe(true);
    }

    const palette12 = [
      "Ctrl-k", "Meta-k", "Ctrl-Meta-k",
      "Ctrl-Shift-k", "Meta-Shift-k", "Ctrl-Meta-Shift-k",
      "Alt-Ctrl-k", "Alt-Meta-k", "Alt-Ctrl-Meta-k",
      "Alt-Ctrl-Shift-k", "Alt-Meta-Shift-k", "Alt-Ctrl-Meta-Shift-k",
    ];
    expect(palette12).toHaveLength(12);
    for (const stroke of palette12) {
      expect(isReservedChord(stroke)).toBe(true);
    }

    expect(isReservedChord("Ctrl-b")).toBe(false);
    expect(isReservedChord("Alt-k")).toBe(false);
  });

  it("refuses duplicates in any spelling, prefix conflicts, and reserved chords (first wins)", () => {
    const report = vi.fn();
    const valid = validateKeyBindings(
      [
        { key: "Mod-b", command: "first.bold" },
        { key: "Ctrl-b", command: "second.bold" }, // duplicate on linux
        { key: "Mod-s", command: "steal.save" }, // reserved
        { key: "Meta-k", command: "steal.palette" }, // reserved
        { key: "Ctrl-g", command: "prefix.first" },
        { key: "Ctrl-g a", command: "prefix.conflict" },
        { key: "Command-j", command: "bad.mod" },
      ],
      "linux",
      report,
    );
    expect(valid).toEqual([
      { key: "Ctrl-b", command: "first.bold" },
      { key: "Ctrl-g", command: "prefix.first" },
    ]);
    expect(report).toHaveBeenCalled();
  });
});
